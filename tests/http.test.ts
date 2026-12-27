/**
 * HTTP 接口测试
 *
 * 覆盖范围：
 *   UC-H01  POST /api/workflow/start
 *   UC-H02  GET  /api/workflow/progress
 *   UC-H03  POST /api/workflow/report
 *
 * 测试策略：
 *   - 直接用 Fastify inject（不启动真实网络），零网络开销
 *   - repository 通过 vi.mock 替换为 mock-db
 *   - scheduler.start 通过 vi.mock 替换（避免触发真实调度逻辑）
 *   - 文件写入通过 tmpDir 隔离
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { findSabioMeta } from '@sanguinius/sabio-client-sdk'
import fs from 'fs'
import path from 'path'
import os from 'os'

// ── hoisted mocks ─────────────────────────────────────────────

const { mockInstanceId } = vi.hoisted(() => ({
  mockInstanceId: 'test-instance-abc123',
}))

// mock scheduler.start + validateDefinition，避免触发真实调度和校验
vi.mock('../src/engine/scheduler.js', () => ({
  createWorkflowId: (name?: string) => {
    const slug = (name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'workflow'
    return `wf_${slug}_260914_test1234`
  },
  scheduler: {
    start: vi.fn(async () => mockInstanceId),
    revert: vi.fn(async () => undefined),
    pause: vi.fn(async (instanceId: string) => ({
      instanceId, status: 'paused', pausedStepIds: ['review-qa'],
    })),
    resumePaused: vi.fn(async (instanceId: string) => ({
      instanceId, status: 'running', resumedStepIds: ['review-qa'],
    })),
    resolveCallback: vi.fn(),
    invalidateGraph: vi.fn(),
    assertPausedSettled: vi.fn(),
    isUpgrading: vi.fn(() => false),
    beginUpgrade: vi.fn(),
    endUpgrade: vi.fn(),
  },
  validateDefinition: vi.fn(),   // 透传，不做任何校验
}))

// mock config（含 publicUrl）
vi.mock('../src/config.js', () => ({
  Config: {
    get taskLibraryPath() { return tmpDir },
    env:         'test',
    teamchat:    { url: 'http://localhost', token: 'test' },
    db:          { path: '/tmp/wfe-http-test.db' },
    timeoutCron: '0 * * * *',
    autoGroupDismiss: { mode: 'immediate', cron: undefined },
    mcp:         { port: 3299 },
    publicUrl:   'http://127.0.0.1:3299',
    internalUrl: 'http://127.0.0.1:3299',
  },
}))

// mock repository → mock-db
vi.mock('../src/db/repository.js', async () => {
  const m = await import('./helpers/mock-db.js')
  return m
})

// mock teamchat client（server 启动时会 import）
vi.mock('../src/teamchat/client.js', () => ({
  sendDirect:             vi.fn(async () => {}),
  sendSystemNotification: vi.fn(async () => {}),
  sendGroup:              vi.fn(async () => {}),
  dismissGroup:           vi.fn(async () => {}),
  getClient:              () => ({ on: () => {} }),
  getSelfName:            () => 'wfe',
  getSelfId:              () => 'wfe-id',
  getUserKind:            vi.fn(async (userId: string) => userId === 'qa' ? 'person' : 'unknown'),
}))

vi.mock('../src/teamchat/api.js', () => ({
  verifyAdminViewer: vi.fn(async () => ({ ok: true })),
  verifyAdminToken: vi.fn(async () => ({ ok: true, viewerId: 'admin-1', viewerKind: 'admin' })),
  verifyCallerToken: vi.fn(async () => ({ userId: 'manager', name: 'Manager', kind: 'agent' })),
}))

// mock report/service（避免注册真实定时任务）
vi.mock('../src/report/service.js', () => ({
  registerReportSchedule:   vi.fn(),
  unregisterReportSchedule: vi.fn(),
  sendWorkflowEndReport:    vi.fn(),
}))

// tmpDir（被 config mock 中的 getter 引用）
let tmpDir: string

// ── 测试脚手架 ────────────────────────────────────────────────

import Fastify from 'fastify'
import { workflowRoutes } from '../src/http/routes/workflow.js'
import * as mockDb from './helpers/mock-db.js'
import * as mockTeamchat from '../src/teamchat/client.js'
import * as teamchatApi from '../src/teamchat/api.js'
import { createReviewFormToken } from '../src/review/form-token.js'
import { createTaskFormToken } from '../src/forms/form-token.js'
import type { ScheduledReminder } from '../src/db/schema.js'
import { initWorkflowProgress } from '../src/progress/writer.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerMcpTools } from '../src/mcp/tools.js'
import { mcpRequestStorage } from '../src/mcp/context.js'

let app: ReturnType<typeof Fastify>

function seedInstance(instanceId: string, workflowId = 'wf-test', createdBy = 'manager') {
  const now = Date.now()
  const def = {
    workflowId,
    name: `流程-${workflowId}`,
    description: '测试流程',
    createdBy,
    requirementFrom: 'requester',
    steps: [
      { id: 'start',     type: 'start',  name: '开始',   description: '流程入口' },
      { id: 'review-qa', type: 'review', name: 'QA验收', description: 'QA验收节点', owner: 'qa', dependsOn: ['start'] , reminder: {}},
      { id: 'end-ok',    type: 'end',    name: '成功',   description: '流程结束', status: 'success', dependsOn: ['review-qa'] },
    ],
  }
  mockDb.upsertDefinition({
    workflow_id: workflowId, name: def.name, definition: JSON.stringify(def),
    created_by: createdBy, created_at: now, updated_at: now,
  })
  mockDb.createInstance({
    instance_id: instanceId, workflow_id: workflowId, status: 'running',
    created_by: createdBy, created_at: now, updated_at: now,
  })
}

describe('MCP 跨创建者读取工作流实例', () => {
  type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean }
  type ToolHandler = (params: Record<string, unknown>) => Promise<ToolResult>
  let tools: Map<string, ToolHandler>
  const queries = [
    { name: 'workflow_list_instances', params: {} },
    { name: 'workflow_get_instance', params: { instanceId: 'shared-instance' } },
    { name: 'workflow_progress', params: { instanceId: 'shared-instance' } },
    { name: 'workflow_progress', params: { workflowId: 'shared-workflow' } },
    { name: 'workflow_step_history', params: { instanceId: 'shared-instance', stepId: 'review-qa' } },
  ]

  beforeEach(() => {
    seedInstance('shared-instance', 'shared-workflow', 'other-creator')
    tools = new Map()
    registerMcpTools({
      tool: (name: string, _description: string, _schema: unknown, handler: ToolHandler) => tools.set(name, handler),
    } as unknown as McpServer)
  })

  function callTool(name: string, params: Record<string, unknown>, callerAgentId = 'manager') {
    return mcpRequestStorage.run({ callerAgentId }, () => tools.get(name)!(params))
  }

  it.each(queries)('$name 允许非创建者读取', async ({ name, params }) => {
    const result = await callTool(name, params)
    expect(result.isError).not.toBe(true)
    const data = JSON.parse(result.content[0].text)
    if (name === 'workflow_list_instances') {
      expect(data.list.map((item: { instance_id: string }) => item.instance_id)).toContain('shared-instance')
    } else if (name === 'workflow_get_instance') {
      expect(data.instance.instance_id).toBe('shared-instance')
    } else {
      expect(data.instanceId).toBe('shared-instance')
    }
  })

  it.each(queries)('$name 缺少调用身份仍拒绝读取', async ({ name, params }) => {
    const result = await callTool(name, params, '')
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0].text).error).toBe('MCP_AGENT_IDENTITY_REQUIRED')
  })

  it.each(queries.filter(query => query.name !== 'workflow_list_instances'))('$name 不存在的实例仍返回错误', async ({ name, params }) => {
    const missingParams = 'workflowId' in params
      ? { workflowId: 'missing-workflow' }
      : { ...params, instanceId: 'missing-instance' }
    const result = await callTool(name, missingParams)
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0].text).error).toMatch(/不存在|没有正在运行中的实例/)
  })

  it('跨创建者读取保留完整节点历史与注入输入', async () => {
    mockDb.resetStepForLoop('shared-instance', 'review-qa', { feedback: '第一轮意见' })
    mockDb.resetStepForLoop('shared-instance', 'review-qa', { feedback: '第二轮意见' })
    const result = await callTool('workflow_step_history', { instanceId: 'shared-instance', stepId: 'review-qa' })
    expect(result.isError).not.toBe(true)
    expect(JSON.parse(result.content[0].text).history).toMatchObject([
      { execute_seq: 0, inject_input: { feedback: '第一轮意见' } },
      { execute_seq: 1, inject_input: { feedback: '第二轮意见' } },
    ])
  })

  it('列表保留状态、工作流筛选和分页', async () => {
    seedInstance('second-instance', 'shared-workflow', 'third-creator')
    seedInstance('unrelated-instance', 'unrelated-workflow', 'other-creator')
    const result = await callTool('workflow_list_instances', {
      status: ['running'], workflowId: 'shared', page: 2, pageSize: 1,
    })
    expect(JSON.parse(result.content[0].text)).toMatchObject({ total: 2, page: 2, pageSize: 1, list: [expect.anything()] })
  })

  it.each(['workflow_pause', 'workflow_resume'])('%s 不放宽写权限', async name => {
    const result = await callTool(name, { instanceId: 'shared-instance' })
    expect(result.isError).toBe(true)
    expect(mockDb.getInstance('shared-instance')?.status).toBe('running')
  })

  it.each([
    '/api/workflow/instances/shared-instance',
    '/api/workflow/progress?instanceId=shared-instance',
    '/api/workflow/instances/shared-instance/steps/review-qa/history',
  ])('HTTP 读取权限保持不变：%s', async url => {
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(403)
  })

  it('HTTP 列表仍限制创建者', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/workflow/instances' })
    expect(response.json().list).toEqual([])
  })
})

function seedTaskInstance(instanceId: string, workflowId = 'wf-task-form') {
  const now = Date.now()
  const def = {
    workflowId,
    name: `流程-${workflowId}`,
    description: '测试流程',
    createdBy: 'manager',
    requirementFrom: 'requester',
    steps: [
      { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
      {
        id: 'task-qa',
        type: 'task',
        name: 'QA执行',
        description: 'QA执行节点',
        owner: 'qa',
        dependsOn: ['start'],
        reminder: {},
        extraReplyFields: [
          { name: 'reportUrl', description: '报告链接', required: true },
          { name: 'note', description: '补充说明' },
        ],
      },
      { id: 'end-ok', type: 'end', name: '成功', description: '流程结束', status: 'success', dependsOn: ['task-qa'] },
    ],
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

function seedReminder(overrides: Partial<ScheduledReminder> = {}) {
  const now = Date.now()
  const reminder: ScheduledReminder = {
    id:            overrides.id ?? `rem-${Math.random().toString(36).slice(2)}`,
    creator_id:    overrides.creator_id ?? 'agent-a',
    report_to:     overrides.report_to ?? 'person-a',
    title:         overrides.title ?? '测试提醒',
    content:       overrides.content ?? '提醒内容',
    schedule_type: overrides.schedule_type ?? 'once',
    trigger_at:    overrides.trigger_at ?? now + 60_000,
    cron_expr:     overrides.cron_expr ?? null,
    status:        overrides.status ?? 'active',
    context:       overrides.context ?? JSON.stringify({ ticket: 'T-1' }),
    fired_count:   overrides.fired_count ?? 0,
    max_fires:     overrides.max_fires ?? null,
    last_fired_at: overrides.last_fired_at ?? null,
    created_at:    overrides.created_at ?? now,
    updated_at:    overrides.updated_at ?? now,
  }
  mockDb.createScheduledReminder(reminder)
  return reminder
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-http-test-'))
  mockDb.resetDb()
  vi.clearAllMocks()

  app = Fastify({ logger: false })
  app.addHook('onRequest', async (req) => {
    if (!req.headers['x-api-token']) req.headers['x-api-token'] = 'test-agent-token'
  })
  app.register(workflowRoutes, { prefix: '/api/workflow' })
  await app.ready()
})

afterEach(async () => {
  await app.close()
  vi.unstubAllGlobals()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

// ─────────────────────────────────────────────────────────────
// UC-H00：GET /api/workflow/ping
// ─────────────────────────────────────────────────────────────

describe('UC-H00 GET /api/workflow/ping', () => {
  it('H00-1 返回 200 + ok + service + time', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/workflow/ping' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.service).toBe('wfe')
    expect(typeof body.time).toBe('string')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H01s：POST /api/workflow/save
// ─────────────────────────────────────────────────────────────

describe('UC-H01s POST /api/workflow/save', () => {
  const validDef = {
    workflowId: 'wf-save-001',
    name: '保存测试流程',
    description: '测试用流程',
    createdBy: 'manager',
    requirementFrom: 'requester',
    steps: [
      { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
      { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
      { id: 'end-ok', type: 'end',   name: '成功', description: '流程结束', status: 'success', dependsOn: ['task-a'] },
    ],
  }

  it('H01s-1 正常保存：返回 200 + workflowId + previewUrl + message', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/save',
      payload: { definition: validDef },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.workflowId).toBe('wf-save-001')
    expect(body.previewUrl).toContain('wf-save-001')
    expect(body.previewUrl).toContain('/web/')
    expect(body.message).toContain('保存测试流程')
  })

  it('H01s-2 重复保存同一 workflowId：返回 400 + 错误提示', async () => {
    // 第一次保存
    await app.inject({ method: 'POST', url: '/api/workflow/save', payload: { definition: validDef } })
    // 第二次保存同一 workflowId
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/save',
      payload: { definition: validDef },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('wf-save-001')
    expect(res.json().error).toContain('已存在')
  })

  it('H01s-3 缺少 definition：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/save',
      payload: {},
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBeTruthy()
  })

  it('H01s-4 缺少 workflowId：自动生成并持久化', async () => {
    const { workflowId: _omit, ...defWithoutId } = validDef
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/save',
      payload: { definition: defWithoutId },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.workflowId).toMatch(/^wf_workflow_\d{6}_[A-Za-z0-9_-]{8}$/)
    expect(body.previewUrl).toContain(body.workflowId)
    expect(mockDb.getDefinition(body.workflowId)).not.toBeNull()
  })

  it('H01s-4b 显式传入空 workflowId：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/save',
      payload: { definition: { ...validDef, workflowId: '' } },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('workflowId')
  })

  it('H01s-5 缺少必填字段（缺 requirementFrom）：返回 400', async () => {
    const { requirementFrom: _omit, ...defWithoutRequirementFrom } = validDef
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/save',
      payload: { definition: defWithoutRequirementFrom },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('requirementFrom')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H01：POST /api/workflow/start
// ─────────────────────────────────────────────────────────────

describe('UC-H01 POST /api/workflow/start', () => {
  it('H01-0 拒绝无效 Agent token', async () => {
    vi.mocked(teamchatApi.verifyCallerToken).mockResolvedValueOnce(null)
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/start',
      payload: { workflowId: 'wf-start-001' },
    })
    expect(res.statusCode).toBe(401)
  })

  it('H01-0b 非创建者不能启动且不创建实例', async () => {
    seedInstance('seed-instance', 'wf-start-ownership')
    vi.mocked(teamchatApi.verifyCallerToken).mockResolvedValueOnce({
      userId: 'other-agent', name: 'Other', kind: 'agent',
    })
    const { scheduler } = await import('../src/engine/scheduler.js')
    vi.mocked(scheduler.start).mockClear()
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/start',
      payload: { workflowId: 'wf-start-ownership' },
    })
    expect(res.statusCode).toBe(403)
    expect(scheduler.start).not.toHaveBeenCalled()
  })
  const validDef = {
    workflowId: 'wf-start-001',
    name: '启动测试流程',
    description: '测试用流程',
    createdBy: 'manager',
    requirementFrom: 'requester',
    steps: [
      { id: 'start',  type: 'start', name: '开始', description: '流程入口' },
      { id: 'task-a', type: 'task',  name: '任务A', description: '执行任务', owner: 'qa', dependsOn: ['start'], reminder: {} },
      { id: 'end-ok', type: 'end',   name: '成功', description: '流程结束', status: 'success', dependsOn: ['task-a'] },
    ],
  }

  /** 先通过 save 存入定义 */
  async function seedDefinition(def = validDef) {
    await app.inject({ method: 'POST', url: '/api/workflow/save', payload: { definition: def } })
  }

  it('H01-1 正常启动：返回 200 + instanceId + message', async () => {
    await seedDefinition()
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/start',
      payload: { workflowId: 'wf-start-001' },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.instanceId).toBe(mockInstanceId)
    expect(body.message).toContain('启动测试流程')
  })

  it('H01-2 缺少 workflowId：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/start',
      payload: {},
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBeTruthy()
  })

  it('H01-3 workflowId 不存在（未先 save）：返回 404 + 错误提示', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/start',
      payload: { workflowId: 'wf-not-saved' },
    })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toContain('wf-not-saved')
  })

  it('H01-4 调度启动失败（scheduler.start 抛错）：返回 400 + 错误信息', async () => {
    await seedDefinition()
    const { scheduler } = await import('../src/engine/scheduler.js')
    vi.mocked(scheduler.start).mockRejectedValueOnce(new Error('内部调度异常'))

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/start',
      payload: { workflowId: 'wf-start-001' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('内部调度异常')
  })

  it('H01-5 社区版不提供外部工作项启动路由', async () => {
    await seedDefinition()
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/start-with-plane-work-item',
      payload: { workflowId: 'wf-start-001' },
    })
    expect(res.statusCode).toBe(404)
  })

})

