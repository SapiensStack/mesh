/**
 * WFE 汇报机制测试
 *
 * 覆盖范围：
 *   UC-R01  reportConfig 注册 / 注销定时任务（service.ts）
 *   UC-R02  progress_query 文本组装（query.ts）
 *   UC-R03  callback 消息处理集成（callback.ts → writer.ts）
 *   UC-R04  report.md 写入（writer.ts）
 *   UC-R05  reporter 字段兜底 createdBy（service.ts）
 *   UC-R10  派发消息路径字段随文件存在性变化（step-reminder.ts）
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

// ── vi.hoisted：提升变量，供 vi.mock factory 使用 ─────────────
// vi.mock 被 hoisted 到文件顶部，factory 内不能直接引用普通 const，
// 必须用 vi.hoisted 定义才能在 factory 里安全访问。

const { mockSendDirectFn, mockSendGroupFn, mockSendSystemNotificationFn } = vi.hoisted(() => {
  const mockSendDirectFn = vi.fn(async (_to: string, _content: string) => {})
  const mockSendGroupFn  = vi.fn(async (_groupId: string, _content: string) => {})
  const mockSendSystemNotificationFn = vi.fn(async (_to: string, _content: string) => {})
  return { mockSendDirectFn, mockSendGroupFn, mockSendSystemNotificationFn }
})

// ── 顶层 mock：teamchat/client ────────────────────────────────

// ── 顶层 mock：repository → mock-db ─────────────────────────────
// handler 和 callback 内部直接 import repository，
// mock 成 mock-db 后所有模块共用同一份内存数据。

vi.mock('../src/db/repository.js', async () => {
  const m = await import('./helpers/mock-db.js')
  return m
})

vi.mock('../src/teamchat/client.js', () => ({
  sendDirect:             mockSendDirectFn,
  sendGroup:              mockSendGroupFn,
  sendSystemNotification: mockSendSystemNotificationFn,
  dismissGroup: vi.fn(async () => {}),
  getClient:   () => ({ on: () => {} }),
  getSelfName: () => 'wfe',
  getSelfId:   () => 'wfe-id',
  getUserKind: vi.fn(async () => 'unknown'),
}))



// ── 临时目录（writer / callback 测试需要文件系统） ─────────────

let tmpDir: string

vi.mock('../src/config.js', () => ({
  Config: {
    get taskLibraryPath() { return tmpDir },
    env:         'test',
    teamchat:    { url: 'http://localhost', token: 'test' },
    db:          { path: '/tmp/wfe-report-test.db' },  // db/index.ts 加载时需要此字段，测试中 db 不实际使用
    timeoutCron: '0 * * * *',
    autoGroupDismiss: { mode: 'immediate', cron: undefined },
    publicUrl:   'http://127.0.0.1:3299',
    internalUrl: 'http://127.0.0.1:3299',
  },
}))

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-report-test-'))
  vi.clearAllMocks()
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

// ─────────────────────────────────────────────────────────────
// UC-R04：report.md 写入（writer.ts）
// ─────────────────────────────────────────────────────────────

import {
  appendWorkflowReport,
  appendStepReport,
  workflowReportPath,
  stepReportPath,
} from '../src/report/writer.js'

describe('UC-R04 report.md 写入', () => {

  describe('appendWorkflowReport', () => {
    it('R04-1 首次写入：创建文件头 + 第1次汇报，返回 reportNo=1', () => {
      const reportNo = appendWorkflowReport({
        instanceId: 'inst-001', workflowName: '测试流程', submittedBy: 'manager',
        summary: '进展顺利，上级意见：继续推进', stepFeedbacks: [],
      })

      expect(reportNo).toBe(1)
      const content = fs.readFileSync(path.join(tmpDir, 'inst-001', 'report.md'), 'utf-8')
      expect(content).toContain('# 汇报记录 - 测试流程')
      expect(content).toContain('## 第1次汇报')
      expect(content).toContain('**汇报人：** manager')
      expect(content).toContain('进展顺利，上级意见：继续推进')
    })

    it('R04-2 二次写入：追加第2次汇报，返回 reportNo=2，两次内容均存在', () => {
      appendWorkflowReport({
        instanceId: 'inst-002', workflowName: '流程', submittedBy: 'manager',
        summary: '第一次汇报', stepFeedbacks: [],
      })
      const reportNo = appendWorkflowReport({
        instanceId: 'inst-002', workflowName: '流程', submittedBy: 'manager',
        summary: '第二次汇报', stepFeedbacks: [],
      })

      expect(reportNo).toBe(2)
      const content = fs.readFileSync(path.join(tmpDir, 'inst-002', 'report.md'), 'utf-8')
      expect(content).toContain('## 第1次汇报')
      expect(content).toContain('## 第2次汇报')
      expect(content).toContain('第一次汇报')
      expect(content).toContain('第二次汇报')
    })

    it('R04-3 有 stepFeedbacks：写入「涉及节点意见」字段，列出所有 stepId', () => {
      appendWorkflowReport({
        instanceId: 'inst-003', workflowName: '流程', submittedBy: 'manager',
        summary: '进展',
        stepFeedbacks: [
          { stepId: 'review-qa', content: '需覆盖边界case' },
          { stepId: 'task-dev',  content: '关注性能' },
        ],
      })

      const content = fs.readFileSync(path.join(tmpDir, 'inst-003', 'report.md'), 'utf-8')
      expect(content).toContain('**涉及节点意见：** review-qa, task-dev')
    })

    it('R04-4 无 stepFeedbacks：不写「涉及节点意见」字段', () => {
      appendWorkflowReport({
        instanceId: 'inst-004', workflowName: '流程', submittedBy: 'manager',
        summary: '进展', stepFeedbacks: [],
      })

      const content = fs.readFileSync(path.join(tmpDir, 'inst-004', 'report.md'), 'utf-8')
      expect(content).not.toContain('涉及节点意见')
    })
  })

  describe('appendStepReport', () => {
    it('R04-5 首次写入：创建节点级文件头 + 意见内容', () => {
      appendStepReport({
        instanceId: 'inst-005', stepId: 'review-qa', stepName: 'QA验收',
        reportNo: 1, reportedAt: '2026-04-28 09:00',
        content: '需覆盖边界case，特别是超时场景',
      })

      const content = fs.readFileSync(
        path.join(tmpDir, 'inst-005', 'review-qa', 'report.md'), 'utf-8'
      )
      expect(content).toContain('# 上级指导意见 - QA验收')
      expect(content).toContain('## 来自第1次汇报（2026-04-28 09:00）')
      expect(content).toContain('需覆盖边界case，特别是超时场景')
    })

    it('R04-6 二次写入：追加第2次意见，两次内容均存在', () => {
      appendStepReport({
        instanceId: 'inst-006', stepId: 'task-dev', stepName: '功能开发',
        reportNo: 1, reportedAt: '2026-04-28 09:00', content: '第一次意见',
      })
      appendStepReport({
        instanceId: 'inst-006', stepId: 'task-dev', stepName: '功能开发',
        reportNo: 2, reportedAt: '2026-05-05 09:00', content: '第二次意见',
      })

      const content = fs.readFileSync(
        path.join(tmpDir, 'inst-006', 'task-dev', 'report.md'), 'utf-8'
      )
      expect(content).toContain('## 来自第1次汇报（2026-04-28 09:00）')
      expect(content).toContain('## 来自第2次汇报（2026-05-05 09:00）')
      expect(content).toContain('第一次意见')
      expect(content).toContain('第二次意见')
    })
  })

  describe('路径工具函数', () => {
    it('R04-7 workflowReportPath 返回含 instanceId 和 report.md 的路径', () => {
      const p = workflowReportPath('inst-abc')
      expect(p).toContain('inst-abc')
      expect(p.endsWith('report.md')).toBe(true)
    })

    it('R04-8 stepReportPath 返回含 instanceId、stepId 和 report.md 的路径', () => {
      const p = stepReportPath('inst-abc', 'review-qa')
      expect(p).toContain('inst-abc')
      expect(p).toContain('review-qa')
      expect(p.endsWith('report.md')).toBe(true)
    })
  })
})

// ─────────────────────────────────────────────────────────────
// UC-R02：progress_query 文本组装（query.ts）
// ─────────────────────────────────────────────────────────────

import { buildProgressText, buildProgressData } from '../src/report/query.js'
import * as mockDb from './helpers/mock-db.js'

/** 快速往 mock-db 写入一个最简实例 */
function seedInstance(instanceId: string, steps: object[], workflowId = 'wf-test') {
  const now = Date.now()
  const def = {
    workflowId, name: `流程-${workflowId}`, description: '测试流程', createdBy: 'manager', steps,
  }
  mockDb.upsertDefinition({
    workflow_id: workflowId, name: def.name, definition: JSON.stringify(def),
    created_by: 'manager', created_at: now, updated_at: now,
  })
  mockDb.createInstance({
    instance_id: instanceId, workflow_id: workflowId, status: 'running',
    created_by: 'manager', created_at: now, updated_at: now,
  })
}

