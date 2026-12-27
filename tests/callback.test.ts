/**
 * callback.ts 集成测试
 *
 * 覆盖范围：
 *   UC-CB01  owner 校验：非节点负责人的回调被静默忽略
 *   UC-CB02  owner 校验：节点负责人回调正常处理
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import EventEmitter from 'events'
import { findSabioMeta } from '@sanguinius/sabio-client-sdk'

// ── vi.hoisted ────────────────────────────────────────────────

const { mockSendDirect, mockSendGroup, mockConfig } = vi.hoisted(() => {
  const mockSendDirect = vi.fn(async () => {})
  const mockSendGroup  = vi.fn(async () => {})
  const mockConfig = {
    taskLibraryPath: '',
    callbackRecognition: { mode: 'strict' as 'strict' | 'loose' },
  }
  return { mockSendDirect, mockSendGroup, mockConfig }
})

// emitter 全局一个，startListening 注册监听器后持续生效
const mockEmitter = new EventEmitter()

// ── mock：teamchat/client ────────────────────────────────────

vi.mock('../src/teamchat/client.js', () => ({
  sendDirect:  mockSendDirect,
  sendGroup:   mockSendGroup,
  dismissGroup: vi.fn(async () => {}),
  getClient:   () => mockEmitter,
  getSelfName: () => 'wfe',
  getSelfId:   () => 'wfe-id',
  getUserKind: vi.fn(async () => 'unknown'),
}))

// ── mock：db/repository → mock-db ───────────────────────────

vi.mock('../src/db/repository.js', async () => {
  const m = await import('./helpers/mock-db.js')
  return m
})

// ── mock：engine/scheduler（阻止真实调度） ──────────────────

vi.mock('../src/engine/scheduler.js', () => ({
  scheduler: { resolveCallback: vi.fn() },
}))

// ── mock：config ─────────────────────────────────────────────

vi.mock('../src/config.js', () => ({
  Config: {
    get taskLibraryPath() { return mockConfig.taskLibraryPath },
    env:         'test',
    teamchat:    { url: 'http://localhost', token: 'test' },
    db:          { path: '/tmp/wfe-cb-test.db' },
    timeoutCron: '0 * * * *',
    autoGroupDismiss: { mode: 'immediate', cron: undefined },
    callbackRecognition: mockConfig.callbackRecognition,
    publicUrl:   'http://127.0.0.1:3299',
    internalUrl: 'http://127.0.0.1:3299',
  },
}))

// ── imports ──────────────────────────────────────────────────

import * as mockDb from './helpers/mock-db.js'
import { startListening } from '../src/teamchat/callback.js'
import { scheduler } from '../src/engine/scheduler.js'

// ── helpers ──────────────────────────────────────────────────

function seedInstance(instanceId: string, taskOwner: string) {
  const now = Date.now()
  const wfId = `wf-cb-${instanceId}`
  const def = {
    workflowId: wfId, name: '测试流程', description: '测试', createdBy: 'BOSS', requirementFrom: 'requester',
    steps: [
      { id: 'start',  type: 'start',  name: '开始', description: '起始' },
      { id: 'task-a', type: 'task',   name: '执行', owner: taskOwner, dependsOn: ['start'], reminder: {} },
      { id: 'end-ok', type: 'end',    name: '完成', status: 'success', dependsOn: ['task-a'] },
    ],
  }
  mockDb.upsertDefinition({
    workflow_id: wfId, name: def.name, definition: JSON.stringify(def),
    created_by: 'BOSS', created_at: now, updated_at: now,
  })
  mockDb.createInstance({
    instance_id: instanceId, workflow_id: wfId, status: 'running',
    created_by: 'BOSS', created_at: now, updated_at: now,
  })
  mockDb.forceSetStepState(instanceId, 'task-a', 'dispatched')
}

function seedReviewInstance(instanceId: string, reviewOwner: string) {
  const now = Date.now()
  const wfId = `wf-cb-${instanceId}`
  const def = {
    workflowId: wfId, name: '测试流程', description: '测试', createdBy: 'BOSS',
    steps: [
      { id: 'start',     type: 'start',  name: '开始', description: '起始' },
      { id: 'review-a',  type: 'review', name: '审批', owner: reviewOwner, dependsOn: ['start'], reminder: {} },
      { id: 'end-ok',    type: 'end',    name: '完成', status: 'success', dependsOn: ['review-a'] },
    ],
  }
  mockDb.upsertDefinition({
    workflow_id: wfId, name: def.name, definition: JSON.stringify(def),
    created_by: 'BOSS', created_at: now, updated_at: now,
  })
  mockDb.createInstance({
    instance_id: instanceId, workflow_id: wfId, status: 'running',
    created_by: 'BOSS', created_at: now, updated_at: now,
  })
  mockDb.forceSetStepState(instanceId, 'review-a', 'dispatched')
}

function emit(from: string, payload: object, kind: 'direct' | 'group' = 'direct') {
  const content = `@wfe ${JSON.stringify(payload)}`
  mockEmitter.emit('message', { kind, from, to: kind === 'group' ? 'group-1' : from, content })
}

/** 发送原始消息，用于验证协议边界和自然语言误判场景。 */
function emitRaw(from: string, content: string, kind: 'direct' | 'group' = 'direct') {
  mockEmitter.emit('message', { kind, from, to: kind === 'group' ? 'group-1' : from, content })
}