describe('UC-H01t POST /api/workflow/templates/:templateId/start', () => {
  it('H01t-1 缺少 workflowId：自动生成定义 ID 后启动', async () => {
    const templateId = 'tpl-auto-workflow-id'
    const template = {
      name: 'Template Launch',
      description: '模板直接启动测试',
      createdBy: 'manager',
      requirementFrom: 'requester',
      steps: [
        { id: 'start', type: 'start', name: '开始', description: '流程入口' },
        { id: 'end-ok', type: 'end', name: '成功', description: '流程结束', status: 'success', dependsOn: ['start'] },
      ],
    }
    await app.inject({
      method: 'POST',
      url: '/api/workflow/templates',
      payload: { templateId, template },
    })

    const res = await app.inject({
      method: 'POST',
      url: `/api/workflow/templates/${templateId}/start`,
      payload: { overrides: {} },
    })

    expect(res.statusCode).toBe(200)
    const { scheduler } = await import('../src/engine/scheduler.js')
    const definition = vi.mocked(scheduler.start).mock.calls[0][0]
    expect(definition.workflowId).toMatch(/^wf_template-launch_\d{6}_[A-Za-z0-9_-]{8}$/)
    expect(mockDb.getDefinition(definition.workflowId)).not.toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H02：GET /api/workflow/progress
// ─────────────────────────────────────────────────────────────

describe('UC-H02 GET /api/workflow/progress', () => {
  it('H02-1 缺少 instanceId 和 workflowId：返回 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/workflow/progress' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBeTruthy()
  })

  it('H02-2 instanceId 不存在：返回 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/progress?instanceId=no-such',
    })
    expect(res.statusCode).toBe(404)
  })

  it('H02-3 workflowId 无 running 实例：返回 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/progress?workflowId=wf-no-running',
    })
    expect(res.statusCode).toBe(404)
  })

  it('H02-4 instanceId 正常：返回 200 + 结构化数据', async () => {
    seedInstance('inst-h02-4', 'wf-h02-4')
    mockDb.forceSetStepState('inst-h02-4', 'review-qa', 'dispatched')

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/progress?instanceId=inst-h02-4',
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.instanceId).toBe('inst-h02-4')
    expect(body.workflowName).toBe('流程-wf-h02-4')
    expect(body.status).toBe('running')
    expect(Array.isArray(body.steps)).toBe(true)
    expect(body.steps.length).toBeGreaterThan(0)
    expect(body.steps[0].stepId).toBe('review-qa')
    expect(body.steps[0].status).toBe('dispatched')
  })

  it('H02-5 workflowId 正常：自动找最新 running 实例', async () => {
    seedInstance('inst-h02-5', 'wf-h02-5')

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/progress?workflowId=wf-h02-5',
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().instanceId).toBe('inst-h02-5')
  })

  it('H02-6 steps 中只包含 task/review 节点，不含 start/end/condition', async () => {
    seedInstance('inst-h02-6', 'wf-h02-6')

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/progress?instanceId=inst-h02-6',
    })

    const steps = res.json().steps as Array<{ stepId: string; type: string }>
    const types = steps.map(s => s.type)
    expect(types).not.toContain('start')
    expect(types).not.toContain('end')
    expect(types).not.toContain('condition')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H03：POST /api/workflow/report