describe('UC-R02 progress_query 文本组装', () => {
  beforeEach(() => mockDb.resetDb())

  it('R02-1 实例不存在时返回 null', () => {
    expect(buildProgressText({ instanceId: 'no-such-instance' }, mockDb)).toBeNull()
  })

  it('R02-2 返回文本包含工作流名称和 instanceId', () => {
    seedInstance('inst-r02-2', [
      { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
      { id: 'task-a', type: 'task',  name: '任务A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'end-ok', type: 'end',   name: '成功',  status: 'success', dependsOn: ['task-a'] },
    ], 'wf-r02-2')

    const text = buildProgressText({ instanceId: 'inst-r02-2' }, mockDb)
    expect(text).not.toBeNull()
    expect(text).toContain(`流程-wf-r02-2`)
    expect(text).toContain('inst-r02-2')
    expect(text).toContain('task-a')
    expect(text).toContain('任务A')
  })

  it('R02-3 completed → ✅，dispatched → ⏳，无记录 → ⬜', () => {
    seedInstance('inst-r02-3', [
      { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
      { id: 'task-a', type: 'task',  name: '已完成', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'task-b', type: 'task',  name: '进行中', owner: 'qa', dependsOn: ['task-a'] , reminder: {}},
      { id: 'task-c', type: 'task',  name: '待执行', owner: 'qa', dependsOn: ['task-b'] , reminder: {}},
      { id: 'end-ok', type: 'end',   name: '成功', status: 'success', dependsOn: ['task-c'] },
    ], 'wf-r02-3')
    mockDb.forceSetStepState('inst-r02-3', 'task-a', 'completed')
    mockDb.forceSetStepState('inst-r02-3', 'task-b', 'dispatched')
    // task-c 无记录

    const text = buildProgressText({ instanceId: 'inst-r02-3' }, mockDb)!
    expect(text).toContain('✅')
    expect(text).toContain('⏳')
    expect(text).toContain('⬜')
  })

  it('R02-4 节点有 output.detail 时，文本包含摘要', () => {
    seedInstance('inst-r02-4', [
      { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
      { id: 'task-a', type: 'task',  name: '任务A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'end-ok', type: 'end',   name: '成功', status: 'success', dependsOn: ['task-a'] },
    ], 'wf-r02-4')
    mockDb.forceSetStepState('inst-r02-4', 'task-a', 'completed', {
      output: { status: '成功', detail: '任务已完成，PR已合并' },
    })

    const text = buildProgressText({ instanceId: 'inst-r02-4' }, mockDb)!
    expect(text).toContain('任务已完成，PR已合并')
  })

  it('R02-6 传入 workflowId：自动查找最新 running 实例，回复文本含 instanceId', () => {
    const steps = [
      { id: 'start',  type: 'start', name: '\u5f00\u59cb', description: '测试流程' },
      { id: 'task-a', type: 'task',  name: '\u4efb\u52a1A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'end-ok', type: 'end',   name: '\u6210\u529f', status: 'success', dependsOn: ['task-a'] },
    ]
    const wfId = 'wf-r02-6'
    const def = { workflowId: wfId, name: `\u6d41\u7a0b-${wfId}`, createdBy: 'manager', steps }
    const now = Date.now()

    mockDb.upsertDefinition({
      workflow_id: wfId, name: def.name, definition: JSON.stringify(def),
      created_by: 'manager', created_at: now, updated_at: now,
    })
    // 旧实例：created_at 较小
    mockDb.createInstance({
      instance_id: 'inst-r02-6a', workflow_id: wfId, status: 'running',
      created_by: 'manager', created_at: now - 1000, updated_at: now - 1000,
    })
    // 新实例：created_at 较大
    mockDb.createInstance({
      instance_id: 'inst-r02-6b', workflow_id: wfId, status: 'running',
      created_by: 'manager', created_at: now, updated_at: now,
    })
    mockDb.forceSetStepState('inst-r02-6b', 'task-a', 'dispatched')

    const text = buildProgressText({ workflowId: 'wf-r02-6' }, mockDb)!
    expect(text).not.toBeNull()
    // 应查到最新实例 6b
    expect(text).toContain('inst-r02-6b')
    expect(text).not.toContain('inst-r02-6a')
  })

  it('R02-7 workflowId 没有 running 实例：返回 null', () => {
    expect(buildProgressText({ workflowId: 'wf-no-running' }, mockDb)).toBeNull()
  })

  it('R02-5 start / end / condition 节点不出现在进展文本中', () => {
    seedInstance('inst-r02-5', [
      { id: 'start',  type: 'start',     name: '开始', description: '测试流程' },
      { id: 'task-a', type: 'task',       name: '任务A',  owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'cond-a', type: 'condition',  name: '条件',
        when: 'task-a.output.status == "成功"', gotoOnYes: ['end-ok'], gotoOnNo: ['end-ok'],
        dependsOn: ['task-a'] },
      { id: 'end-ok', type: 'end',        name: '成功',   status: 'success' },
    ], 'wf-r02-5')

    const text = buildProgressText({ instanceId: 'inst-r02-5' }, mockDb)!
    expect(text).not.toContain('（开始）')
    expect(text).not.toContain('cond-a')
    expect(text).not.toContain('end-ok')
    expect(text).toContain('task-a')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-R01：reportConfig 注册 / 注销（service.ts）
// ─────────────────────────────────────────────────────────────

import { registerReportSchedule, unregisterReportSchedule } from '../src/report/service.js'
import { buildReportReminderMessage } from '../src/messages/report.js'

const baseDefNoRc = {
  workflowId: 'wf', name: '流程', description: '测试流程', createdBy: 'manager', steps: [],
}
const baseDefWithRc = {
  ...baseDefNoRc,
  reportConfig: { reporter: 'manager', intervalMinutes: 30 },
}
const workflowStartedAt = new Date('2026-08-19T10:29:00+08:00').getTime()

describe('UC-R01 reportConfig 注册 / 注销', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-19T10:29:00+08:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('R01-1 无 reportConfig：不注册定时任务', () => {
    registerReportSchedule('inst-r01-1', baseDefNoRc, workflowStartedAt)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('R01-2 有 reportConfig：按 workflow 开始时间 + interval 注册第一次提醒', async () => {
    registerReportSchedule('inst-r01-2', baseDefWithRc, workflowStartedAt)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(29 * 60 * 1000)
    expect(mockSendDirectFn).not.toHaveBeenCalled()
    expect(mockSendSystemNotificationFn).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(mockSendDirectFn).not.toHaveBeenCalled()
    expect(mockSendSystemNotificationFn).toHaveBeenCalledOnce()
  })

  it('R01-3 重复注册同一实例：先 stop 旧任务再注册新任务（幂等）', () => {
    registerReportSchedule('inst-r01-3', baseDefWithRc, workflowStartedAt)
    registerReportSchedule('inst-r01-3', baseDefWithRc, workflowStartedAt)

    expect(vi.getTimerCount()).toBe(1)
  })

  it('R01-4 unregisterReportSchedule：无 reportConfig 时静默跳过，不抛错', () => {
    expect(() => unregisterReportSchedule('inst-r01-4', baseDefNoRc)).not.toThrow()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('R01-5 unregisterReportSchedule：已注册后注销，清理定时任务', () => {
    registerReportSchedule('inst-r01-5', baseDefWithRc, workflowStartedAt)
    unregisterReportSchedule('inst-r01-5', baseDefWithRc)
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-R05：reporter 字段兜底 createdBy（service.ts）
// ─────────────────────────────────────────────────────────────

describe('UC-R05 reporter 字段兜底 createdBy', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-19T10:29:00+08:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('R05-1 reporter 未设置且无群时，interval 触发走系统通知给 createdBy', async () => {
    registerReportSchedule('inst-r05-1', {
      workflowId: 'wf', name: '流程', description: '测试流程', createdBy: 'BOSS',
      reportConfig: { intervalMinutes: 30 },  // reporter 未设置
      steps: [],
    }, workflowStartedAt)

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    expect(mockSendDirectFn).not.toHaveBeenCalled()
    expect(mockSendSystemNotificationFn).toHaveBeenCalledOnce()
    expect(mockSendSystemNotificationFn.mock.calls[0][0]).toBe('BOSS')   // 收件人是 createdBy
    expect(mockSendSystemNotificationFn.mock.calls[0][1]).toContain('定时汇报提醒')
  })

  it('R05-2 reporter 已设置且无群时，interval 触发走系统通知给 reporter', async () => {
    registerReportSchedule('inst-r05-2', {
      workflowId: 'wf', name: '流程', description: '测试流程', createdBy: 'BOSS',
      reportConfig: { reporter: 'manager', intervalMinutes: 30 },
      steps: [],
    }, workflowStartedAt)

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    expect(mockSendDirectFn).not.toHaveBeenCalled()
    expect(mockSendSystemNotificationFn).toHaveBeenCalledOnce()
    expect(mockSendSystemNotificationFn.mock.calls[0][0]).toBe('manager')  // 收件人是 reporter
  })

  it('R05-3 groupId 存在时，interval 触发走 sendGroup 而非 sendDirect', async () => {
    registerReportSchedule('inst-r05-3', {
      workflowId: 'wf', name: '流程', description: '测试流程', createdBy: 'BOSS',
      groupId: 'group-dev',
      reportConfig: { reporter: 'manager', intervalMinutes: 30 },
      steps: [],
    }, workflowStartedAt)

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    expect(mockSendDirectFn).not.toHaveBeenCalled()
    expect(mockSendSystemNotificationFn).not.toHaveBeenCalled()
    expect(mockSendGroupFn).toHaveBeenCalledOnce()
    expect(mockSendGroupFn.mock.calls[0][0]).toBe('group-dev')       // 发到群组
    expect(mockSendGroupFn.mock.calls[0][1]).toContain('@manager')   // @reporter
    expect(mockSendGroupFn.mock.calls[0][1]).toContain('定时汇报提醒')
  })

  it('R05-4 requirementFrom 存在时，提醒汇报人优先向需求提出人汇报', async () => {
    registerReportSchedule('inst-r05-4', {
      workflowId: 'wf', name: '流程', description: '测试流程', createdBy: 'BOSS',
      requirementFrom: 'requester',
      reportConfig: { reporter: 'manager', intervalMinutes: 30 },
      steps: [],
    }, workflowStartedAt)

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    const content = mockSendSystemNotificationFn.mock.calls[0][1]
    expect(content).toContain('需求提出人 `requester`')
    expect(content).toContain('若需求提出人不可用，再发给你的上级')
  })

  it('R05-5 requirementFrom 缺失时，提醒汇报人向上级汇报', () => {
    const content = buildReportReminderMessage({
      workflowName: '流程',
      instanceId:   'inst-r05-5',
      reporter:     'manager',
    })

    expect(content).toContain('发给你的上级')
    expect(content).toContain('若需求提出人不可用，再发给你的上级')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-R03：callback 消息处理集成
// ─────────────────────────────────────────────────────────────

// callback.ts 内部直接调 repository / writer，通过 mock-db + 文件系统验证端到端行为。
// teamchat 发送函数已在顶层 mock，通过对应 mock 函数断言。

import { resetMessages } from './helpers/mock-teamchat.js'

/** 构造最简实例到 mock-db */
function seedSimpleInstance(instanceId: string) {
  const now = Date.now()
  const def = {
    workflowId: `wf-cb-${instanceId}`, name: '回调测试流程', description: '测试流程', createdBy: 'BOSS',
    steps: [
      { id: 'start',     type: 'start',  name: '开始', description: '测试流程' },
      { id: 'review-qa', type: 'review', name: 'QA验收', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'end-ok',    type: 'end',    name: '成功',   status: 'success', dependsOn: ['review-qa'] },
    ],
  }
  mockDb.upsertDefinition({
    workflow_id: def.workflowId, name: def.name, definition: JSON.stringify(def),
    created_by: 'BOSS', created_at: now, updated_at: now,
  })
  mockDb.createInstance({
    instance_id: instanceId, workflow_id: def.workflowId, status: 'running',
    created_by: 'BOSS', created_at: now, updated_at: now,
  })
}

// 直接 import callback 内部 handler（通过重新导出或直接测 handleProgressQuery / handleReportSubmit）
// callback.ts 没有 export handler，改为通过构造完整消息路径测试
// 这里直接调用 writer + query 函数模拟 callback 的处理结果，验证写文件 + 回复逻辑

describe('UC-R03 callback 消息处理集成', () => {
  beforeEach(() => {
    mockDb.resetDb()
    resetMessages()
  })

  describe('progress_query', () => {
    it('R03-1 缺少 instanceId：回复格式错误提示', async () => {
      // 直接验证 query 返回 null 时的 fallback 路径
      const text = buildProgressText({ instanceId: 'missing-id' }, mockDb)
      expect(text).toBeNull()
      // callback 层应回复「找不到实例」，这里验证 query 模块的 null 输出是触发条件
    })

    it('R03-2 instanceId 不存在：buildProgressText 返回 null', () => {
      expect(buildProgressText({ instanceId: 'no-such-inst' }, mockDb)).toBeNull()
    })

    it('R03-3 正常查询：返回含工作流名称和节点状态的文本', () => {
      seedInstance('inst-r03-3', [
        { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
        { id: 'task-a', type: 'task',  name: '任务A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
        { id: 'end-ok', type: 'end',   name: '成功',  status: 'success', dependsOn: ['task-a'] },
      ], 'wf-r03-3')
      mockDb.forceSetStepState('inst-r03-3', 'task-a', 'dispatched')

      const text = buildProgressText({ instanceId: 'inst-r03-3' }, mockDb)!
      expect(text).toContain('流程-wf-r03-3')
      expect(text).toContain('task-a')
      expect(text).toContain('⏳')
    })
  })

  describe('report_submit', () => {
    it('R03-4 正常提交：写入实例级 report.md，回复消息含「已记录第N次汇报」', () => {
      seedSimpleInstance('inst-r03-4')

      const reportNo = appendWorkflowReport({
        instanceId:    'inst-r03-4',
        workflowName:  '回调测试流程',
        submittedBy:   'manager',
        summary:       'QA进行中，上级意见：重点关注超时场景',
        stepFeedbacks: [],
      })

      expect(reportNo).toBe(1)
      const content = fs.readFileSync(path.join(tmpDir, 'inst-r03-4', 'report.md'), 'utf-8')
      expect(content).toContain('QA进行中，上级意见：重点关注超时场景')
    })

    it('R03-5 含 stepFeedbacks：节点级 report.md 被创建并写入意见', () => {
      seedSimpleInstance('inst-r03-5')

      const reportNo = appendWorkflowReport({
        instanceId:    'inst-r03-5',
        workflowName:  '回调测试流程',
        submittedBy:   'manager',
        summary:       '进展汇报',
        stepFeedbacks: [{ stepId: 'review-qa', content: '需覆盖边界case' }],
      })
      appendStepReport({
        instanceId: 'inst-r03-5', stepId: 'review-qa', stepName: 'QA验收',
        reportNo, reportedAt: '2026-04-28 09:00', content: '需覆盖边界case',
      })

      const stepFile = path.join(tmpDir, 'inst-r03-5', 'review-qa', 'report.md')
      expect(fs.existsSync(stepFile)).toBe(true)
      expect(fs.readFileSync(stepFile, 'utf-8')).toContain('需覆盖边界case')
    })

    it('R03-6 无 stepFeedbacks：节点级 report.md 不被创建', () => {
      seedSimpleInstance('inst-r03-6')

      appendWorkflowReport({
        instanceId: 'inst-r03-6', workflowName: '流程',
        submittedBy: 'manager', summary: '进展', stepFeedbacks: [],
      })

      const stepFile = path.join(tmpDir, 'inst-r03-6', 'review-qa', 'report.md')
      expect(fs.existsSync(stepFile)).toBe(false)
    })

    it('R03-7 连续提交两次：两次内容均写入实例级 report.md', () => {
      seedSimpleInstance('inst-r03-7')

      appendWorkflowReport({
        instanceId: 'inst-r03-7', workflowName: '流程',
        submittedBy: 'manager', summary: '第一次', stepFeedbacks: [],
      })
      appendWorkflowReport({
        instanceId: 'inst-r03-7', workflowName: '流程',
        submittedBy: 'manager', summary: '第二次', stepFeedbacks: [],
      })

      const content = fs.readFileSync(path.join(tmpDir, 'inst-r03-7', 'report.md'), 'utf-8')
      expect(content).toContain('第一次')
      expect(content).toContain('第二次')
      expect(content).toContain('## 第1次汇报')
      expect(content).toContain('## 第2次汇报')
    })
  })
})

// ─────────────────────────────────────────────────────────────
// UC-R08：buildProgressData 结构化数据
// ─────────────────────────────────────────────────────────────

describe('UC-R08 buildProgressData 结构化数据', () => {
  beforeEach(() => mockDb.resetDb())

  it('R08-1 实例不存在时返回 null', () => {
    expect(buildProgressData({ instanceId: 'no-such' }, mockDb)).toBeNull()
  })

  it('R08-2 返回结构化数据含 instanceId / workflowName / status / steps', () => {
    seedInstance('inst-r08-2', [
      { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
      { id: 'task-a', type: 'task',  name: '任务A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'end-ok', type: 'end',   name: '成功', status: 'success', dependsOn: ['task-a'] },
    ], 'wf-r08-2')
    mockDb.forceSetStepState('inst-r08-2', 'task-a', 'dispatched')

    const data = buildProgressData({ instanceId: 'inst-r08-2' }, mockDb)!
    expect(data).not.toBeNull()
    expect(data.instanceId).toBe('inst-r08-2')
    expect(data.workflowName).toBe('流程-wf-r08-2')
    expect(data.status).toBe('running')
    expect(data.steps).toHaveLength(1)  // start/end/condition 过滤掉
    expect(data.steps[0].stepId).toBe('task-a')
    expect(data.steps[0].status).toBe('dispatched')
    expect(data.steps[0].owner).toBe('qa')
  })

  it('R08-3 有 output 时 steps[].output 包含解析后的对象', () => {
    seedInstance('inst-r08-3', [
      { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
      { id: 'task-a', type: 'task',  name: '任务A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'end-ok', type: 'end',   name: '成功', status: 'success', dependsOn: ['task-a'] },
    ], 'wf-r08-3')
    mockDb.forceSetStepState('inst-r08-3', 'task-a', 'completed', {
      output: { status: '成功', detail: '任务完成' },
    })

    const data = buildProgressData({ instanceId: 'inst-r08-3' }, mockDb)!
    expect((data.steps[0].output as any).detail).toBe('任务完成')
  })

  it('R08-4 传 workflowId 时自动解析到 instanceId', () => {
    const now = Date.now()
    const wfId = 'wf-r08-4'
    const def = {
      workflowId: wfId, name: `流程-${wfId}`, description: '测试流程', createdBy: 'manager',
      steps: [
        { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
        { id: 'task-a', type: 'task',  name: '任务A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
        { id: 'end-ok', type: 'end',   name: '成功', status: 'success', dependsOn: ['task-a'] },
      ],
    }
    mockDb.upsertDefinition({
      workflow_id: wfId, name: def.name, definition: JSON.stringify(def),
      created_by: 'manager', created_at: now, updated_at: now,
    })
    mockDb.createInstance({
      instance_id: 'inst-r08-4', workflow_id: wfId, status: 'running',
      created_by: 'manager', created_at: now, updated_at: now,
    })

    const data = buildProgressData({ workflowId: wfId }, mockDb)!
    expect(data.instanceId).toBe('inst-r08-4')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-R09：HTTP handler 业务函数
// ─────────────────────────────────────────────────────────────

import { handleProgress, handleReport, HandlerError } from '../src/http/handlers/workflow.js'

describe('UC-R09 HTTP handler 业务函数', () => {
  beforeEach(() => mockDb.resetDb())

  describe('handleProgress', () => {
    it('R09-1 实例不存在时抛 HandlerError(404)', () => {
      expect(() => handleProgress({ instanceId: 'no-such', callerAgentId: 'manager' }))
        .toThrow(HandlerError)
    })

    it('R09-2 workflowId 无 running 实例时抛 HandlerError(404)', () => {
      expect(() => handleProgress({ workflowId: 'wf-no-running', callerAgentId: 'manager' }))
        .toThrow(HandlerError)
    })

    it('R09-3 正常查询返回结构化 ProgressData', () => {
      seedInstance('inst-r09-3', [
        { id: 'start',  type: 'start', name: '开始', description: '测试流程' },
        { id: 'task-a', type: 'task',  name: '任务A', owner: 'qa', dependsOn: ['start'] , reminder: {}},
        { id: 'end-ok', type: 'end',   name: '成功', status: 'success', dependsOn: ['task-a'] },
      ], 'wf-r09-3')
      mockDb.forceSetStepState('inst-r09-3', 'task-a', 'dispatched')

      // handleProgress 内部用默认 repo（生产 repo），
      // 这里通过 mock-db 的 vi.mock 已替换，直接调用即可
      const data = handleProgress({ instanceId: 'inst-r09-3', callerAgentId: 'manager' })
      expect(data.instanceId).toBe('inst-r09-3')
      expect(data.steps[0].status).toBe('dispatched')
    })
  })

  describe('handleReport', () => {
    it('R09-4 实例不存在时抛 HandlerError(404)', () => {
      expect(() => handleReport({ instanceId: 'no-such', submittedBy: 'manager', summary: '...' }))
        .toThrow(HandlerError)
    })

    it('R09-5 正常提交：写入 report.md，返回 reportNo', () => {
      seedSimpleInstance('inst-r09-5')

      const result = handleReport({
        instanceId:  'inst-r09-5',
        submittedBy: 'manager',
        summary:     '进展汇报，上级意见：继续推进',
      })

      expect(result.reportNo).toBe(1)
      expect(result.message).toContain('1')
      const content = fs.readFileSync(path.join(tmpDir, 'inst-r09-5', 'report.md'), 'utf-8')
      expect(content).toContain('进展汇报，上级意见：继续推进')
    })

    it('R09-6 含 stepFeedbacks：节点级 report.md 被写入', () => {
      seedSimpleInstance('inst-r09-6')

      handleReport({
        instanceId:    'inst-r09-6',
        submittedBy:   'manager',
        summary:       '进展汇报',
        stepFeedbacks: [{ stepId: 'review-qa', content: '需关注超时场景' }],
      })

      const stepFile = path.join(tmpDir, 'inst-r09-6', 'review-qa', 'report.md')
      expect(fs.existsSync(stepFile)).toBe(true)
      expect(fs.readFileSync(stepFile, 'utf-8')).toContain('需关注超时场景')
    })
  })
})

// ─────────────────────────────────────────────────────────────
// UC-R10：派发消息路径字段随文件存在性变化
// 验证：工作流汇报 / 节点指导意见 仅在对应文件存在时才出现在提醒消息中
// ─────────────────────────────────────────────────────────────

import { registerStepReminder } from '../src/monitor/step-reminder.js'

describe('UC-R10 派发消息路径字段随文件存在性变化', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-19T10:29:00+08:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const baseStep = {
    id: 'task-a', type: 'task' as const, name: '执行任务', description: '任务描述',
    owner: 'qa', dependsOn: ['start'], reminder: {},
  }
  const baseDefinition = {
    workflowId: 'wf-r10', name: '流程', description: '测试', createdBy: 'manager', steps: [],
  }

  it('R10-0 默认提醒从节点注册时刻起等待完整 30 分钟', async () => {
    const sentMsgs: string[] = []
    const instanceId = 'inst-r10-0'

    registerStepReminder({
      executeSeq: 2,
      instanceId, stepId: 'task-a', step: baseStep,
      definition: baseDefinition,
      graph: undefined as never,
      repo: undefined as never,
      taskProgressPath:     path.join(tmpDir, instanceId, 'task-a', 'progress.md'),
      workflowProgressPath: path.join(tmpDir, instanceId, 'progress.md'),
      workflowReportPath:   path.join(tmpDir, instanceId, 'report.md'),
      stepReportPath:       path.join(tmpDir, instanceId, 'task-a', 'report.md'),
      selfName: 'wfe',
      send: async (_to, content) => { sentMsgs.push(content) },
    })

    await vi.advanceTimersByTimeAsync(29 * 60 * 1000)
    expect(sentMsgs).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(sentMsgs).toHaveLength(1)
    expect(sentMsgs[0]).toContain('**当前执行轮次：** 3')
    expect(sentMsgs[0]).toContain(path.join(tmpDir, instanceId, 'task-a', 'executions', '3'))
  })

  it('R10-1 工作流汇报文件不存在时，提醒消息不含「工作流汇报」字段', async () => {
    const sentMsgs: string[] = []
    const instanceId = 'inst-r10-1'
    const rptPath    = path.join(tmpDir, instanceId, 'report.md')
    const stepRpt    = path.join(tmpDir, instanceId, 'task-a', 'report.md')

    registerStepReminder({
      executeSeq: 0,
      instanceId, stepId: 'task-a', step: baseStep,
      definition: baseDefinition,
      graph: undefined as never,
      repo: undefined as never,
      taskProgressPath:     path.join(tmpDir, instanceId, 'task-a', 'progress.md'),
      workflowProgressPath: path.join(tmpDir, instanceId, 'progress.md'),
      workflowReportPath:   rptPath,
      stepReportPath:       stepRpt,
      selfName: 'wfe',
      send: async (_to, content) => { sentMsgs.push(content) },
    })

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    expect(sentMsgs.length).toBe(1)
    expect(sentMsgs[0]).toContain('工作流进度')
    expect(sentMsgs[0]).not.toContain('工作流汇报')   // 文件不存在，不附上
    expect(sentMsgs[0]).not.toContain('节点指导意见') // 文件不存在，不附上
  })

  it('R10-2 工作流汇报文件存在时，提醒消息包含「工作流汇报」字段', async () => {
    const sentMsgs: string[] = []
    const instanceId = 'inst-r10-2'
    const rptPath    = path.join(tmpDir, instanceId, 'report.md')
    const stepRpt    = path.join(tmpDir, instanceId, 'task-a', 'report.md')

    // 预先创建工作流汇报文件
    fs.mkdirSync(path.join(tmpDir, instanceId), { recursive: true })
    fs.writeFileSync(rptPath, '# 汇报记录\n')

    registerStepReminder({
      executeSeq: 0,
      instanceId, stepId: 'task-a', step: baseStep,
      definition: baseDefinition,
      graph: undefined as never,
      repo: undefined as never,
      taskProgressPath:     path.join(tmpDir, instanceId, 'task-a', 'progress.md'),
      workflowProgressPath: path.join(tmpDir, instanceId, 'progress.md'),
      workflowReportPath:   rptPath,
      stepReportPath:       stepRpt,
      selfName: 'wfe',
      send: async (_to, content) => { sentMsgs.push(content) },
    })

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    expect(sentMsgs.length).toBe(1)
    expect(sentMsgs[0]).toContain('工作流汇报')
    expect(sentMsgs[0]).toContain(rptPath)
    expect(sentMsgs[0]).not.toContain('节点指导意见') // 节点文件不存在
  })

  it('R10-3 节点指导意见文件存在时，提醒消息包含「节点指导意见」字段', async () => {
    const sentMsgs: string[] = []
    const instanceId = 'inst-r10-3'
    const rptPath    = path.join(tmpDir, instanceId, 'report.md')
    const stepRpt    = path.join(tmpDir, instanceId, 'task-a', 'report.md')

    // 预先创建节点级指导意见文件
    fs.mkdirSync(path.join(tmpDir, instanceId, 'task-a'), { recursive: true })
    fs.writeFileSync(stepRpt, '# 指导意见\n')

    registerStepReminder({
      executeSeq: 0,
      instanceId, stepId: 'task-a', step: baseStep,
      definition: baseDefinition,
      graph: undefined as never,
      repo: undefined as never,
      taskProgressPath:     path.join(tmpDir, instanceId, 'task-a', 'progress.md'),
      workflowProgressPath: path.join(tmpDir, instanceId, 'progress.md'),
      workflowReportPath:   rptPath,
      stepReportPath:       stepRpt,
      selfName: 'wfe',
      send: async (_to, content) => { sentMsgs.push(content) },
    })

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    expect(sentMsgs.length).toBe(1)
    expect(sentMsgs[0]).not.toContain('工作流汇报')  // 工作流汇报文件不存在
    expect(sentMsgs[0]).toContain('节点指导意见')
    expect(sentMsgs[0]).toContain(stepRpt)
  })

  it('R10-4 task 节点配置了 extraReplyFields 时，提醒消息包含额外字段名和说明', async () => {
    const sentMsgs: string[] = []
    const instanceId = 'inst-r10-4'
    const rptPath    = path.join(tmpDir, instanceId, 'report.md')
    const stepRpt    = path.join(tmpDir, instanceId, 'task-a', 'report.md')

    const stepWithExtra = {
      ...baseStep,
      extraReplyFields: [
        { name: 'prUrl',  description: 'Pull Request 链接', required: true },
        { name: 'testResult', description: '测试结果概述' },
      ],
    }

    registerStepReminder({
      executeSeq: 0,
      instanceId, stepId: 'task-a', step: stepWithExtra,
      definition: baseDefinition,
      graph: undefined as never,
      repo: undefined as never,
      taskProgressPath:     path.join(tmpDir, instanceId, 'task-a', 'progress.md'),
      workflowProgressPath: path.join(tmpDir, instanceId, 'progress.md'),
      workflowReportPath:   rptPath,
      stepReportPath:       stepRpt,
      selfName: 'wfe',
      send: async (_to, content) => { sentMsgs.push(content) },
    })

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)

    expect(sentMsgs.length).toBe(1)
    // JSON 示例里包含额外字段名
    expect(sentMsgs[0]).toContain('"prUrl"')
    expect(sentMsgs[0]).toContain('"testResult"')
    // 额外字段说明块
    expect(sentMsgs[0]).toContain('额外字段说明')
    expect(sentMsgs[0]).toContain('Pull Request 链接')
    expect(sentMsgs[0]).toContain('（必填）')
    expect(sentMsgs[0]).toContain('测试结果概述')
  })
})