/** 发送一个包含多个 content_delta 的完整流式 run。 */
function emitStreamRun(from: string, chunks: string[], kind: 'direct' | 'group' = 'group') {
  const runId = `run-${Date.now()}-${Math.random()}`
  const to = kind === 'group' ? 'group-1' : from
  for (const chunk of chunks) {
    mockEmitter.emit('message', {
      kind,
      from,
      to,
      content: `${chunk}\n\n![](sabio://stream/v1?event=content_delta&runId=${runId})`,
    })
  }
  mockEmitter.emit('message', {
    kind,
    from,
    to,
    content: `![](sabio://stream/v1?event=run_completed&runId=${runId})`,
  })
}

// ── 测试 ─────────────────────────────────────────────────────

beforeEach(() => {
  mockConfig.taskLibraryPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-callback-'))
  mockDb.resetDb()
  vi.clearAllMocks()
  mockConfig.callbackRecognition.mode = 'strict'
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(mockConfig.taskLibraryPath, { recursive: true, force: true })
})

describe.each(['task', 'review'])('%s artifacts 聊天回调', type => {
  it('摘要超长时提示写入本轮目录，不再推荐进度文件同级目录', async () => {
    const instanceId = `inst-long-detail-${type}`
    const stepId = `${type}-a`
    if (type === 'task') seedInstance(instanceId, 'owner')
    else seedReviewInstance(instanceId, 'owner')
    emit('owner', { instanceId, stepId, type, status: '成功', asExpected: '是', detail: '长'.repeat(1001) })
    await vi.waitFor(() => expect(mockSendDirect).toHaveBeenCalled())
    expect(mockSendDirect.mock.calls[0][1]).toContain('本轮交付目录')
    expect(mockSendDirect.mock.calls[0][1]).toContain('artifacts')
    expect(mockSendDirect.mock.calls[0][1]).not.toContain('同级目录')
    expect(scheduler.resolveCallback).not.toHaveBeenCalled()
  })

  it('文件无效时不唤醒调度，修正后保存本轮交付物', async () => {
    const instanceId = `inst-chat-artifacts-${type}`
    const stepId = `${type}-a`
    if (type === 'task') seedInstance(instanceId, 'owner')
    else seedReviewInstance(instanceId, 'owner')
    const directory = path.join(mockConfig.taskLibraryPath, instanceId, stepId, 'executions', '1')
    fs.mkdirSync(directory, { recursive: true })
    const payload = { instanceId, stepId, type, ...(type === 'task' ? { status: '成功' } : { asExpected: '是' }), detail: '完成', artifacts: [{ name: '报告', path: './report.md' }] }
    emit('owner', payload)
    await vi.waitFor(() => expect(mockSendDirect).toHaveBeenCalled())
    expect(mockDb.getStepState(instanceId, stepId)?.status).toBe('dispatched')
    expect(scheduler.resolveCallback).not.toHaveBeenCalled()

    const file = path.join(directory, 'report.md')
    fs.writeFileSync(file, '本轮报告')
    emit('owner', payload)
    await vi.waitFor(() => expect(scheduler.resolveCallback).toHaveBeenCalledWith(instanceId, stepId))
    expect(mockDb.getStepOutput(instanceId, stepId)?.artifacts).toEqual([{ name: '报告', path: file }])
  })
})