// ─────────────────────────────────────────────────────────────

describe('UC-H03 POST /api/workflow/report', () => {
  it('H03-1 缺少 instanceId：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/report',
      payload: { submittedBy: 'manager', summary: '进展' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('instanceId')
  })

  it('H03-2 缺少 submittedBy：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/report',
      payload: { instanceId: 'xxx', summary: '进展' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('submittedBy')
  })

  it('H03-3 缺少 summary：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/report',
      payload: { instanceId: 'xxx', submittedBy: 'manager' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('summary')
  })

  it('H03-4 instanceId 不存在：返回 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/report',
      payload: { instanceId: 'no-such', submittedBy: 'manager', summary: '进展' },
    })
    expect(res.statusCode).toBe(404)
  })

  it('H03-5 正常提交：返回 200 + reportNo + message', async () => {
    seedInstance('inst-h03-5', 'wf-h03-5')

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/report',
      payload: {
        instanceId:  'inst-h03-5',
        submittedBy: 'manager',
        summary:     'QA进行中，上级意见：重点关注超时场景',
      },
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.reportNo).toBe(1)
    expect(body.message).toContain('1')

    const reportFile = path.join(tmpDir, 'inst-h03-5', 'report.md')
    expect(fs.existsSync(reportFile)).toBe(true)
    expect(fs.readFileSync(reportFile, 'utf-8')).toContain('QA进行中，上级意见：重点关注超时场景')
  })

  it('H03-6 含 stepFeedbacks：节点级 report.md 被创建', async () => {
    seedInstance('inst-h03-6', 'wf-h03-6')

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/report',
      payload: {
        instanceId:    'inst-h03-6',
        submittedBy:   'manager',
        summary:       '进展汇报',
        stepFeedbacks: [{ stepId: 'review-qa', content: '需覆盖边界case' }],
      },
    })

    expect(res.statusCode).toBe(200)
    const stepFile = path.join(tmpDir, 'inst-h03-6', 'review-qa', 'report.md')
    expect(fs.existsSync(stepFile)).toBe(true)
    expect(fs.readFileSync(stepFile, 'utf-8')).toContain('需覆盖边界case')
  })

  it('H03-7 连续提交：reportNo 递增', async () => {
    seedInstance('inst-h03-7', 'wf-h03-7')

    const payload = { instanceId: 'inst-h03-7', submittedBy: 'manager', summary: '进展' }

    const res1 = await app.inject({ method: 'POST', url: '/api/workflow/report', payload })
    const res2 = await app.inject({ method: 'POST', url: '/api/workflow/report', payload })

    expect(res1.json().reportNo).toBe(1)
    expect(res2.json().reportNo).toBe(2)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H04：POST /api/workflow/terminate
// ─────────────────────────────────────────────────────────────

describe('UC-H04 POST /api/workflow/terminate', () => {
  it('H04-1 缺少 instanceId：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/terminate',
      payload: {},
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('instanceId')
  })

  it('H04-2 instanceId 不存在：返回 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/terminate',
      payload: { instanceId: 'no-such' },
    })
    expect(res.statusCode).toBe(404)
  })

  it('H04-3 实例已 completed：返回 400（不是 running）', async () => {
    seedInstance('inst-h04-3', 'wf-h04-3')
    mockDb.updateInstanceStatus('inst-h04-3', 'completed')

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/terminate',
      payload: { instanceId: 'inst-h04-3' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('completed')
  })

  it('H04-4 正常终止：返回 200 + instanceId + message，实例变为 failed', async () => {
    seedInstance('inst-h04-4', 'wf-h04-4')
    expect(mockDb.getInstance('inst-h04-4')?.status).toBe('running')

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/terminate',
      payload: { instanceId: 'inst-h04-4' },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.instanceId).toBe('inst-h04-4')
    expect(body.message).toContain('inst-h04-4')
    expect(mockDb.getInstance('inst-h04-4')?.status).toBe('failed')
  })

  it('H04-5 含 reason：message 中包含终止原因', async () => {
    seedInstance('inst-h04-5', 'wf-h04-5')

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/terminate',
      payload: { instanceId: 'inst-h04-5', reason: '需求变更' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().message).toContain('需求变更')
  })

  it('H04-6 有 dispatched 节点：终止后向 owner 发通知', async () => {
    seedInstance('inst-h04-6', 'wf-h04-6')
    mockDb.forceSetStepState('inst-h04-6', 'review-qa', 'dispatched')
    vi.mocked(mockTeamchat.sendDirect).mockClear()

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/terminate',
      payload: { instanceId: 'inst-h04-6', reason: '业务调整' },
    })
    expect(res.statusCode).toBe(200)
    // review-qa 的 owner 是 qa，应收到私聊终止通知
    const calls = vi.mocked(mockTeamchat.sendDirect).mock.calls
    const notified = calls.some(([to, msg]) => to === 'qa' && msg.includes('已被终止') && msg.includes('业务调整'))
    expect(notified).toBe(true)
    expect(calls.some(([to, content]) => {
      const fields = findSabioMeta(content, 'wfe', 1)?.fields
      return to === 'qa' && fields?.type === 'workflow' && fields.event === 'failed' && fields.instanceId === 'inst-h04-6'
    })).toBe(true)
  })

  it('H04-7 paused 实例可以终止', async () => {
    seedInstance('inst-h04-paused', 'wf-h04-paused')
    mockDb.updateInstanceStatus('inst-h04-paused', 'paused')

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/terminate',
      payload: { instanceId: 'inst-h04-paused' },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getInstance('inst-h04-paused')?.status).toBe('failed')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H04r：POST /api/workflow/revert
// ─────────────────────────────────────────────────────────────

describe('UC-H04r POST /api/workflow/revert', () => {
  it('H04r-1 缺少 instanceId：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/revert',
      payload: { targetStepId: 'task-a' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('instanceId')
  })

  it('H04r-2 缺少 targetStepId：返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/revert',
      payload: { instanceId: 'inst-h04r-2' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('targetStepId')
  })

  it('H04r-3 正常 revert：调用 scheduler.revert 并返回统一参数', async () => {
    const { scheduler } = await import('../src/engine/scheduler.js')

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/revert',
      payload: {
        instanceId:   'inst-h04r-3',
        targetStepId: 'task-a',
        reason:       '需求调整',
        revertedBy:   'manager',
      },
    })

    expect(res.statusCode).toBe(200)
    expect(vi.mocked(scheduler.revert)).toHaveBeenCalledWith('inst-h04r-3', 'task-a', {
      reason:     '需求调整',
      revertedBy: 'manager',
    })
    expect(res.json()).toMatchObject({
      instanceId:   'inst-h04r-3',
      targetStepId: 'task-a',
      reason:       '需求调整',
      revertedBy:   'manager',
    })
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H05：GET /api/workflow/instances
// ─────────────────────────────────────────────────────────────

describe('UC-H05 GET /api/workflow/instances', () => {
  it('H05-1 库为空时：返回空列表', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.list).toEqual([])
    expect(body.total).toBe(0)
    expect(body.page).toBe(1)
  })

  it('H05-2 返回正确的分页结构', async () => {
    seedInstance('inst-h05-2a', 'wf-h05')
    seedInstance('inst-h05-2b', 'wf-h05')
    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances?pageSize=1&page=1' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.list).toHaveLength(1)
    expect(body.total).toBe(2)
    expect(body.pageSize).toBe(1)
  })

  it('H05-3 status 过滤：只返回匹配的实例', async () => {
    seedInstance('inst-h05-3a', 'wf-h05-3')
    seedInstance('inst-h05-3b', 'wf-h05-3')
    mockDb.updateInstanceStatus('inst-h05-3a', 'completed')

    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances?status=running' })
    expect(res.statusCode).toBe(200)
    const list = res.json().list as Array<{ instance_id: string }>
    expect(list.some(i => i.instance_id === 'inst-h05-3b')).toBe(true)
    expect(list.some(i => i.instance_id === 'inst-h05-3a')).toBe(false)
  })

  it('H05-3a status 支持 paused', async () => {
    seedInstance('inst-h05-paused', 'wf-h05-paused')
    mockDb.updateInstanceStatus('inst-h05-paused', 'paused')

    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances?status=paused' })

    expect(res.statusCode).toBe(200)
    expect((res.json().list as Array<{ instance_id: string }>).map(item => item.instance_id)).toContain('inst-h05-paused')
  })

  it('H05-4 workflowId 模糊过滤', async () => {
    seedInstance('inst-h05-4', 'wf-unique-xyz')
    seedInstance('inst-h05-4b', 'wf-other')

    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances?workflowId=unique-xyz' })
    const list = res.json().list as Array<{ instance_id: string }>
    expect(list.some(i => i.instance_id === 'inst-h05-4')).toBe(true)
    expect(list.some(i => i.instance_id === 'inst-h05-4b')).toBe(false)
  })

  it('H05-5 仅返回当前调用者创建的实例', async () => {
    seedInstance('inst-h05-own', 'wf-own', 'manager')
    seedInstance('inst-h05-other', 'wf-other-agent', 'other-agent')
    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances?createdBy=other-agent' })
    const ids = (res.json().list as Array<{ instance_id: string }>).map(item => item.instance_id)
    expect(ids).toContain('inst-h05-own')
    expect(ids).not.toContain('inst-h05-other')
  })
})

describe('UC-H05a POST /api/workflow/instances/:instanceId pause/resume', () => {
  it('创建者可以暂停并恢复实例', async () => {
    seedInstance('inst-h05a')

    const pauseResponse = await app.inject({ method: 'POST', url: '/api/workflow/instances/inst-h05a/pause' })
    const resumeResponse = await app.inject({ method: 'POST', url: '/api/workflow/instances/inst-h05a/resume' })

    expect(pauseResponse.statusCode).toBe(200)
    expect(pauseResponse.json()).toMatchObject({ status: 'paused', pausedStepIds: ['review-qa'] })
    expect(resumeResponse.statusCode).toBe(200)
    expect(resumeResponse.json()).toMatchObject({ status: 'running', resumedStepIds: ['review-qa'] })
  })

  it('非创建者不能暂停实例', async () => {
    seedInstance('inst-h05a-other', 'wf-h05a-other', 'other-agent')

    const response = await app.inject({ method: 'POST', url: '/api/workflow/instances/inst-h05a-other/pause' })

    expect(response.statusCode).toBe(403)
  })
})

describe('POST /api/workflow/instances/:instanceId/upgrade', () => {
  // 先准备 paused + 本轮恢复位置及独立新定义，确保测试不绕过正常应用前提。
  function seedUpgrade() {
    seedInstance('upgrade-instance', 'upgrade-old')
    mockDb.updateInstanceStatus('upgrade-instance', 'paused')
    mockDb.forceSetStepState('upgrade-instance', 'review-qa', 'paused')
    mockDb.saveWorkflowRuntime('upgrade-instance', { frontier: [{ stepId: 'review-qa', executeSeq: 0 }], edgeCutoffs: {}, upgrades: [] })
    const old = mockDb.getDefinition('upgrade-old')!
    const oldDefinition = JSON.parse(old.definition)
    initWorkflowProgress('upgrade-instance', oldDefinition.name, oldDefinition.steps.map((step: { id: string }) => step.id))
    mockDb.upsertDefinition({ ...old, workflow_id: 'upgrade-new', definition: JSON.stringify({ ...JSON.parse(old.definition), workflowId: 'upgrade-new' }) })
  }
  const payload = { expectedWorkflowId: 'upgrade-old', targetWorkflowId: 'upgrade-new', reason: '调整后续流程' }

  it('创建者可以应用和幂等重试，详情返回同步记录', async () => {
    // 顺序验证首次应用、同参数重试、详情查询；重试复用升级 ID，不重复写记录。
    seedUpgrade()
    const response = await app.inject({ method: 'POST', url: '/api/workflow/instances/upgrade-instance/upgrade', payload })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ workflowId: 'upgrade-new', status: 'paused', upgrade: { synced: true } })
    const retry = await app.inject({ method: 'POST', url: '/api/workflow/instances/upgrade-instance/upgrade', payload })
    expect(retry.json().upgrade.id).toBe(response.json().upgrade.id)
    const detail = await app.inject({ method: 'GET', url: '/api/workflow/instances/upgrade-instance' })
    expect(detail.json().runtime.upgrades).toHaveLength(1)
  })

  it('拒绝非创建者、未暂停实例和缺少必要参数', async () => {
    seedInstance('not-owned', 'other-definition', 'other-agent')
    expect((await app.inject({ method: 'POST', url: '/api/workflow/instances/not-owned/upgrade', payload })).statusCode).toBe(403)
    seedUpgrade()
    mockDb.updateInstanceStatus('upgrade-instance', 'running')
    const running = await app.inject({ method: 'POST', url: '/api/workflow/instances/upgrade-instance/upgrade', payload })
    expect(running.statusCode).toBe(400)
    expect(running.json().error).toContain('先暂停')
    mockDb.updateInstanceStatus('upgrade-instance', 'paused')
    expect((await app.inject({ method: 'POST', url: '/api/workflow/instances/upgrade-instance/upgrade', payload: {} })).statusCode).toBe(400)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H06：GET /api/workflow/instances/:instanceId
// ─────────────────────────────────────────────────────────────

describe('UC-H06 GET /api/workflow/instances/:instanceId', () => {
  it('H06-1 不存在的 instanceId：返回 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/instances/no-such-id',
    })
    expect(res.statusCode).toBe(404)
  })

  it('H06-2 正常查询：返回 instance + definition + stepStates', async () => {
    seedInstance('inst-h06-2', 'wf-h06-2')
    mockDb.forceSetStepState('inst-h06-2', 'review-qa', 'dispatched')

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/instances/inst-h06-2',
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.instance.instance_id).toBe('inst-h06-2')
    expect(body.definition).not.toBeNull()
    expect(body.definition.workflowId).toBe('wf-h06-2')
    expect(Array.isArray(body.stepStates)).toBe(true)
    const dispatched = body.stepStates.find((s: any) => s.step_id === 'review-qa')
    expect(dispatched?.status).toBe('dispatched')
  })

  it('H06-3 非创建者访问实例详情返回 403', async () => {
    seedInstance('inst-h06-other', 'wf-h06-other', 'other-agent')
    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances/inst-h06-other' })
    expect(res.statusCode).toBe(403)
  })
})

describe('UC-H06p GET /api/workflow/progress creator visibility', () => {
  it('H06p-1 非创建者访问实例进度返回 403', async () => {
    seedInstance('inst-progress-other', 'wf-progress-other', 'other-agent')
    const res = await app.inject({ method: 'GET', url: '/api/workflow/progress?instanceId=inst-progress-other' })
    expect(res.statusCode).toBe(403)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H07：GET /api/workflow/instances/:instanceId/steps/:stepId/history
// ─────────────────────────────────────────────────────────────

describe('UC-H07 GET /api/workflow/instances/:instanceId/steps/:stepId/history', () => {
  it('H07-1 不存在的 instanceId：返回 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/instances/no-such/steps/review-qa/history',
    })
    expect(res.statusCode).toBe(404)
  })

  it('H07-2 节点无执行记录：返回空历史', async () => {
    seedInstance('inst-h07-2', 'wf-h07-2')

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/instances/inst-h07-2/steps/review-qa/history',
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.instanceId).toBe('inst-h07-2')
    expect(body.stepId).toBe('review-qa')
    expect(body.history).toEqual([])
  })

  it('H07-3 正常查询：返回历史记录（含 output）', async () => {
    seedInstance('inst-h07-3', 'wf-h07-3')
    mockDb.forceSetStepState('inst-h07-3', 'review-qa', 'completed', {
      output: { asExpected: '是', detail: '审批通过' },
    })

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/instances/inst-h07-3/steps/review-qa/history',
    })
    expect(res.statusCode).toBe(200)
    const history = res.json().history
    expect(history).toHaveLength(1)
    expect(history[0].status).toBe('completed')
    expect(history[0].output.asExpected).toBe('是')
  })

  it('H07-4 非创建者访问节点历史返回 403', async () => {
    seedInstance('inst-h07-other', 'wf-h07-other', 'other-agent')
    const res = await app.inject({ method: 'GET', url: '/api/workflow/instances/inst-h07-other/steps/review-qa/history' })
    expect(res.statusCode).toBe(403)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H07r：review 表单查询与提交
// ─────────────────────────────────────────────────────────────

describe.each(['task', 'review'])('%s artifacts form API', type => {
  it('拒绝旧目录文件，接受本轮文件并在 GET 中回显轮次与交付物', async () => {
    const instanceId = `inst-form-artifacts-${type}`
    const stepId = `${type}-qa`
    if (type === 'task') seedTaskInstance(instanceId)
    else seedInstance(instanceId)
    mockDb.forceSetStepState(instanceId, stepId, 'dispatched')
    const token = (type === 'task' ? createTaskFormToken : createReviewFormToken)({ instanceId, stepId, owner: 'qa' })
    const url = `/api/workflow/${type}s/${instanceId}/${stepId}`
    const query = `?token=${encodeURIComponent(token)}`
    const directory = path.join(tmpDir, instanceId, stepId, 'executions', '1')
    fs.mkdirSync(directory, { recursive: true })
    const oldFile = path.join(tmpDir, instanceId, stepId, 'old.md')
    fs.writeFileSync(oldFile, '旧报告')
    const payload = type === 'task' ? { status: '成功', detail: '完成', reportUrl: 'https://example.test/report' } : { asExpected: '是', detail: '通过' }
    const rejected = await app.inject({ method: 'POST', url: `${url}/submit${query}`, payload: { ...payload, artifacts: [{ name: '报告', path: oldFile }] } })
    expect(rejected.statusCode).toBe(400)
    expect(mockDb.getStepState(instanceId, stepId)?.status).toBe('dispatched')
    const scheduler = (await import('../src/engine/scheduler.js')).scheduler
    expect(scheduler.resolveCallback).not.toHaveBeenCalled()

    const file = path.join(directory, 'report.md')
    fs.writeFileSync(file, '本轮报告')
    const accepted = await app.inject({ method: 'POST', url: `${url}/submit${query}`, payload: { ...payload, artifacts: [{ name: '报告', path: './report.md' }] } })
    expect(accepted.statusCode).toBe(200)
    expect(scheduler.resolveCallback).toHaveBeenCalledWith(instanceId, stepId)
    const info = (await app.inject({ method: 'GET', url: `${url}${query}` })).json()
    expect(info.executionRound).toBe(1)
    expect(info.artifactDirectory).toBe(directory)
    expect(info.output.artifacts).toEqual([{ name: '报告', path: file }])
  })
})

describe('UC-H07r review form APIs', () => {
  function token(instanceId: string, stepId = 'review-qa', owner = 'qa') {
    return createReviewFormToken({ instanceId, stepId, owner })
  }

  it('H07r-1 GET 返回 review 表单信息', async () => {
    seedInstance('inst-h07r-1', 'wf-h07r-1')
    mockDb.forceSetStepState('inst-h07r-1', 'review-qa', 'dispatched')

    const res = await app.inject({
      method: 'GET',
      url:    `/api/workflow/reviews/inst-h07r-1/review-qa?token=${encodeURIComponent(token('inst-h07r-1'))}`,
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.stepName).toBe('QA验收')
    expect(body.status).toBe('dispatched')
    expect(body.submitted).toBe(false)
  })

  it('H07r-2 POST 只提交 asExpected/detail 并完成 review', async () => {
    seedInstance('inst-h07r-2', 'wf-h07r-2')
    mockDb.forceSetStepState('inst-h07r-2', 'review-qa', 'dispatched')

    const res = await app.inject({
      method:  'POST',
      url:     `/api/workflow/reviews/inst-h07r-2/review-qa/submit?token=${encodeURIComponent(token('inst-h07r-2'))}`,
      payload: { asExpected: '是', detail: '可以上线' },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getStepState('inst-h07r-2', 'review-qa')?.status).toBe('completed')
    const output = mockDb.getStepOutput('inst-h07r-2', 'review-qa') as any
    expect(output).toEqual({ asExpected: '是', detail: '可以上线' })
  })

  it('H07r-3 缺 token 返回 403', async () => {
    seedInstance('inst-h07r-3', 'wf-h07r-3')
    mockDb.forceSetStepState('inst-h07r-3', 'review-qa', 'dispatched')

    const res = await app.inject({
      method: 'GET',
      url:    '/api/workflow/reviews/inst-h07r-3/review-qa',
    })

    expect(res.statusCode).toBe(403)
  })

  it('H07r-4 非法 asExpected 返回 400', async () => {
    seedInstance('inst-h07r-4', 'wf-h07r-4')
    mockDb.forceSetStepState('inst-h07r-4', 'review-qa', 'dispatched')

    const res = await app.inject({
      method:  'POST',
      url:     `/api/workflow/reviews/inst-h07r-4/review-qa/submit?token=${encodeURIComponent(token('inst-h07r-4'))}`,
      payload: { asExpected: 'maybe', detail: 'x' },
    })

    expect(res.statusCode).toBe(400)
    expect(mockDb.getStepState('inst-h07r-4', 'review-qa')?.status).toBe('dispatched')
  })

  it('H07r-5 owner 不是 person 返回 403', async () => {
    vi.mocked(mockTeamchat.getUserKind).mockResolvedValueOnce('agent')
    seedInstance('inst-h07r-5', 'wf-h07r-5')
    mockDb.forceSetStepState('inst-h07r-5', 'review-qa', 'dispatched')

    const res = await app.inject({
      method: 'GET',
      url:    `/api/workflow/reviews/inst-h07r-5/review-qa?token=${encodeURIComponent(token('inst-h07r-5'))}`,
    })

    expect(res.statusCode).toBe(403)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H07t：task 表单查询与提交
// ─────────────────────────────────────────────────────────────

describe('UC-H07t task form APIs', () => {
  function token(instanceId: string, stepId = 'task-qa', owner = 'qa') {
    return createTaskFormToken({ instanceId, stepId, owner })
  }

  it('H07t-1 GET 返回 task 表单信息与额外字段配置', async () => {
    seedTaskInstance('inst-h07t-1', 'wf-h07t-1')
    mockDb.forceSetStepState('inst-h07t-1', 'task-qa', 'dispatched')

    const res = await app.inject({
      method: 'GET',
      url:    `/api/workflow/tasks/inst-h07t-1/task-qa?token=${encodeURIComponent(token('inst-h07t-1'))}`,
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.stepName).toBe('QA执行')
    expect(body.status).toBe('dispatched')
    expect(body.extraReplyFields).toHaveLength(2)
    expect(body.extraReplyFields[0].required).toBe(true)
  })

  it('H07t-2 POST 进行中只更新 running，不唤醒 scheduler', async () => {
    seedTaskInstance('inst-h07t-2', 'wf-h07t-2')
    mockDb.forceSetStepState('inst-h07t-2', 'task-qa', 'dispatched')

    const res = await app.inject({
      method:  'POST',
      url:     `/api/workflow/tasks/inst-h07t-2/task-qa/submit?token=${encodeURIComponent(token('inst-h07t-2'))}`,
      payload: { status: '进行中', detail: '正在处理', reportUrl: './report.md' },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getStepState('inst-h07t-2', 'task-qa')?.status).toBe('running')
    expect(vi.mocked((await import('../src/engine/scheduler.js')).scheduler.resolveCallback)).not.toHaveBeenCalled()
    const output = mockDb.getStepOutput('inst-h07t-2', 'task-qa') as any
    expect(output.status).toBe('进行中')
    expect(output.reportUrl).toBe('./report.md')
  })

  it('H07t-3 POST 成功完成 task 并唤醒 scheduler', async () => {
    seedTaskInstance('inst-h07t-3', 'wf-h07t-3')
    mockDb.forceSetStepState('inst-h07t-3', 'task-qa', 'dispatched')

    const res = await app.inject({
      method:  'POST',
      url:     `/api/workflow/tasks/inst-h07t-3/task-qa/submit?token=${encodeURIComponent(token('inst-h07t-3'))}`,
      payload: { status: '成功', detail: '已完成', reportUrl: 'https://example.test/report' },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getStepState('inst-h07t-3', 'task-qa')?.status).toBe('completed')
    expect(vi.mocked((await import('../src/engine/scheduler.js')).scheduler.resolveCallback)).toHaveBeenCalledWith('inst-h07t-3', 'task-qa')
    const output = mockDb.getStepOutput('inst-h07t-3', 'task-qa') as any
    expect(output).toMatchObject({ status: '成功', detail: '已完成', reportUrl: 'https://example.test/report' })
  })

  it.each(['dispatched', 'running'] as const)('%s task 表单拒绝失败终态，保留进度且不调度，可改报进行中后成功', async status => {
    const instanceId = `inst-task-failure-${status}`
    seedTaskInstance(instanceId, `wf-task-failure-${status}`)
    mockDb.forceSetStepState(instanceId, 'task-qa', status)
    const previousState = mockDb.getStepState(instanceId, 'task-qa')
    const url = `/api/workflow/tasks/${instanceId}/task-qa/submit?token=${encodeURIComponent(token(instanceId))}`
    const resolveCallback = vi.mocked((await import('../src/engine/scheduler.js')).scheduler.resolveCallback)

    const rejected = await app.inject({
      method: 'POST', url,
      payload: { status: '失败', detail: '权限不足', reportUrl: 'https://example.test/report' },
    })
    expect(rejected.statusCode).toBe(400)
    expect(rejected.json().error).toContain('禁止提交 task 失败终态')
    expect(rejected.json().error).toContain('需求发起人 requester')
    expect(mockDb.getStepState(instanceId, 'task-qa')).toEqual(previousState)
    expect(resolveCallback).not.toHaveBeenCalled()

    const progress = await app.inject({
      method: 'POST', url,
      payload: { status: '进行中', detail: '等待权限，已求助' },
    })
    expect(progress.statusCode).toBe(200)
    expect(mockDb.getStepState(instanceId, 'task-qa')?.status).toBe('running')
    expect(resolveCallback).not.toHaveBeenCalled()

    const completed = await app.inject({
      method: 'POST', url,
      payload: { status: '成功', detail: '问题已解决，验收完成', reportUrl: 'https://example.test/report' },
    })
    expect(completed.statusCode).toBe(200)
    expect(mockDb.getStepState(instanceId, 'task-qa')?.status).toBe('completed')
    expect(resolveCallback).toHaveBeenCalledTimes(1)
    expect(resolveCallback).toHaveBeenCalledWith(instanceId, 'task-qa')
  })

  it('H07t-4 缺少 required extraReplyField 返回 400', async () => {
    seedTaskInstance('inst-h07t-4', 'wf-h07t-4')
    mockDb.forceSetStepState('inst-h07t-4', 'task-qa', 'dispatched')

    const res = await app.inject({
      method:  'POST',
      url:     `/api/workflow/tasks/inst-h07t-4/task-qa/submit?token=${encodeURIComponent(token('inst-h07t-4'))}`,
      payload: { status: '成功', detail: '已完成' },
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('reportUrl')
    expect(mockDb.getStepState('inst-h07t-4', 'task-qa')?.status).toBe('dispatched')
  })

  it('H07t-5 owner 不是 person 返回 403', async () => {
    vi.mocked(mockTeamchat.getUserKind).mockResolvedValueOnce('agent')
    seedTaskInstance('inst-h07t-5', 'wf-h07t-5')
    mockDb.forceSetStepState('inst-h07t-5', 'task-qa', 'dispatched')

    const res = await app.inject({
      method: 'GET',
      url:    `/api/workflow/tasks/inst-h07t-5/task-qa?token=${encodeURIComponent(token('inst-h07t-5'))}`,
    })

    expect(res.statusCode).toBe(403)
  })

  it('H07t-6 回跳轮次允许不带 revisionResponse 提交进行中', async () => {
    seedTaskInstance('inst-h07t-6', 'wf-h07t-6')
    mockDb.resetStepForLoop('inst-h07t-6', 'task-qa', { revisionNote: '补充异常场景测试' })
    mockDb.forceSetStepState('inst-h07t-6', 'task-qa', 'dispatched')

    const res = await app.inject({
      method:  'POST',
      url:     `/api/workflow/tasks/inst-h07t-6/task-qa/submit?token=${encodeURIComponent(token('inst-h07t-6'))}`,
      payload: { status: '进行中', detail: '正在补充测试', reportUrl: 'https://example.test/wip' },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getStepState('inst-h07t-6', 'task-qa')?.status).toBe('running')
  })

  it('H07t-7 回跳轮次成功提交必须包含 revisionResponse', async () => {
    seedTaskInstance('inst-h07t-7', 'wf-h07t-7')
    mockDb.resetStepForLoop('inst-h07t-7', 'task-qa', { revisionNote: '补充异常场景测试' })
    mockDb.forceSetStepState('inst-h07t-7', 'task-qa', 'dispatched')

    const info = await app.inject({
      method: 'GET',
      url:    `/api/workflow/tasks/inst-h07t-7/task-qa?token=${encodeURIComponent(token('inst-h07t-7'))}`,
    })
    expect(info.statusCode).toBe(200)
    expect(info.json().revisionRequired).toBe(true)
    expect(info.json().extraReplyFields).not.toContainEqual(expect.objectContaining({ name: 'revisionResponse' }))

    const rejected = await app.inject({
      method:  'POST',
      url:     `/api/workflow/tasks/inst-h07t-7/task-qa/submit?token=${encodeURIComponent(token('inst-h07t-7'))}`,
      payload: { status: '成功', detail: '已完成', reportUrl: 'https://example.test/report' },
    })

    expect(rejected.statusCode).toBe(400)
    expect(rejected.json().error).toContain('revisionResponse')
    expect(mockDb.getStepState('inst-h07t-7', 'task-qa')?.status).toBe('dispatched')

    const accepted = await app.inject({
      method:  'POST',
      url:     `/api/workflow/tasks/inst-h07t-7/task-qa/submit?token=${encodeURIComponent(token('inst-h07t-7'))}`,
      payload: {
        status: '成功',
        detail: '已完成',
        revisionResponse: '已补充异常场景测试，并执行相关测试通过',
        reportUrl: 'https://example.test/report',
      },
    })

    expect(accepted.statusCode).toBe(200)
    expect(mockDb.getStepOutput('inst-h07t-7', 'task-qa')).toMatchObject({
      revisionResponse: '已补充异常场景测试，并执行相关测试通过',
    })
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H08：GET /api/workflow/definitions/:workflowId
// ─────────────────────────────────────────────────────────────

describe('UC-H08 GET /api/workflow/definitions/:workflowId', () => {
  const defPayload = {
    workflowId: 'wf-def-001',
    name: '定义查询测试',
    description: '测试用',
    createdBy: 'manager',
    requirementFrom: 'requester',
    steps: [
      { id: 'start',  type: 'start', name: '开始',   description: '入口' },
      { id: 'task-a', type: 'task',  name: '任务A', description: '执行', owner: 'qa', dependsOn: ['start'], reminder: {} },
      { id: 'end-ok', type: 'end',   name: '成功',   description: '结束', status: 'success', dependsOn: ['task-a'] },
    ],
  }

  it('定义与实例详情只返回社区版工作流字段', async () => {
    seedInstance('legacy-instance', defPayload.workflowId)
    const row = mockDb.getDefinition(defPayload.workflowId)!
    mockDb.upsertDefinition({
      ...row,
      definition: JSON.stringify({ ...defPayload, plane: { apiToken: 'legacy-test-value' } }),
    })
    for (const path of ['definitions/wf-def-001', 'instances/legacy-instance']) {
      const result = await app.inject({ method: 'GET', url: '/api/workflow/' + path })
      expect(result.statusCode).toBe(200)
      expect(result.json().definition).toEqual(defPayload)
      expect(result.body).not.toContain('legacy-test-value')
    }
  })

  it('H08-1 workflowId 不存在：返回 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/definitions/wf-no-such',
    })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toContain('wf-no-such')
  })

  it('H08-2 正常查询：返回 200 + workflowId + definition', async () => {
    // 先 save
    await app.inject({ method: 'POST', url: '/api/workflow/save', payload: { definition: defPayload } })

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/definitions/wf-def-001',
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.workflowId).toBe('wf-def-001')
    expect(body.definition.name).toBe('定义查询测试')
    expect(body.definition.createdBy).toBe('manager')
    expect(Array.isArray(body.definition.steps)).toBe(true)
  })

  it('H08-3 返回的 definition 内容与 save 时一致', async () => {
    await app.inject({ method: 'POST', url: '/api/workflow/save', payload: { definition: defPayload } })

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflow/definitions/wf-def-001',
    })
    const steps = res.json().definition.steps as Array<{ id: string }>
    expect(steps.map(s => s.id)).toEqual(['start', 'task-a', 'end-ok'])
  })

  it('H08-4 非创建者访问定义返回 403', async () => {
    seedInstance('inst-def-other', 'wf-def-other', 'other-agent')
    const res = await app.inject({ method: 'GET', url: '/api/workflow/definitions/wf-def-other' })
    expect(res.statusCode).toBe(403)
  })
})

describe('UC-H08t template creator visibility', () => {
  it('H08t-1 模版列表返回当前调用者、system 和无创建人的模版', async () => {
    const now = Date.now()
    mockDb.upsertTemplate({ template_id: 'tpl-own', name: '自己的', description: '', template: '{}', created_by: 'manager', created_at: now, updated_at: now })
    mockDb.upsertTemplate({ template_id: 'tpl-other', name: '他人的', description: '', template: '{}', created_by: 'other-agent', created_at: now + 1, updated_at: now + 1 })
    mockDb.upsertTemplate({ template_id: 'tpl-system', name: '公共模版', description: '', template: '{}', created_by: 'system', created_at: now + 2, updated_at: now + 2 })
    mockDb.upsertTemplate({ template_id: 'tpl-ownerless', name: '无创建人模版', description: '', template: '{}', created_by: '', created_at: now + 3, updated_at: now + 3 })
    const res = await app.inject({ method: 'GET', url: '/api/workflow/templates?createdBy=other-agent' })
    expect((res.json().list as Array<{ template_id: string }>).map(item => item.template_id)).toEqual(['tpl-ownerless', 'tpl-system', 'tpl-own'])
  })

  it('H08t-2 非创建者访问模版详情返回 403', async () => {
    const now = Date.now()
    mockDb.upsertTemplate({ template_id: 'tpl-other', name: '他人的', description: '', template: '{}', created_by: 'other-agent', created_at: now, updated_at: now })
    const res = await app.inject({ method: 'GET', url: '/api/workflow/templates/tpl-other' })
    expect(res.statusCode).toBe(403)
  })

  it('H08t-3 非创建者不能覆盖他人的模版', async () => {
    const now = Date.now()
    mockDb.upsertTemplate({ template_id: 'tpl-other', name: '他人的', description: '', template: '{}', created_by: 'other-agent', created_at: now, updated_at: now })
    const res = await app.inject({ method: 'POST', url: '/api/workflow/templates', payload: { templateId: 'tpl-other', template: { name: '覆盖' } } })
    expect(res.statusCode).toBe(403)
  })

  it('H08t-3a 任意调用者可以修改 system 内置模版并保留公共归属', async () => {
    const now = Date.now()
    mockDb.upsertTemplate({ template_id: 'tpl-system-editable', name: '内置模版', description: '', template: '{}', created_by: 'system', created_at: now, updated_at: now })

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/templates',
      payload: { templateId: 'tpl-system-editable', template: { name: '已修改内置模版' } },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getTemplate('tpl-system-editable')).toMatchObject({ name: '已修改内置模版', created_by: 'system', created_at: now })
  })

  it('H08t-3b 任意调用者可以修改创建人为空的模版并保留空归属', async () => {
    const now = Date.now()
    mockDb.upsertTemplate({ template_id: 'tpl-ownerless-editable', name: '无创建人模版', description: '', template: '{}', created_by: '', created_at: now, updated_at: now })

    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/templates',
      payload: { templateId: 'tpl-ownerless-editable', template: { name: '已修改无创建人模版' } },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getTemplate('tpl-ownerless-editable')).toMatchObject({ name: '已修改无创建人模版', created_by: '', created_at: now })
  })

  it('模版保存不持久化旧集成凭据', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/workflow/templates',
      payload: { templateId: 'tpl-public', template: { name: '示例', plane: { apiToken: 'legacy-test-value' } } },
    })
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(mockDb.getTemplate('tpl-public')!.template)).toEqual({ name: '示例' })
  })

  it('H08t-4 模版归属使用鉴权身份，但不向模版 JSON 注入 createdBy', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/templates',
      payload: {
        templateId: 'tpl-forged-creator',
        template: { name: '身份归属' },
      },
    })

    expect(res.statusCode).toBe(200)
    const row = mockDb.getTemplate('tpl-forged-creator')
    expect(row?.created_by).toBe('manager')
    expect(JSON.parse(row!.template).createdBy).toBeUndefined()
  })

  it('H08t-5 system 模版可由任意 Agent 查看和使用', async () => {
    const templateId = 'tpl-system-public'
    mockDb.upsertTemplate({
      template_id: templateId,
      name: '公共模版',
      description: '',
      template: JSON.stringify({ name: '公共模版', description: '公共流程', steps: [] }),
      created_by: 'system',
      created_at: Date.now(),
      updated_at: Date.now(),
    })

    const detail = await app.inject({ method: 'GET', url: `/api/workflow/templates/${templateId}` })
    expect(detail.statusCode).toBe(200)

    const save = await app.inject({
      method: 'POST',
      url: `/api/workflow/templates/${templateId}/save`,
      payload: { overrides: { workflowId: 'wf-from-system-template', requirementFrom: 'requester' } },
    })
    expect(save.statusCode).toBe(200)
    expect(mockDb.getDefinition('wf-from-system-template')?.created_by).toBe('manager')
  })

  it('H08t-6 无创建人模版可由任意 Agent 查看和使用', async () => {
    const templateId = 'tpl-ownerless-public'
    mockDb.upsertTemplate({
      template_id: templateId,
      name: '无创建人公共模版',
      description: '',
      template: JSON.stringify({ name: '无创建人公共模版', description: '公共流程', steps: [] }),
      created_by: '',
      created_at: Date.now(),
      updated_at: Date.now(),
    })

    const detail = await app.inject({ method: 'GET', url: `/api/workflow/templates/${templateId}` })
    expect(detail.statusCode).toBe(200)

    const save = await app.inject({
      method: 'POST',
      url: `/api/workflow/templates/${templateId}/save`,
      payload: { overrides: { workflowId: 'wf-from-ownerless-template', requirementFrom: 'requester' } },
    })
    expect(save.statusCode).toBe(200)
    expect(mockDb.getDefinition('wf-from-ownerless-template')?.created_by).toBe('manager')
  })
})

describe('UC-H08a admin workflow visibility', () => {
  it('H08a-1 admin token 可查看全部创建者的实例、定义和模版', async () => {
    seedInstance('inst-admin-visible', 'wf-admin-visible', 'other-agent')
    mockDb.upsertTemplate({
      template_id: 'tpl-admin-visible',
      name: '他人模版',
      description: '',
      template: '{}',
      created_by: 'other-agent',
      created_at: Date.now(),
      updated_at: Date.now(),
    })
    const headers = { authorization: 'Bearer admin-token' }

    const instances = await app.inject({ method: 'GET', url: '/api/workflow/instances', headers })
    expect((instances.json().list as Array<{ instance_id: string }>).map(item => item.instance_id)).toContain('inst-admin-visible')
    expect((await app.inject({ method: 'GET', url: '/api/workflow/instances/inst-admin-visible', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/workflow/progress?instanceId=inst-admin-visible', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/workflow/instances/inst-admin-visible/steps/review-qa/history', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/workflow/definitions/wf-admin-visible', headers })).statusCode).toBe(200)

    const templates = await app.inject({ method: 'GET', url: '/api/workflow/templates', headers })
    expect((templates.json().list as Array<{ template_id: string }>).map(item => item.template_id)).toContain('tpl-admin-visible')
    expect((await app.inject({ method: 'GET', url: '/api/workflow/templates/tpl-admin-visible', headers })).statusCode).toBe(200)
    expect(teamchatApi.verifyAdminToken).toHaveBeenCalledWith('admin-token')
  })

  it('H08a-2 person token 按公司成员创建者范围查询工作流实例', async () => {
    seedInstance('inst-company-visible-a', 'wf-company-visible-a', 'agent-a')
    seedInstance('inst-company-visible-b', 'wf-company-visible-b', 'agent-b')
    seedInstance('inst-company-hidden', 'wf-company-hidden', 'agent-c')
    const headers = {
      authorization: 'Bearer person-token',
      'x-wfe-web-access': '1',
    }

    const instances = await app.inject({
      method: 'GET',
      url: '/api/workflow/instances?createdByIn=agent-a%2Cagent-b',
      headers,
    })
    expect(instances.statusCode).toBe(200)
    const instanceIds = (instances.json().list as Array<{ instance_id: string }>).map(item => item.instance_id)
    expect(instanceIds).toContain('inst-company-visible-a')
    expect(instanceIds).toContain('inst-company-visible-b')
    expect(instanceIds).not.toContain('inst-company-hidden')

    const exact = await app.inject({
      method: 'GET',
      url: '/api/workflow/instances?createdBy=agent-b&createdByIn=agent-a%2Cagent-b',
      headers,
    })
    expect((exact.json().list as Array<{ created_by: string }>).every(item => item.created_by === 'agent-b')).toBe(true)
    vi.mocked(teamchatApi.verifyAdminToken).mockRejectedValueOnce(new Error('person token is not admin token'))
    expect((await app.inject({ method: 'POST', url: '/api/workflow/instances/inst-company-visible-a/pause', headers })).statusCode).toBe(403)
  })

  it('H08a-3 admin token 可删除工作流模版', async () => {
    mockDb.upsertTemplate({
      template_id: 'tpl-admin-delete',
      name: '待删除模版',
      description: '',
      template: '{}',
      created_by: 'other-agent',
      created_at: Date.now(),
      updated_at: Date.now(),
    })

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workflow/templates/tpl-admin-delete',
      headers: { authorization: 'Bearer admin-token' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ templateId: 'tpl-admin-delete' })
    expect(mockDb.getTemplate('tpl-admin-delete')).toBeNull()
  })

  it('H08a-4 删除模版拒绝 Web 只读标记和无效管理员令牌', async () => {
    mockDb.upsertTemplate({
      template_id: 'tpl-delete-protected',
      name: '受保护模版',
      description: '',
      template: '{}',
      created_by: 'other-agent',
      created_at: Date.now(),
      updated_at: Date.now(),
    })

    const webAccess = await app.inject({
      method: 'DELETE',
      url: '/api/workflow/templates/tpl-delete-protected',
      headers: { 'x-wfe-web-access': '1' },
    })
    expect(webAccess.statusCode).toBe(401)

    vi.mocked(teamchatApi.verifyAdminToken).mockRejectedValueOnce(new Error('invalid token'))
    const invalidAdmin = await app.inject({
      method: 'DELETE',
      url: '/api/workflow/templates/tpl-delete-protected',
      headers: { authorization: 'Bearer invalid-token' },
    })
    expect(invalidAdmin.statusCode).toBe(403)
    expect(mockDb.getTemplate('tpl-delete-protected')).not.toBeNull()
  })

  it('H08a-5 删除不存在的工作流模版返回 404', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/workflow/templates/tpl-missing',
      headers: { authorization: 'Bearer admin-token' },
    })

    expect(res.statusCode).toBe(404)
  })
})

describe('UC-H08w WFE Web read-only access bypass', () => {
  it('H08w-1 Web 标记可查看全部创建者的只读工作流资源', async () => {
    seedInstance('inst-web-visible', 'wf-web-visible', 'other-agent')
    mockDb.upsertTemplate({
      template_id: 'tpl-web-visible',
      name: 'Web 可见模版',
      description: '',
      template: '{}',
      created_by: 'other-agent',
      created_at: Date.now(),
      updated_at: Date.now(),
    })
    const headers = { 'x-wfe-web-access': '1' }

    expect((await app.inject({ method: 'GET', url: '/api/workflow/progress?instanceId=inst-web-visible', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/workflow/instances/inst-web-visible', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/workflow/definitions/wf-web-visible', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/workflow/templates/tpl-web-visible', headers })).statusCode).toBe(200)
  })

  it('H08w-2 Web 标记不能绕过实例暂停认证', async () => {
    seedInstance('inst-web-pause-protected', 'wf-web-pause-protected', 'other-agent')
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/instances/inst-web-pause-protected/pause',
      headers: { 'x-wfe-web-access': '1' },
    })

    expect(res.statusCode).toBe(403)
  })

  it('H08w-3 Web 标记不能绕过写接口的 Agent 认证', async () => {
    vi.mocked(teamchatApi.verifyCallerToken).mockResolvedValueOnce(null)
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflow/templates',
      headers: { 'x-wfe-web-access': '1', 'x-api-token': 'invalid-token' },
      payload: { templateId: 'tpl-web-write', template: { name: '禁止写入' } },
    })

    expect(res.statusCode).toBe(401)
    expect(mockDb.getTemplate('tpl-web-write')).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// UC-H09r：定时提醒详情与终止
// ─────────────────────────────────────────────────────────────

describe('UC-H09r reminder detail and cancel APIs', () => {
  it('H09r-1 GET /reminders/:id 返回定时提醒详情', async () => {
    seedReminder({ id: 'rem-http-detail', report_to: 'person-a', title: '详情测试' })

    const res = await app.inject({
      method: 'GET',
      url:    '/api/workflow/reminders/rem-http-detail',
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      id:        'rem-http-detail',
      report_to: 'person-a',
      title:     '详情测试',
      status:    'active',
    })
  })

  it('H09r-2 admin 超管可以终止 active 定时提醒', async () => {
    seedReminder({ id: 'rem-http-admin', report_to: 'person-a' })

    const res = await app.inject({
      method:  'POST',
      url:     '/api/workflow/reminders/rem-http-admin/cancel',
      payload: { viewerKind: 'admin', viewerId: 'root' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ id: 'rem-http-admin', status: 'cancelled' })
    expect(mockDb.getScheduledReminder('rem-http-admin')?.status).toBe('cancelled')
  })

  it('H09r-3 report_to 恰好等于当前 person 时可以终止', async () => {
    seedReminder({ id: 'rem-http-owner', report_to: 'person-a' })

    const res = await app.inject({
      method:  'POST',
      url:     '/api/workflow/reminders/rem-http-owner/cancel',
      payload: { viewerKind: 'person', viewerId: 'person-a' },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getScheduledReminder('rem-http-owner')?.status).toBe('cancelled')
  })

  it('H09r-4 非 report_to 的 person 不能终止', async () => {
    seedReminder({ id: 'rem-http-forbidden', report_to: 'person-a' })

    const res = await app.inject({
      method:  'POST',
      url:     '/api/workflow/reminders/rem-http-forbidden/cancel',
      payload: { viewerKind: 'person', viewerId: 'person-b' },
    })

    expect(res.statusCode).toBe(403)
    expect(mockDb.getScheduledReminder('rem-http-forbidden')?.status).toBe('active')
  })

  it('H09r-5 admin 超管可以立即触发一次周期性提醒', async () => {
    seedReminder({
      id:            'rem-http-run-admin',
      report_to:     'person-a',
      schedule_type: 'recurring',
      trigger_at:    null,
      cron_expr:     '* * * * *',
      max_fires:     null,
    })

    const res = await app.inject({
      method:  'POST',
      url:     '/api/workflow/reminders/rem-http-run-admin/run-once',
      payload: { viewerKind: 'admin', viewerId: 'root' },
    })

    const reminder = mockDb.getScheduledReminder('rem-http-run-admin')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ id: 'rem-http-run-admin', status: 'active' })
    expect(reminder?.fired_count).toBe(1)
    expect(reminder?.last_fired_at).toBeTypeOf('number')
    expect(mockTeamchat.sendSystemNotification).toHaveBeenCalledOnce()
  })

  it('H09r-6 report_to 恰好等于当前 person 时可以立即触发一次', async () => {
    seedReminder({
      id:            'rem-http-run-owner',
      report_to:     'person-a',
      schedule_type: 'recurring',
      trigger_at:    null,
      cron_expr:     '* * * * *',
    })

    const res = await app.inject({
      method:  'POST',
      url:     '/api/workflow/reminders/rem-http-run-owner/run-once',
      payload: { viewerKind: 'person', viewerId: 'person-a' },
    })

    expect(res.statusCode).toBe(200)
    expect(mockDb.getScheduledReminder('rem-http-run-owner')?.fired_count).toBe(1)
  })

  it('H09r-7 非 report_to 的 person 不能立即触发', async () => {
    seedReminder({ id: 'rem-http-run-forbidden', report_to: 'person-a' })

    const res = await app.inject({
      method:  'POST',
      url:     '/api/workflow/reminders/rem-http-run-forbidden/run-once',
      payload: { viewerKind: 'person', viewerId: 'person-b' },
    })

    expect(res.statusCode).toBe(403)
    expect(mockDb.getScheduledReminder('rem-http-run-forbidden')?.fired_count).toBe(0)
  })
})