// startListening 只需调用一次（监听器注册在 mockEmitter 上会持续生效）
startListening()

// ─────────────────────────────────────────────────────────────
// UC-CB00：仅独立协议消息触发回调
// ─────────────────────────────────────────────────────────────

describe('UC-CB00 回调协议边界', () => {
  it.each(['task', 'review'])('%s 节点群带群成员元信息的回执仍正常处理', async type => {
    const instanceId = `inst-group-meta-${type}`
    const stepId = `${type}-a`
    if (type === 'task') seedInstance(instanceId, 'owner')
    else seedReviewInstance(instanceId, 'owner')
    mockDb.setAutoGroup(instanceId, stepId, 'group-1')
    const payload = { type, instanceId, stepId, status: '成功', asExpected: '是', detail: '完成' }
    emitRaw('owner', `@wfe ${JSON.stringify(payload)}\n\n![](sabio://group-members/v1?groupId=group-1&memberVersion=test)`, 'group')
    await vi.waitFor(() => expect(scheduler.resolveCallback).toHaveBeenCalledWith(instanceId, stepId))
    expect(mockDb.getStepState(instanceId, stepId)?.status).toBe('completed')
  })

  it('CB00-1 群聊正文中引用合法回调 JSON 时不推进节点并提示严格确认', async () => {
    seedInstance('inst-cb00-1', 'qa')
    const payload = JSON.stringify({
      instanceId: 'inst-cb00-1', stepId: 'task-a', type: 'task', status: '成功', detail: '完成',
    })

    emitRaw('qa', `我在等待前置任务完成，完成后我将以如下格式： @wfe ${payload}`, 'group')
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb00-1', 'task-a')?.status).toBe('dispatched')
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
    expect(mockSendGroup).toHaveBeenCalledWith(
      'group-1',
      expect.stringContaining(`@qa [wfe] 检测到疑似工作流回复`),
    )
    expect(mockSendGroup.mock.calls[0][1]).toContain(`\`\`\`json\n@wfe ${payload}\n\`\`\``)
  })

  it('CB00-2 私聊正文中引用合法回调 JSON 时不推进节点并提示严格确认', async () => {
    seedInstance('inst-cb00-2', 'qa')
    const payload = JSON.stringify({
      instanceId: 'inst-cb00-2', stepId: 'task-a', type: 'task', status: '成功', detail: '完成',
    })

    emitRaw('qa', `当前仍在处理中，完成后回复 @wfe ${payload}`)
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb00-2', 'task-a')?.status).toBe('dispatched')
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
    expect(mockSendDirect).toHaveBeenCalledWith('qa', expect.stringContaining('[wfe] 检测到疑似工作流回复'))
    expect(mockSendDirect.mock.calls[0][1]).toContain(`\`\`\`json\n@wfe ${payload}\n\`\`\``)
  })

  it('CB00-3 私聊中的纯 JSON 仍可正常提交', async () => {
    seedInstance('inst-cb00-3', 'qa')

    emitRaw('qa', JSON.stringify({
      instanceId: 'inst-cb00-3', stepId: 'task-a', type: 'task', status: '成功', detail: '完成',
    }))
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb00-3', 'task-a')?.status).toBe('completed')
    expect(vi.mocked(scheduler.resolveCallback)).toHaveBeenCalledWith('inst-cb00-3', 'task-a')
  })

  it('CB00-4 loose 模式恢复正文中提取回调 JSON 的旧行为', async () => {
    mockConfig.callbackRecognition.mode = 'loose'
    seedInstance('inst-cb00-4', 'qa')
    const payload = JSON.stringify({
      instanceId: 'inst-cb00-4', stepId: 'task-a', type: 'task', status: '成功', detail: '完成',
    })

    emitRaw('qa', `我在等待前置任务完成，完成后我将以如下格式： @wfe ${payload}`, 'group')
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb00-4', 'task-a')?.status).toBe('completed')
    expect(vi.mocked(scheduler.resolveCallback)).toHaveBeenCalledWith('inst-cb00-4', 'task-a')
  })

  it('CB00-5 普通聊天不包含合法回调候选时继续静默忽略', async () => {
    emitRaw('qa', '我还在等待前置任务完成。', 'group')
    await new Promise(r => setTimeout(r, 30))

    expect(mockSendGroup).not.toHaveBeenCalled()
    expect(mockSendDirect).not.toHaveBeenCalled()
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
  })

  it('CB00-6 同一流式 run 先说明再回复 JSON 时不推进并提示严格确认', async () => {
    seedInstance('inst-cb00-6', 'qa')
    const payload = JSON.stringify({
      instanceId: 'inst-cb00-6', stepId: 'task-a', type: 'task', status: '成功', detail: '完成',
    })

    emitStreamRun('qa', ['我已经处理完成，下面向工作流引擎确认。', `@wfe ${payload}`])
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb00-6', 'task-a')?.status).toBe('dispatched')
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
    expect(mockSendGroup).toHaveBeenCalledWith(
      'group-1',
      expect.stringContaining(`\`\`\`json\n@wfe ${payload}\n\`\`\``),
    )
  })
})

// ─────────────────────────────────────────────────────────────
// UC-CB01：非 owner 回调被拒绝
// ─────────────────────────────────────────────────────────────

describe('UC-CB01 非 owner 回调被拒绝', () => {
  it('CB01-1 task：非 owner 发来的回调不改变节点状态', async () => {
    seedInstance('inst-cb01-1', 'qa')

    emit('manager', { instanceId: 'inst-cb01-1', stepId: 'task-a', type: 'task', status: '成功', detail: '完成' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb01-1', 'task-a')?.status).toBe('dispatched')
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
  })

  it('CB01-2 task：非 owner 回调会提示无权限', async () => {
    seedInstance('inst-cb01-2', 'qa')

    emit('stranger', { instanceId: 'inst-cb01-2', stepId: 'task-a', type: 'task', status: '成功', detail: '完成' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockSendDirect).toHaveBeenCalledWith('stranger', expect.stringContaining('你不是节点 `task-a` 的负责人'))
    expect(mockSendGroup).not.toHaveBeenCalled()
  })

  it('CB01-3 review：非 owner 发来的回调不改变节点状态', async () => {
    seedReviewInstance('inst-cb01-3', 'BOSS')

    emit('qa', { instanceId: 'inst-cb01-3', stepId: 'review-a', type: 'review', asExpected: '是', detail: '符合预期' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb01-3', 'review-a')?.status).toBe('dispatched')
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
  })

  it('CB01-4 群聊中非 owner 回调会在群里提示无权限', async () => {
    seedInstance('inst-cb01-4', 'qa')

    emit('stranger', { instanceId: 'inst-cb01-4', stepId: 'task-a', type: 'task', status: '成功', detail: '完成' }, 'group')
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb01-4', 'task-a')?.status).toBe('dispatched')
    expect(mockSendGroup).toHaveBeenCalledWith('group-1', expect.stringContaining('@stranger [wfe] 你不是节点 `task-a` 的负责人'))
  })
})

// ─────────────────────────────────────────────────────────────
// UC-CB02：owner 回调正常处理
// ─────────────────────────────────────────────────────────────

describe('UC-CB02 owner 回调正常处理', () => {
  it('CB02-1 task owner 发来「成功」回调，节点变为 completed', async () => {
    seedInstance('inst-cb02-1', 'qa')

    emit('qa', { instanceId: 'inst-cb02-1', stepId: 'task-a', type: 'task', status: '成功', detail: '完成' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb02-1', 'task-a')?.status).toBe('completed')
    expect(vi.mocked(scheduler.resolveCallback)).toHaveBeenCalledWith('inst-cb02-1', 'task-a')
    expect(mockSendDirect).toHaveBeenCalledWith('qa', expect.stringContaining('回复已成功处理，流程将继续执行'))
    expect(findSabioMeta(mockSendDirect.mock.calls[0][1], 'wfe', 1)?.fields).toMatchObject({
      type: 'task', event: 'completed', instanceId: 'inst-cb02-1', stepId: 'task-a', selfName: 'wfe',
    })
  })

  it('CB02-2 task owner 发来「进行中」回调，节点变为 running，不 resolve', async () => {
    seedInstance('inst-cb02-2', 'qa')

    emit('qa', { instanceId: 'inst-cb02-2', stepId: 'task-a', type: 'task', status: '进行中', detail: '处理中' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb02-2', 'task-a')?.status).toBe('running')
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
    expect(mockSendDirect).not.toHaveBeenCalled()
  })

  it.each(['direct', 'group'] as const)('%s 聊天拒绝失败终态，不保存结果、不唤醒调度且提示求助', async kind => {
    const instanceId = `inst-task-failure-${kind}`
    seedInstance(instanceId, 'qa')
    const previousOutput = { status: '进行中', detail: '等待权限，已求助' }
    mockDb.updateStepStatus(instanceId, 'task-a', 'running', { output: previousOutput })
    const previousState = mockDb.getStepState(instanceId, 'task-a')

    emit('qa', { instanceId, stepId: 'task-a', type: 'task', status: '失败', detail: '权限不足' }, kind)
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(mockDb.getStepState(instanceId, 'task-a')).toEqual(previousState)
    expect(mockDb.getStepOutput(instanceId, 'task-a')).toEqual(previousOutput)
    expect(vi.mocked(scheduler.resolveCallback)).not.toHaveBeenCalled()
    const send = kind === 'group' ? mockSendGroup : mockSendDirect
    expect(send).toHaveBeenCalledTimes(1)
    const message = send.mock.calls[0][1]
    expect(message).toContain('禁止提交 task 失败终态')
    expect(message).toContain('status=进行中')
    expect(message).toContain('需求发起人 requester')
    expect(message).toContain('流程创建者 BOSS')
    expect(message).not.toContain('回复已成功处理')
    expect(findSabioMeta(message, 'wfe', 1)?.fields).toMatchObject({
      type: 'task', event: 'error', instanceId, stepId: 'task-a',
    })
  })

  it('CB02-3 review owner 发来「是」回调，节点变为 completed', async () => {
    seedReviewInstance('inst-cb02-3', 'BOSS')

    emit('BOSS', { instanceId: 'inst-cb02-3', stepId: 'review-a', type: 'review', asExpected: '是', detail: '符合预期' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb02-3', 'review-a')?.status).toBe('completed')
    expect(vi.mocked(scheduler.resolveCallback)).toHaveBeenCalledWith('inst-cb02-3', 'review-a')
    expect(mockSendDirect).toHaveBeenCalledWith('BOSS', expect.stringContaining('回复已成功处理，流程将继续执行'))
    expect(findSabioMeta(mockSendDirect.mock.calls[0][1], 'wfe', 1)?.fields).toMatchObject({
      type: 'review', event: 'completed', instanceId: 'inst-cb02-3', stepId: 'review-a', selfName: 'wfe',
    })
  })

  it('CB02-4 群聊中 owner 发来「成功」回调，节点正常 completed', async () => {
    seedInstance('inst-cb02-4', 'qa')

    emit('qa', { instanceId: 'inst-cb02-4', stepId: 'task-a', type: 'task', status: '成功', detail: '完成' }, 'group')
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getStepState('inst-cb02-4', 'task-a')?.status).toBe('completed')
    expect(vi.mocked(scheduler.resolveCallback)).toHaveBeenCalledWith('inst-cb02-4', 'task-a')
    expect(mockSendGroup).toHaveBeenCalledWith('group-1', expect.stringContaining('@qa [wfe] 回复已成功处理，流程将继续执行'))
  })

  it('CB02-5 调度器处理失败时不发送成功回执', async () => {
    seedInstance('inst-cb02-5', 'qa')
    vi.mocked(scheduler.resolveCallback).mockImplementationOnce(() => {
      throw new Error('schedule failed')
    })

    emit('qa', { instanceId: 'inst-cb02-5', stepId: 'task-a', type: 'task', status: '成功', detail: '完成' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockSendDirect).toHaveBeenCalledWith('qa', expect.stringContaining('任务汇报处理失败：schedule failed'))
    expect(mockSendDirect).not.toHaveBeenCalledWith('qa', expect.stringContaining('回复已成功处理，流程将继续执行'))
  })
})
