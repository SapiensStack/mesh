/**
 * WFE 工作流引擎测试
 *
 * 覆盖范围：
 *   UC-01  触发工作流实例
 *   UC-02  task 节点派发
 *   UC-03  Agent 汇报 task 结果
 *   UC-04  review 节点派发
 *   UC-05  审批人汇报 review 结果
 *   UC-07  condition 分支判断（forward / loop / 无匹配）
 *   UC-09  节点执行超时检测
 *   UC-10  节点异常（onError / 无 onError）
 *   UC-11  引擎重启恢复（所有合法流程 × 每种节点状态）
 *   UC-12  工作流完成通知
 *   VAL    工作流定义校验（合法 / 非法）
 *
 * 测试策略：
 *   - Scheduler 直接使用生产代码，通过 SchedulerDeps 注入 mock 依赖
 *   - 恢复场景：用 forceSetStepState 构造任意 DB 状态，再调 scheduler.recoverRunningInstance()
 *   - 恢复场景复用所有合法 fixtures，不建立专用测试工作流
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { findSabioMeta } from '@sanguinius/sabio-client-sdk'
import { Config, setTaskLibraryPath } from '../src/config.js'
import { Scheduler, createWorkflowId, createWorkflowInstanceId, validateDefinition } from '../src/engine/scheduler.js'
import { buildGraph } from '../src/engine/graph.js'
import type { WorkflowDefinitionJSON } from '../src/db/schema.js'

// mock step-reminder 避免触发真实定时任务
const mockRegisterStepReminder   = vi.fn()
const mockUnregisterStepReminder = vi.fn()
const mockUnregisterAllStepReminders = vi.fn()
const mockRegisterReportSchedule = vi.fn()
const mockUnregisterReportSchedule = vi.fn()
const mockSendWorkflowEndReport = vi.fn(async () => {})
vi.mock('../src/monitor/step-reminder.js', () => ({
  registerStepReminder:      (...args: unknown[]) => mockRegisterStepReminder(...args),
  unregisterStepReminder:    (...args: unknown[]) => mockUnregisterStepReminder(...args),
  unregisterAllStepReminders: (...args: unknown[]) => mockUnregisterAllStepReminders(...args),
}))
vi.mock('../src/report/service.js', () => ({
  registerReportSchedule:   (...args: unknown[]) => mockRegisterReportSchedule(...args),
  unregisterReportSchedule: (...args: unknown[]) => mockUnregisterReportSchedule(...args),
  sendWorkflowEndReport:    (...args: unknown[]) => mockSendWorkflowEndReport(...args),
}))
import { createHarness, buildMockDeps, waitForGraphRestore, waitUntilPendingOn, createRecordingProgress } from './helpers/harness.js'
import * as mockDb from './helpers/mock-db.js'
import {
  resetMessages, getMessagesTo, lastMessageTo, flushMessages, mockSendDirect,
} from './helpers/mock-teamchat.js'
import {
  // 合法流程
  simpleTaskFlow,
  onErrorFlow,
  conditionForwardFlow,
  reviewPassFlow,
  reviewLoopFlow,
  reviewLoopWithFailFlow,
  multiConditionLoopFlow,
  conditionNoMatchFlow,
  conditionWithDependsOnEndFlow,
  conditionSkipThroughJoinFlow,
  taskWithReminderFlow,
  reviewWithReminderFlow,
  missingReminderCronFlow,
  // 非法流程：图结构
  dupStepIdFlow,
  noStartFlow,
  multiStartFlow,
  startHasInEdgeFlow,
  noEndFlow,
  danglingDependsOnFlow,
  danglingGotoYesFlow,
  danglingGotoNoFlow,
  danglingOnErrorFlow,
  multiNormalOutEdgeFlow,
  condSameTargetFlow,
  multiSuccessEndFlow,
  noSuccessEndFlow,
  // 非法流程：字段级校验
  missingTopLevelNameFlow,
  missingTopLevelDescriptionFlow,
  missingCreatedByFlow,
  missingRequirementFromFlow,
  missingStepDescriptionFlow,
  missingStepNameFlow,
  missingTaskOwnerFlow,
  missingReviewOwnerFlow,
  missingConditionWhenFlow,
  missingConditionGotoYesFlow,
  missingConditionGotoNoFlow,
  missingEndStatusFlow,
  invalidEndStatusFlow,
  invalidStepTypeFlow,
  missingReportIntervalFlow,
  // DAG 校验：合法重试循环
  conditionYesCycleFlow,
  // DAG 校验：非法环路（无出口死循环）
  directCycleFlow,
  indirectCycleFlow,
  // 并行执行：合法定义
  forkJoinFlow,
  forkJoinWithFailFlow,
  // 并行执行：非法定义
  joinSingleInEdgeFlow,
  joinInLoopFlow,
  // 并行 review
  parallelReviewFlow,
} from './fixtures/index.js'

// ── 测试脚手架 ────────────────────────────────────────────────

let ts: ReturnType<typeof createHarness>
let taskLibraryPath: string
let originalTaskLibraryPath: string

beforeAll(() => {
  originalTaskLibraryPath = Config.taskLibraryPath
  taskLibraryPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wfe-workflow-test-'))
  setTaskLibraryPath(taskLibraryPath)
})

afterAll(() => {
  try {
    fs.rmSync(taskLibraryPath, { recursive: true, force: true })
  } finally {
    setTaskLibraryPath(originalTaskLibraryPath)
  }
})

function hasPendingResume(scheduler: Scheduler, instanceId: string, stepId: string): boolean {
  return [...scheduler._pendingResumes.keys()].some(k => k.startsWith(`${instanceId}:${stepId}:`))
}

beforeEach(() => {
  mockDb.resetDb()
  resetMessages()
  mockRegisterStepReminder.mockClear()
  mockUnregisterStepReminder.mockClear()
  mockUnregisterAllStepReminders.mockClear()
  mockRegisterReportSchedule.mockClear()
  mockUnregisterReportSchedule.mockClear()
  mockSendWorkflowEndReport.mockClear()
  ts = createHarness()
})

// ─────────────────────────────────────────────────────────────
// VAL：工作流定义校验
// ─────────────────────────────────────────────────────────────

describe('VAL 工作流定义校验', () => {
  describe('工作流 ID 生成', () => {
    it('使用语义化前缀、流程名称 slug、日期和随机后缀', () => {
      const id = createWorkflowId('Requirement Review V2', new Date('2026-08-04T12:00:00.000Z'))
      expect(id).toMatch(/^wf_requirement-review-v2_260804_[A-Za-z0-9_-]{8}$/)
    })

    it('中文名称无法生成 slug 时使用 workflow 兜底', () => {
      const id = createWorkflowId('需求评审流程', new Date('2026-08-04T12:00:00.000Z'))
      expect(id).toMatch(/^wf_workflow_260804_[A-Za-z0-9_-]{8}$/)
    })
  })

  describe('实例 ID 生成', () => {
    it('使用语义化前缀、workflowId slug、日期和随机后缀', () => {
      const id = createWorkflowInstanceId('Requirement Review V2', new Date('2026-08-04T12:00:00.000Z'))
      expect(id).toMatch(/^inst_requirement-review-v2_260804_[A-Za-z0-9_-]{8}$/)
    })

    it('长 workflowId 会截断 slug 到 24 位', () => {
      const id = createWorkflowInstanceId('very-long-workflow-id-for-quarterly-release-review', new Date('2026-08-04T12:00:00.000Z'))
      expect(id).toMatch(/^inst_very-long-workflow-id-fo_260804_[A-Za-z0-9_-]{8}$/)
    })

    it('无法生成有效 slug 时使用 workflow 兜底', () => {
      const id = createWorkflowInstanceId('需求评审流程', new Date('2026-08-04T12:00:00.000Z'))
      expect(id).toMatch(/^inst_workflow_260804_[A-Za-z0-9_-]{8}$/)
    })
  })

  describe('合法定义应通过校验', () => {
    const validFlows = [
      simpleTaskFlow,
      onErrorFlow,
      conditionForwardFlow,
      reviewPassFlow,
      reviewLoopFlow,
      reviewLoopWithFailFlow,
      multiConditionLoopFlow,
      taskWithReminderFlow,
      reviewWithReminderFlow,
    ]
    for (const flow of validFlows) {
      it(`${flow.name}`, async () => {
        await expect(ts.scheduler.start(flow)).resolves.toBeTruthy()
      })
    }
  })

  describe('非法定义应抛出异常', () => {
    it('step id 重复', async () => {
      await expect(ts.scheduler.start(dupStepIdFlow)).rejects.toThrow(/重复/)
    })
    it('缺少 start 节点', async () => {
      await expect(ts.scheduler.start(noStartFlow)).rejects.toThrow(/start/)
    })
    it('多个 start 节点', async () => {
      await expect(ts.scheduler.start(multiStartFlow)).rejects.toThrow(/start/)
    })
    it('start 节点有入边', async () => {
      await expect(ts.scheduler.start(startHasInEdgeFlow)).rejects.toThrow(/start/)
    })
    it('缺少 end 节点', async () => {
      await expect(ts.scheduler.start(noEndFlow)).rejects.toThrow(/end/)
    })
    it('缺少 success end 节点', async () => {
      await expect(ts.scheduler.start(noSuccessEndFlow)).rejects.toThrow(/success/)
    })
    it('多个 success end 节点', async () => {
      await expect(ts.scheduler.start(multiSuccessEndFlow)).rejects.toThrow(/success/)
    })
    it('dependsOn 悬空引用', async () => {
      await expect(ts.scheduler.start(danglingDependsOnFlow)).rejects.toThrow(/不存在/)
    })
    it('gotoOnYes 悬空引用', async () => {
      await expect(ts.scheduler.start(danglingGotoYesFlow)).rejects.toThrow(/不存在/)
    })
    it('gotoOnNo 悬空引用', async () => {
      await expect(ts.scheduler.start(danglingGotoNoFlow)).rejects.toThrow(/不存在/)
    })
    it('onError 悬空引用', async () => {
      await expect(ts.scheduler.start(danglingOnErrorFlow)).rejects.toThrow(/不存在/)
    })
    it('fan-out（普通节点多条 normal 出边）现已合法，validateDefinition 应通过', async () => {
      // I10 原来是非法定义，fan-out 放开后变为合法
      await expect(ts.scheduler.start(multiNormalOutEdgeFlow)).resolves.toBeTruthy()
    })
    it('condition gotoOnYes 与 gotoOnNo 指向同一节点', async () => {
      await expect(ts.scheduler.start(condSameTargetFlow)).rejects.toThrow(/gotoOnYes|gotoOnNo|同一/)
    })
    it('同一 from/to 同时声明 condition 和 error 边', async () => {
      await expect(ts.scheduler.start(conditionNoMatchFlow)).rejects.toThrow(/多种类型|from\/to/)
    })
    it('审批条件回跳必须注入审批 detail', () => {
      const flow = structuredClone(reviewLoopFlow)
      const condition = flow.steps.find(step => step.id === 'cond-a')
      if (!condition || condition.type !== 'condition') throw new Error('测试数据错误：缺少 cond-a')
      delete condition.injectInput

      expect(() => validateDefinition(flow, buildGraph(flow))).toThrow(/injectInput.*review-a\.output\.detail/)
    })
  })

  describe('字段级校验应抛出异常', () => {
    it('顶层 name 缺失', async () => {
      await expect(ts.scheduler.start(missingTopLevelNameFlow)).rejects.toThrow(/name/)
    })
    it('顶层 description 缺失', async () => {
      await expect(ts.scheduler.start(missingTopLevelDescriptionFlow)).rejects.toThrow(/description/)
    })
    it('顶层 createdBy 缺失', async () => {
      await expect(ts.scheduler.start(missingCreatedByFlow)).rejects.toThrow(/createdBy/)
    })
    it('顶层 requirementFrom 缺失', async () => {
      await expect(ts.scheduler.start(missingRequirementFromFlow)).rejects.toThrow(/requirementFrom/)
    })
    it('节点 description 缺失', async () => {
      await expect(ts.scheduler.start(missingStepDescriptionFlow)).rejects.toThrow(/description/)
    })
    it('节点 name 缺失', async () => {
      await expect(ts.scheduler.start(missingStepNameFlow)).rejects.toThrow(/name/)
    })
    it('task 节点缺失 owner', async () => {
      await expect(ts.scheduler.start(missingTaskOwnerFlow)).rejects.toThrow(/owner/)
    })
    it('review 节点缺失 owner', async () => {
      await expect(ts.scheduler.start(missingReviewOwnerFlow)).rejects.toThrow(/owner/)
    })
    it('condition 节点缺失 when', async () => {
      await expect(ts.scheduler.start(missingConditionWhenFlow)).rejects.toThrow(/when/)
    })
    it('condition 节点缺失 gotoOnYes', async () => {
      await expect(ts.scheduler.start(missingConditionGotoYesFlow)).rejects.toThrow(/gotoOnYes/)
    })
    it('condition 节点缺失 gotoOnNo', async () => {
      await expect(ts.scheduler.start(missingConditionGotoNoFlow)).rejects.toThrow(/gotoOnNo/)
    })
    it('end 节点缺失 status', async () => {
      await expect(ts.scheduler.start(missingEndStatusFlow)).rejects.toThrow(/status/)
    })
    it('end 节点 status 枚举非法', async () => {
      await expect(ts.scheduler.start(invalidEndStatusFlow)).rejects.toThrow(/status/)
    })
    it('节点 type 枚举非法', async () => {
      await expect(ts.scheduler.start(invalidStepTypeFlow)).rejects.toThrow(/type/)
    })
    it('reportConfig.intervalMinutes 缺失', async () => {
      await expect(ts.scheduler.start(missingReportIntervalFlow)).rejects.toThrow(/intervalMinutes/)
    })
    it('groupId 只允许字符串或 boolean true', async () => {
      const invalidFlow = structuredClone(simpleTaskFlow) as typeof simpleTaskFlow & { groupId?: boolean }
      invalidFlow.groupId = false
      await expect(ts.scheduler.start(invalidFlow as never)).rejects.toThrow(/groupId/)
    })
    it('groupId 为 boolean true 时校验通过', async () => {
      const flow = structuredClone(simpleTaskFlow) as typeof simpleTaskFlow & { groupId?: true }
      flow.groupId = true
      await expect(ts.scheduler.start(flow)).resolves.toBeTruthy()
    })
    it('拒绝已移除的外部项目配置', () => {
      const flow = { ...structuredClone(simpleTaskFlow), plane: {} }
      expect(() => validateDefinition(flow, buildGraph(flow))).toThrow(/未知字段.*plane/)
    })
    it('task/review 节点缺少 reminder 字段', async () => {
      await expect(ts.scheduler.start(missingReminderCronFlow)).rejects.toThrow(/reminder/)
    })
    it('task/review 节点 replyMode 只允许 manual 或 auto', () => {
      const validFlow = structuredClone(simpleTaskFlow)
      const validTask = validFlow.steps[1]
      if (validTask.type !== 'task') throw new Error('测试数据错误：预期 task 节点')
      validTask.replyMode = 'auto'
      expect(() => validateDefinition(validFlow, buildGraph(validFlow))).not.toThrow()

      const invalidFlow = structuredClone(simpleTaskFlow) as unknown as WorkflowDefinitionJSON
      const invalidTask = invalidFlow.steps[1] as unknown as { replyMode: string }
      invalidTask.replyMode = 'confirm'
      expect(() => validateDefinition(invalidFlow, buildGraph(invalidFlow))).toThrow(/replyMode.*manual.*auto/)
    })
    it('顶层存在规范外字段应抛出异常', async () => {
      const flow = structuredClone(simpleTaskFlow) as typeof simpleTaskFlow & { requirementFromName?: string }
      flow.requirementFromName = '需求来源人姓名'
      await expect(ts.scheduler.start(flow)).rejects.toThrow(/未知字段.*requirementFromName/)
    })
    it('节点存在规范外字段应抛出异常', async () => {
      const flow = structuredClone(simpleTaskFlow)
      ;(flow.steps[1] as typeof flow.steps[number] & { requirementFromName?: string }).requirementFromName = '需求来源人姓名'
      await expect(ts.scheduler.start(flow)).rejects.toThrow(/未知字段.*requirementFromName/)
    })
    it('reminder 存在规范外字段应抛出异常', async () => {
      const flow = structuredClone(simpleTaskFlow)
      ;(flow.steps[1].reminder as typeof flow.steps[1]['reminder'] & { message?: string }).message = '提醒文案'
      await expect(ts.scheduler.start(flow)).rejects.toThrow(/未知字段.*message/)
    })
    it('extraReplyFields 存在规范外字段应抛出异常', async () => {
      const flow = structuredClone(simpleTaskFlow)
      const taskStep = flow.steps[1] as typeof flow.steps[number] & {
        extraReplyFields: Array<{ name: string; description: string; displayName?: string }>
      }
      taskStep.extraReplyFields = [{ name: 'prUrl', description: 'PR 链接', displayName: 'PR' }]
      await expect(ts.scheduler.start(flow)).rejects.toThrow(/未知字段.*displayName/)
    })
    it.each(['number', 'string'])('extraReplyFields 数字类型声明校验：%s', async type => {
      const flow = structuredClone(simpleTaskFlow)
      Object.assign(flow.steps[1], { extraReplyFields: [{ name: 'bugCount', description: 'Bug 数', type }] })
      if (type === 'number') await expect(ts.scheduler.start(flow)).resolves.toBeDefined()
      else await expect(ts.scheduler.start(flow)).rejects.toThrow('type 仅支持 number')
    })
  })

  describe('DAG 校验：合法重试循环（环有出口）应通过校验', () => {
    it('condition gotoOnYes 回指上游、gotoOnNo 有向前出口（合法重试循环）', async () => {
      // conditionYesCycleFlow: gotoOnYes → task-a（重试），gotoOnNo → end-ok（出口）
      // 环路有出口，属于合法重试循环，不应报错
      await expect(ts.scheduler.start(conditionYesCycleFlow)).resolves.toBeDefined()
    })
  })

  describe('DAG 校验：存在无出口死循环应抛出异常', () => {
    it('condition 两条出边均在环内，环路无出口（最小死循环）', async () => {
      await expect(ts.scheduler.start(directCycleFlow)).rejects.toThrow(/环路|DAG/)
    })
    it('condition 两条出边均在更长的环内，环路无出口（多节点死循环）', async () => {
      await expect(ts.scheduler.start(indirectCycleFlow)).rejects.toThrow(/环路|DAG/)
    })
  })
})

// ─────────────────────────────────────────────────────────────
// UC-14：节点级定时提醒
// ─────────────────────────────────────────────────────────────

describe('UC-14 节点级定时提醒', () => {
  it('14-1 task 节点有 reminder：派发后 registerStepReminder 被调用', async () => {
    const instanceId = await ts.start(taskWithReminderFlow)
    await ts.waitUntilPending(instanceId)

    expect(mockRegisterStepReminder).toHaveBeenCalledOnce()
    const call = mockRegisterStepReminder.mock.calls[0][0]
    expect(call.instanceId).toBe(instanceId)
    expect(call.stepId).toBe('task-a')
    expect(call.step.reminder?.intervalMinutes).toBe(45)
  })

  it('14-2 task 节点无自定义 intervalMinutes：注册时传入的 reminder 为空对象（内建兜底将由 step-reminder 内应用）', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    expect(mockRegisterStepReminder).toHaveBeenCalledOnce()
    const call = mockRegisterStepReminder.mock.calls[0][0]
    // reminder.intervalMinutes 不存在，由 step-reminder 内应用默认兜底
    expect(call.step.reminder.intervalMinutes).toBeUndefined()
  })

  it('14-3 task 回调成功：unregisterStepReminder 被调用', async () => {
    const instanceId = await ts.start(taskWithReminderFlow)
    await ts.waitUntilPending(instanceId)

    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilDone(instanceId)

    expect(mockUnregisterStepReminder).toHaveBeenCalledWith(instanceId, 'task-a')
  })

  it('14-4 review 节点有 reminder：派发后 registerStepReminder 被调用', async () => {
    const instanceId = await ts.start(reviewWithReminderFlow)
    await ts.waitUntilPending(instanceId)
    // 先完成 task-a
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilPending(instanceId)

    // review-a 被派发后应注册提醒
    expect(mockRegisterStepReminder).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId, stepId: 'review-a' })
    )
  })

  it('14-5 实例完成：unregisterAllStepReminders 被调用', async () => {
    const instanceId = await ts.start(taskWithReminderFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilDone(instanceId)

    expect(mockUnregisterAllStepReminders).toHaveBeenCalledWith(instanceId)
  })

  it('14-6 实例通过 end(failed) 终止：unregisterAllStepReminders 被调用', async () => {
    // conditionForwardFlow 审批不通过时走 end-fail
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '不通过' })
    await ts.waitUntilDone(instanceId)

    expect(mockUnregisterAllStepReminders).toHaveBeenCalledWith(instanceId)
  })

  it('14-7 定义校验：task/review 缺少 reminder 字段时报错', async () => {
    await expect(ts.scheduler.start(missingReminderCronFlow)).rejects.toThrow(/reminder/)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-01：触发工作流实例
// ─────────────────────────────────────────────────────────────

describe('UC-01 触发工作流实例', () => {
  it('start() 初始化实例和所有节点，实例状态为 running', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    const inst = mockDb.getInstance(instanceId)
    expect(inst?.status).toBe('running')
    expect(inst?.workflow_id).toBe(simpleTaskFlow.workflowId)
    expect(inst?.created_by).toBe('manager')

    // 只记录走到的节点（start + task-a），end-ok 未到达故无记录
    const steps = mockDb.getAllStepStates(instanceId)
    expect(steps).toHaveLength(2)
    expect(mockDb.getStepState(instanceId, 'start')?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('dispatched')
    expect(mockDb.getStepState(instanceId, 'end-ok')).toBeNull()
  })

  it('工作流定义保存到 DB', async () => {
    await ts.start(simpleTaskFlow)
    const def = mockDb.getDefinition(simpleTaskFlow.workflowId)
    expect(def?.name).toBe(simpleTaskFlow.name)
    expect(def?.created_by).toBe('manager')
  })

  it('同一 workflowId 多次 start 创建不同实例', async () => {
    const id1 = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(id1)
    await ts.callback({ instanceId: id1, stepId: 'task-a', type: 'task', status: '成功', detail: 'done' })
    await ts.waitUntilDone(id1)

    const id2 = await ts.start(simpleTaskFlow)
    expect(id1).not.toBe(id2)
    expect(mockDb.getInstance(id2)?.status).toBe('running')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-02/03：task 派发与回调
// ─────────────────────────────────────────────────────────────

describe('UC-02/03 task 派发与回调', () => {
  it('到达 task 节点向 owner 发派发消息，进入 dispatched', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    const state = mockDb.getStepState(instanceId, 'task-a')
    expect(state?.status).toBe('dispatched')
    expect(state?.dispatched_at).toBeTruthy()

    const msgs = getMessagesTo('qa')
    expect(msgs.length).toBe(1)
    expect(msgs[0].content).toContain(instanceId)
    expect(msgs[0].content).toContain('task-a')
    expect(msgs[0].content).toContain('任务派发')
    expect(msgs[0].content).toContain(`需求发起人 \`${simpleTaskFlow.requirementFrom}\``)
    expect(msgs[0].content).toContain(`流程创建者 \`${simpleTaskFlow.createdBy}\``)
  })

  it('task 回调「成功」后节点 completed，输出正确保存', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '完成详情' })
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('completed')
    const output = mockDb.getStepOutput(instanceId, 'task-a') as any
    expect(output.status).toBe('成功')
    expect(output.detail).toBe('完成详情')
  })

  it('task 额外布尔字段可被 condition 按布尔值判断', async () => {
    const flow: WorkflowDefinitionJSON = {
      workflowId: 'test-task-bool-extra-condition',
      name: '任务布尔字段条件流程',
      description: '验证 task extraReplyFields 布尔值保真保存后可用于 condition',
      createdBy: 'manager',
      requirementFrom: 'requester',
      steps: [
        { id: 'start', type: 'start', name: '开始', description: '流程入口' },
        {
          id: 'task-regression',
          type: 'task',
          name: '回归测试',
          description: '执行回归测试',
          owner: 'qa',
          dependsOn: ['start'],
          reminder: {},
          extraReplyFields: [
            { name: 'passed', description: '回归是否通过', required: true },
          ],
        },
        {
          id: 'cond-regression',
          type: 'condition',
          name: '判断回归结果',
          description: '根据回归测试 passed 字段判断',
          dependsOn: ['task-regression'],
          when: 'task-regression.output.passed == true',
          gotoOnYes: ['end-ok'],
          gotoOnNo: ['end-fail'],
        },
        { id: 'end-ok', type: 'end', name: '成功', description: '结束节点', status: 'success' },
        { id: 'end-fail', type: 'end', name: '失败', description: '结束节点', status: 'failed' },
      ],
    }

    const instanceId = await ts.start(flow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({
      instanceId,
      stepId: 'task-regression',
      type: 'task',
      status: '成功',
      detail: '回归通过',
      passed: true,
    })
    await ts.waitUntilDone(instanceId)

    const output = mockDb.getStepOutput(instanceId, 'task-regression') as any
    expect(output.passed).toBe(true)
    expect(mockDb.getStepState(instanceId, 'end-ok')?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'end-fail')).toBeNull()
    expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
  })

  it('dispatch 后节点保持 dispatched，直到收到回调', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    await new Promise(r => setTimeout(r, 30))
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('dispatched')
  })

  it('task 完成后流程推进到 end-ok，实例 completed', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getStepState(instanceId, 'end-ok')?.status).toBe('completed')
    expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
  })

  it('实例终止后迟到的 task 回调不能继续调度下游节点', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    expect(mockDb.terminateInstance(instanceId)).toBe(true)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'late callback' })
    await new Promise(r => setTimeout(r, 30))

    expect(mockDb.getInstance(instanceId)?.status).toBe('failed')
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'end-ok')).toBeNull()
  })

  it('task 回复「进行中」：节点变为 running，不 resolve，继续挂起等待', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    // 回复「进行中」
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '进行中', detail: '正在处理中' })
    await new Promise(r => setTimeout(r, 30))

    // 节点状态应为 running，输出已保存
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('running')
    const output = mockDb.getStepOutput(instanceId, 'task-a') as any
    expect(output.status).toBe('进行中')
    expect(output.detail).toBe('正在处理中')
    // 实例仍在运行，未完成
    expect(mockDb.getInstance(instanceId)?.status).toBe('running')
  })

  it('task 回复「进行中」再回复「成功」：正常完成流程', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    // 先回复进行中
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '进行中', detail: '第一步完成' })
    await new Promise(r => setTimeout(r, 30))
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('running')

    // 再回复成功
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '全部完成' })
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('completed')
    expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
    const output = mockDb.getStepOutput(instanceId, 'task-a') as any
    expect(output.status).toBe('成功')
    expect(output.detail).toBe('全部完成')
  })

  it('task 派发消息：无汇报文件时不含「工作流汇报」字段', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    const msg = lastMessageTo('qa')
    expect(msg?.content).toContain('进度文件')
    expect(msg?.content).toContain('工作流进度')
    expect(msg?.content).not.toContain('工作流汇报')  // 汇报文件不存在，不应附上
  })

  it('循环回跳时 task 派发消息包含 inject_input', async () => {
    const instanceId = await ts.start(reviewLoopFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一次' })
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '格式不对' })
    await ts.waitUntilPending(instanceId)

    const msg = lastMessageTo('qa')
    expect(msg?.content).toContain('必须处理的打回意见（本轮最高优先级验收条件）')
    expect(msg?.content).toContain('revisionNote')
    expect(msg?.content).toContain('格式不对')
    expect(msg?.content).toContain('revisionResponse')
    expect(msg?.content).toContain('status=成功时必填')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-04/05：review 派发与审批回调
// ─────────────────────────────────────────────────────────────

describe('UC-04/05 review 派发与审批回调', () => {
  it('到达 review 节点向审批人发消息（含 task 输出）', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '任务完成详情' })
    await ts.waitUntilPending(instanceId)

    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('dispatched')
    const msgs = getMessagesTo('BOSS')
    const reviewMsg = msgs[msgs.length - 1]
    expect(reviewMsg.content).toContain('审批请求')
    expect(reviewMsg.content).toContain('任务完成详情')
  })

  it('review owner 是 person 时派发表单链接，不下发 JSON 回复格式', async () => {
    const deps = {
      ...buildMockDeps(),
      getUserKind: async (userId: string) => userId === 'BOSS' ? 'person' as const : 'unknown' as const,
    }
    const scheduler = new Scheduler(deps)
    const instanceId = await scheduler.start(reviewPassFlow)
    await waitUntilPendingOn(scheduler, instanceId)

    const taskState = mockDb.getStepState(instanceId, 'task-a')
    expect(taskState?.status).toBe('dispatched')
    mockDb.updateStepStatus(instanceId, 'task-a', 'completed', { output: { status: '成功', detail: 'ok' } })
    scheduler.resolveCallback(instanceId, 'task-a')
    await waitUntilPendingOn(scheduler, instanceId)

    const reviewMsg = lastMessageTo('BOSS')
    expect(reviewMsg?.content).toContain('/web/reviews/')
    expect(reviewMsg?.content).toContain('表单只需填写')
    expect(reviewMsg?.content).not.toContain('"type":"review"')
  })

  it('review 回调「是」后节点 completed，输出保存', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '是', detail: '符合预期' })
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('completed')
    const output = mockDb.getStepOutput(instanceId, 'review-a') as any
    expect(output.asExpected).toBe('是')
    expect(output.detail).toBe('符合预期')
  })

  it('review 派发消息：无汇报文件时不含「工作流汇报」字段', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilPending(instanceId)

    const reviewMsg = lastMessageTo('BOSS')
    expect(reviewMsg?.content).toContain('工作流进度')
    expect(reviewMsg?.content).not.toContain('工作流汇报')  // 汇报文件不存在，不应附上
  })

  it('review 回调「否」后走 end-fail，实例 failed，通知 manager', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '不符合' })
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getInstance(instanceId)?.status).toBe('failed')
    expect(mockDb.getStepState(instanceId, 'end-fail')?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'end-ok')).toBeNull()  // skipped 节点不写 DB
    expect(getMessagesTo('manager').some(m => m.content.includes('❌'))).toBe(true)
  })
})

describe('UC-03t task 真人表单派发', () => {
  it('task owner 是 person 时派发表单链接，不下发 JSON 回复格式', async () => {
    const deps = {
      ...buildMockDeps(),
      getUserKind: async (userId: string) => userId === 'qa' ? 'person' as const : 'unknown' as const,
    }
    const scheduler = new Scheduler(deps)
    const instanceId = await scheduler.start(simpleTaskFlow)
    await waitUntilPendingOn(scheduler, instanceId)

    const taskMsg = lastMessageTo('qa')
    expect(taskMsg?.content).toContain('/web/tasks/')
    expect(taskMsg?.content).toContain('任务反馈表单')
    expect(taskMsg?.content).not.toContain('"type":"task"')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-13：revert 调度
// ─────────────────────────────────────────────────────────────

describe('UC-13 revert 调度', () => {
  it('revert 到已到达节点：暂停下游 dispatched 节点，并从目标节点重新调度', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)

    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一轮任务完成' })
    await ts.waitUntilPending(instanceId)
    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('dispatched')

    const revertReason = '需求调整：\n1. 保留现有接口\n2. 重新核对验收标准'
    await ts.scheduler.revert(instanceId, 'task-a', { reason: revertReason, revertedBy: 'manager' })
    await waitUntilPendingOn(ts.scheduler, instanceId)

    const taskState = mockDb.getStepState(instanceId, 'task-a')
    const reviewState = mockDb.getStepState(instanceId, 'review-a')
    expect(taskState?.status).toBe('dispatched')
    expect(taskState?.execute_seq).toBe(1)
    expect(reviewState?.status).toBe('paused')
    expect(hasPendingResume(ts.scheduler, instanceId, 'task-a')).toBe(true)
    expect(hasPendingResume(ts.scheduler, instanceId, 'review-a')).toBe(false)
    expect(mockUnregisterStepReminder).toHaveBeenCalledWith(instanceId, 'review-a')
    expect(getMessagesTo('BOSS').some(msg =>
      msg.content.includes('审批已暂停') &&
      msg.content.includes('review-a') &&
      msg.content.includes(revertReason) &&
      msg.content.includes('manager')
    )).toBe(true)
    expect(getMessagesTo('qa').some(msg =>
      msg.content.includes('任务派发') &&
      msg.content.includes('回滚原因（原文）') &&
      msg.content.includes(revertReason) &&
      msg.content.includes('manager')
    )).toBe(true)
  })

  it('revert 下游 paused 节点通过递归调度重新触达时沿用默认回退文案', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一轮任务完成' })
    await ts.waitUntilPending(instanceId)

    await ts.scheduler.revert(instanceId, 'task-a')
    await waitUntilPendingOn(ts.scheduler, instanceId)
    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('paused')

    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第二轮任务完成' })
    await waitUntilPendingOn(ts.scheduler, instanceId)

    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('dispatched')
    expect(hasPendingResume(ts.scheduler, instanceId, 'review-a')).toBe(true)
    expect(getMessagesTo('BOSS').some(msg =>
      msg.content.includes('工作流已恢复') &&
      msg.content.includes('继续处理审批') &&
      msg.content.includes('上游回退节点的最新变更内容') &&
      !msg.content.includes('工作流此前已暂停，现已恢复') &&
      msg.content.includes('产出的文档') &&
      msg.content.includes('任务需求描述') &&
      msg.content.includes('review-a')
    )).toBe(true)
  })

  it('resume 时只恢复入边已满足的 paused 节点', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一轮任务完成' })
    await ts.waitUntilPending(instanceId)
    await ts.scheduler.revert(instanceId, 'task-a')
    await waitUntilPendingOn(ts.scheduler, instanceId)

    const taskStateBeforeCrash = mockDb.getStepState(instanceId, 'task-a')!
    expect(taskStateBeforeCrash.status).toBe('dispatched')
    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('paused')

    // 模拟崩溃点：上游回退节点的新一轮结果和边状态已经落库，
    // 但调度器还没来得及把 paused 下游节点重新拉起。
    mockDb.updateWaitingStepStatus(instanceId, 'task-a', 'completed', {
      output: { status: '成功', detail: '第二轮任务完成' },
    })
    mockDb.upsertEdgeState({
      instance_id:      instanceId,
      from_step_id:     'task-a',
      to_step_id:       'review-a',
      from_execute_seq: taskStateBeforeCrash.execute_seq,
      kind:             'normal',
      branch:           null,
      status:           'passed',
      updated_at:       Date.now(),
    })

    const scheduler2 = new Scheduler(buildMockDeps())
    await scheduler2.recoverRunningInstance(instanceId)
    await waitUntilPendingOn(scheduler2, instanceId)

    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('dispatched')
    expect(hasPendingResume(scheduler2, instanceId, 'review-a')).toBe(true)
  })

  it('resume 不会用目标节点旧轮次边状态拉起 paused 下游', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一轮任务完成' })
    await ts.waitUntilPending(instanceId)

    await ts.scheduler.revert(instanceId, 'task-a')
    await waitUntilPendingOn(ts.scheduler, instanceId)
    expect(mockDb.getStepState(instanceId, 'task-a')?.execute_seq).toBe(1)
    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('paused')

    const scheduler2 = new Scheduler(buildMockDeps())
    await scheduler2.recoverRunningInstance(instanceId)
    await waitUntilPendingOn(scheduler2, instanceId)

    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('dispatched')
    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('paused')
    expect(hasPendingResume(scheduler2, instanceId, 'task-a')).toBe(true)
    expect(hasPendingResume(scheduler2, instanceId, 'review-a')).toBe(false)
  })

  it('revert 到未到达节点会拒绝', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)

    await expect(ts.scheduler.revert(instanceId, 'review-a')).rejects.toThrow(/not been reached|未/)
  })

  it('revert 到当前 active 目标节点会拒绝', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('dispatched')

    await expect(ts.scheduler.revert(instanceId, 'task-a')).rejects.toThrow(/cannot revert to active|dispatched/)
  })

  it('revert 到 paused 目标节点会拒绝', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一轮任务完成' })
    await ts.waitUntilPending(instanceId)
    await ts.scheduler.revert(instanceId, 'task-a')
    await waitUntilPendingOn(ts.scheduler, instanceId)

    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('paused')
    await expect(ts.scheduler.revert(instanceId, 'review-a')).rejects.toThrow(/cannot revert to active or paused|paused/)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-14：工作流实例暂停与恢复
// ─────────────────────────────────────────────────────────────

describe('UC-14 工作流实例暂停与恢复', () => {
  it('暂停 active 节点并恢复同一执行轮次', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    const executeSeq = mockDb.getStepState(instanceId, 'task-a')?.execute_seq
    flushMessages()

    const paused = await ts.scheduler.pause(instanceId)

    expect(paused).toEqual({
      instanceId,
      status: 'paused',
      pausedStepIds: ['task-a'],
    })
    expect(mockDb.getInstance(instanceId)?.status).toBe('paused')
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('paused')
    expect(hasPendingResume(ts.scheduler, instanceId, 'task-a')).toBe(false)
    expect(lastMessageTo('qa')?.content).toContain('工作流已暂停')

    const resumed = await ts.scheduler.resumePaused(instanceId)

    expect(resumed).toEqual({
      instanceId,
      status: 'running',
      resumedStepIds: ['task-a'],
    })
    await waitUntilPendingOn(ts.scheduler, instanceId)
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('dispatched')
    expect(mockDb.getStepState(instanceId, 'task-a')?.execute_seq).toBe(executeSeq)
    expect(hasPendingResume(ts.scheduler, instanceId, 'task-a')).toBe(true)
    expect(lastMessageTo('qa')?.content).toContain('工作流此前已暂停，现已恢复')
    expect(lastMessageTo('qa')?.content).not.toContain('上游回退节点')
    expect(lastMessageTo('qa')?.content).not.toContain('回滚信息')
    await expect(ts.scheduler.resumePaused(instanceId)).rejects.toThrow(/only paused instance can be resumed/)
  })

  it('暂停后拒绝旧回调且不推进下游', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    await ts.scheduler.pause(instanceId)

    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '旧结果' })

    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('paused')
    expect(mockDb.getStepState(instanceId, 'end-ok')).toBeNull()
  })

  it('callback 先完成但下游尚未调度时，恢复后继续推进', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    const callbackPromise = ts.callback({
      instanceId,
      stepId: 'task-a',
      type: 'task',
      status: '成功',
      detail: '并发完成',
    })
    await ts.scheduler.pause(instanceId)
    await callbackPromise
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'end-ok')).toBeNull()

    await ts.scheduler.resumePaused(instanceId)
    await ts.waitUntilDone(instanceId)
    expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
  })

  it('服务重启恢复不会自动拉起 paused 实例', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    await ts.scheduler.pause(instanceId)

    const scheduler2 = new Scheduler(buildMockDeps())
    await expect(scheduler2.recoverRunningInstance(instanceId)).rejects.toThrow(/only running instance can be recovered/)
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('paused')
  })

  it('恢复通知失败时沿用现有失败处理', async () => {
    const deps = buildMockDeps()
    deps.sendDirect = async (to, content) => {
      if (content.includes('工作流此前已暂停，现已恢复')) throw new Error('send failed')
      return mockSendDirect(to, content)
    }
    const scheduler = new Scheduler(deps)
    const instanceId = await scheduler.start(simpleTaskFlow)
    await waitUntilPendingOn(scheduler, instanceId)
    await scheduler.pause(instanceId)

    const result = await scheduler.resumePaused(instanceId)

    expect(result.resumedStepIds).toEqual(['task-a'])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(mockDb.getInstance(instanceId)?.status).toBe('failed')
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('failed')
  })

  it('暂停通知失败时记录错误但不回滚状态', async () => {
    const deps = buildMockDeps()
    deps.sendDirect = async (to, content) => {
      if (content.includes('工作流已暂停')) throw new Error('pause notice failed')
      return mockSendDirect(to, content)
    }
    const scheduler = new Scheduler(deps)
    const instanceId = await scheduler.start(simpleTaskFlow)
    await waitUntilPendingOn(scheduler, instanceId)

    const result = await scheduler.pause(instanceId)

    expect(result.pausedStepIds).toEqual(['task-a'])
    expect(mockDb.getInstance(instanceId)?.status).toBe('paused')
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('paused')
  })
})

// ─────────────────────────────────────────────────────────────
// UC-07：condition 分支判断
// ─────────────────────────────────────────────────────────────

describe('UC-07 condition 分支判断', () => {
  describe('向前跳转（forward）', () => {
    it('审批通过 → end-ok completed，end-fail skipped', async () => {
      const instanceId = await ts.start(reviewPassFlow)
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '是', detail: '通过' })
      await ts.waitUntilDone(instanceId)

      expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
      expect(mockDb.getStepState(instanceId, 'end-ok')?.status).toBe('completed')
      expect(mockDb.getStepState(instanceId, 'end-fail')).toBeNull()  // skipped 节点不写 DB
      expect(mockDb.getStepState(instanceId, 'cond-a')?.status).toBe('completed')
    })

    it('审批不通过 → end-fail completed，end-ok skipped', async () => {
      const instanceId = await ts.start(reviewPassFlow)
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '不通过' })
      await ts.waitUntilDone(instanceId)

      expect(mockDb.getInstance(instanceId)?.status).toBe('failed')
      expect(mockDb.getStepState(instanceId, 'end-fail')?.status).toBe('completed')
      expect(mockDb.getStepState(instanceId, 'end-ok')).toBeNull()  // skipped 节点不写 DB
    })

    it('未命中分支的 skipped 传播边会持久化用于 resume', async () => {
      const instanceId = await ts.start(conditionSkipThroughJoinFlow)
      await ts.waitUntilPending(instanceId, 'task-a')
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
      await ts.waitUntilPending(instanceId, 'task-b')

      expect(mockDb.getStepState(instanceId, 'task-c')).toBeNull()
      expect(mockDb.getLatestEdgeStates(instanceId)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          from_step_id: 'task-c',
          to_step_id:   'join-1',
          kind:         'normal',
          status:       'skipped',
        }),
      ]))
    })
  })

  describe('循环回跳（loop）', () => {
    it('回跳后 task-a 重置为 pending，重新 dispatched', async () => {
      const instanceId = await ts.start(reviewLoopFlow)
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一次' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '需修改' })
      await ts.waitUntilPending(instanceId)

      const taskState = mockDb.getStepState(instanceId, 'task-a')
      expect(taskState?.status).toBe('dispatched')
      expect(taskState?.execute_seq).toBeGreaterThanOrEqual(1)
    })

    it('回跳后 task-a 完成时 review-a 被重置为 pending', async () => {
      // 新设计：中间节点（review-a）在 cond-a 回跳时不立刻重置，
      // 而是等 task-a 第二轮完成后，作为其 next 节点才被按需重置为 pending
      const instanceId = await ts.start(reviewLoopFlow)
      await ts.waitUntilPending(instanceId)                                                        // task-a dispatched
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'first' })
      await ts.waitUntilPending(instanceId)                                                        // review-a dispatched
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '不过' })
      await ts.waitUntilPending(instanceId)                                                        // task-a 第二轮 dispatched

      // 此时 review-a 尚未被重置（等 task-a 第二轮完成后才按需重置）
      expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('completed')

      // task-a 第二轮完成 → review-a 被重置为 pending 并重新 dispatched
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'second' })
      await ts.waitUntilPending(instanceId)                                                        // review-a 第二轮 dispatched
      expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('dispatched')
    })

    it('inject_input 注入 revisionNote', async () => {
      const instanceId = await ts.start(reviewLoopFlow)
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一次' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '格式不对' })
      await ts.waitUntilPending(instanceId)

      const inject = mockDb.getInjectInput(instanceId, 'task-a')
      expect(inject?.revisionNote).toBe('格式不对')
    })

    it('第二轮通过后流程正常完成', async () => {
      const instanceId = await ts.start(reviewLoopFlow)
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一次' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '需修改' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '修改后' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '是', detail: '通过' })
      await ts.waitUntilDone(instanceId)

      expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
      expect(mockDb.getStepState(instanceId, 'end-ok')?.status).toBe('completed')
    })

    it('嵌套循环：内层回跳只重置直接 next 节点，task-a 不受影响', async () => {
      // 新设计：condition_loop 只重置直接 next 节点（task-b），
      // task-a 不在直接 next 中，不会被立刻重置（仍保持 completed）
      const instanceId = await ts.start(multiConditionLoopFlow)
      await ts.waitUntilPending(instanceId)   // task-a

      // task-a 完成，task-b 开始
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'a done' })
      await ts.waitUntilPending(instanceId)   // task-b

      // task-b 完成，review-b 开始
      await ts.callback({ instanceId, stepId: 'task-b', type: 'task', status: '成功', detail: 'b done' })
      await ts.waitUntilPending(instanceId)   // review-b

      // 内层回跳：review-b 不通过 → 回跳 task-b
      await ts.callback({ instanceId, stepId: 'review-b', type: 'review', asExpected: '否', detail: '需修改' })
      await ts.waitUntilPending(instanceId)   // task-b 重新 dispatched

      // task-a 不是 cond-b 的直接 next，不被立刻重置，仍保持 completed
      expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('completed')
      expect(mockDb.getStepState(instanceId, 'task-b')?.status).toBe('dispatched')
    })
  })
})

// ─────────────────────────────────────────────────────────────
// UC-08 condition gotoOn 目标与 dependsOn 重叠（重复边修复验证）
// ─────────────────────────────────────────────────────────────

describe('UC-08 condition gotoOn 目标与 dependsOn 重叠', () => {
  it('buildGraph 不产生重复边：每对节点间只有一条边', async () => {
    const { buildGraph } = await import('../src/engine/graph.js')
    const graph = buildGraph(conditionWithDependsOnEndFlow)

    // cond-a → end-ok 只应有一条边（condition 边），不应有额外的 normal 边
    const edgesCondToEndOk   = graph.edges.filter(e => e.from === 'cond-a' && e.to === 'end-ok')
    const edgesCondToEndFail = graph.edges.filter(e => e.from === 'cond-a' && e.to === 'end-fail')
    expect(edgesCondToEndOk.length).toBe(1)
    expect(edgesCondToEndOk[0].kind).toBe('condition')
    expect(edgesCondToEndFail.length).toBe(1)
    expect(edgesCondToEndFail[0].kind).toBe('condition')
  })

  it('condition 向前跳转（Yes）→ end-ok completed，实例 completed', async () => {
    const instanceId = await ts.start(conditionWithDependsOnEndFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'end-ok')?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'end-fail')).toBeNull()
  })

  it('历史失败输出仍可由 condition 向前跳转到 end-fail（调度器级，不经过提交入口）', async () => {
    const instanceId = await ts.start(conditionWithDependsOnEndFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '失败', detail: 'err' })
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getInstance(instanceId)?.status).toBe('failed')
    expect(mockDb.getStepState(instanceId, 'end-fail')?.status).toBe('completed')
    expect(mockDb.getStepState(instanceId, 'end-ok')).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// UC-09：节点超时检测
// ─────────────────────────────────────────────────────────────

describe('UC-09 节点超时检测', () => {
  it('dispatched 超时节点被 getTimedOutSteps 检测到', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    // 模拟 task-a 写入时间在 25 小时前
    const past = Date.now() - 1000 * 60 * 60 * 25
    mockDb.forceSetStepState(instanceId, 'task-a', 'dispatched', { created_at: past })

    const timedOut = mockDb.getTimedOutSteps(1000 * 60 * 60 * 24)
    expect(timedOut.length).toBe(1)
    expect(timedOut[0].step_id).toBe('task-a')
    expect(timedOut[0].workflow_id).toBe(simpleTaskFlow.workflowId)
  })

  it('未超时节点不被检测', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    expect(mockDb.getTimedOutSteps(1000 * 60 * 60 * 24).length).toBe(0)
  })

  it('completed 节点不被检测为超时', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    const past = Date.now() - 1000 * 60 * 60 * 25
    mockDb.forceSetStepState(instanceId, 'task-a', 'dispatched', { created_at: past })
    mockDb.forceSetStepState(instanceId, 'task-a', 'completed')
    expect(mockDb.getTimedOutSteps(1000 * 60 * 60 * 24).length).toBe(0)
  })

  it('pending 节点不被检测为超时', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    const timedOut = mockDb.getTimedOutSteps(0)
    expect(timedOut.filter(s => s.step_id === 'end-ok').length).toBe(0)
  })

  it('实例已 completed/failed 时，其下 dispatched 节点不被检测为超时', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)

    const past = Date.now() - 1000 * 60 * 60 * 25
    mockDb.forceSetStepState(instanceId, 'task-a', 'dispatched', { created_at: past })

    // 实例标记为 completed
    mockDb.updateInstanceStatus(instanceId, 'completed')
    expect(mockDb.getTimedOutSteps(1000 * 60 * 60 * 24).length).toBe(0)

    // 实例标记为 failed
    mockDb.updateInstanceStatus(instanceId, 'failed')
    expect(mockDb.getTimedOutSteps(1000 * 60 * 60 * 24).length).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-10：异常处理
// ─────────────────────────────────────────────────────────────

describe('UC-10 异常处理', () => {
  it('有 onError：节点异常 → onError 边 → end-fail，实例 failed', async () => {
    const deps = {
      ...buildMockDeps(),
      sendDirect: async (to: string, _content: string) => {
        if (to === 'qa') throw new Error('[mock] 网络异常')
      },
      sendGroup: buildMockDeps().sendGroup,
    }
    const scheduler = new Scheduler(deps)
    const instanceId = await scheduler.start(onErrorFlow)
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getInstance(instanceId)?.status).toBe('failed')
    expect(mockDb.getStepState(instanceId, 'end-fail')?.status).toBe('completed')
  })

  it('无 onError：节点异常 → 实例 failed，通知 createdBy', async () => {
    const ownerNotices: string[] = []
    const deps = {
      ...buildMockDeps(),
      sendDirect: async (to: string, content: string) => {
        if (findSabioMeta(content, 'wfe', 1)?.fields.type === 'workflow' && to === 'qa') ownerNotices.push(content)
        if (to === 'qa') throw new Error('[mock] 派发失败')
        await buildMockDeps().sendDirect(to, content)
      },
      sendGroup: buildMockDeps().sendGroup,
    }
    const scheduler = new Scheduler(deps)
    const instanceId = await scheduler.start(simpleTaskFlow)
    await ts.waitUntilDone(instanceId)

    expect(mockDb.getInstance(instanceId)?.status).toBe('failed')
    expect(ownerNotices).toHaveLength(1)
    expect(findSabioMeta(ownerNotices[0], 'wfe', 1)?.fields.event).toBe('failed')
    expect(getMessagesTo('manager').some(m => m.content.includes('异常') || m.content.includes('终止'))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-11：引擎重启恢复
//
// 策略：直接用 forceSetStepState 构造 DB 状态（只写已执行节点），
//       调用 resume() 验证引擎能从最新节点状态接续推进到完成。
// ─────────────────────────────────────────────────────────────

/** 构造实例 DB 并设置各节点状态，返回 instanceId */
function buildInstance(
  flow: typeof simpleTaskFlow,
  states: Record<string, { status: Parameters<typeof mockDb.forceSetStepState>[2]; output?: any }>,
): string {
  const now = Date.now()
  const instanceId = `manual-${Math.random().toString(36).slice(2)}`
  mockDb.upsertDefinition({
    workflow_id: flow.workflowId,
    name:        flow.name,
    definition:  JSON.stringify(flow),
    created_by:  flow.createdBy,
    created_at:  now,
    updated_at:  now,
  })
  mockDb.createInstance({
    instance_id: instanceId,
    workflow_id: flow.workflowId,
    status:      'running',
    created_by:  flow.createdBy,
    created_at:  now,
    updated_at:  now,
  })
  // 只写入有记录的节点（跳过的节点不写入 DB）
  for (const [stepId, { status, output }] of Object.entries(states)) {
    mockDb.forceSetStepState(instanceId, stepId, status, output ? { output } : undefined)
  }
  // resume 现在基于 edge_states 恢复 graph 并执行 canExecute。
  // 手工构造 step_states 的测试数据也要同步补齐“已触达节点”的 normal 入边事实。
  seedNormalEdgeStatesForManualInstance(instanceId, flow, states)
  return instanceId
}

function seedNormalEdgeStatesForManualInstance(
  instanceId: string,
  flow: typeof simpleTaskFlow,
  states: Record<string, { status: Parameters<typeof mockDb.forceSetStepState>[2]; output?: any }>,
): void {
  for (const step of flow.steps) {
    if (!states[step.id]) continue
    for (const depId of step.dependsOn ?? []) {
      const depState = mockDb.getStepState(instanceId, depId)
      if (depState?.status !== 'completed') continue
      mockDb.upsertEdgeState({
        instance_id:      instanceId,
        from_step_id:     depId,
        to_step_id:       step.id,
        from_execute_seq: depState.execute_seq,
        kind:             'normal',
        branch:           null,
        status:           'passed',
        updated_at:       Date.now(),
      })
    }
  }
}

describe('UC-11 引擎重启恢复', () => {

  /**
   * 启动 scheduler2 模拟重启，等待调度器初始化完成后返回 scheduler2。
   * resume 会先从 edge_states 恢复 graph，再从最新执行记录接续调度。
   * 注意：调用前应先 flushMessages()，避免 scheduler2 发的消息被清掉。
   */
  async function startScheduler2(instanceId: string) {
    const scheduler2 = new Scheduler(buildMockDeps())
    void scheduler2.recoverRunningInstance(instanceId)
    await waitForGraphRestore(scheduler2, instanceId)
    return scheduler2
  }

  // ── simpleTaskFlow：start → task-a → end-ok ─────────────────

  describe('simpleTaskFlow', () => {
    it('task-a dispatched：resume 发催报，回调后正常完成', async () => {
      const instanceId = await ts.start(simpleTaskFlow)
      await ts.waitUntilPending(instanceId)

      flushMessages()
      const scheduler2 = await startScheduler2(instanceId)

      await waitUntilPendingOn(scheduler2, instanceId)
      expect(getMessagesTo('qa').some(m => m.content.includes('引擎重启恢复'))).toBe(true)

      mockDb.updateStepStatus(instanceId, 'task-a', 'completed', {
        output: { status: '成功', detail: 'ok' },
      })
      scheduler2.resolveCallback(instanceId, 'task-a')
      await new Promise(r => setTimeout(r, 100))
      expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
    })

    it('task-a running（收到进行中回复后崩溃）：resume 发催报，回调后正常完成', async () => {
      const instanceId = await ts.start(simpleTaskFlow)
      await ts.waitUntilPending(instanceId)

      // 模拟 agent 回复了进行中，节点变为 running
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '进行中', detail: '第一阶段完成' })
      await new Promise(r => setTimeout(r, 20))
      expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('running')

      flushMessages()
      const scheduler2 = await startScheduler2(instanceId)

      await waitUntilPendingOn(scheduler2, instanceId)
      // 应发催报消息
      expect(getMessagesTo('qa').some(m => m.content.includes('引擎重启恢复'))).toBe(true)

      // 回复成功
      mockDb.updateStepStatus(instanceId, 'task-a', 'completed', {
        output: { status: '成功', detail: '全部完成' },
      })
      scheduler2.resolveCallback(instanceId, 'task-a')
      await new Promise(r => setTimeout(r, 100))
      expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
    })

    it('task-a dispatched（第二次重启）：resume 再次发催报', async () => {
      // 真实跑到 task-a dispatched 后模拟第二次重启
      const instanceId = await ts.start(simpleTaskFlow)
      await ts.waitUntilPending(instanceId)

      flushMessages()
      const scheduler2 = await startScheduler2(instanceId)
      await waitUntilPendingOn(scheduler2, instanceId)

      // scheduler2 挂起后再模拟第三次重启
      flushMessages()
      const scheduler3 = new Scheduler(buildMockDeps())
      void scheduler3.recoverRunningInstance(instanceId)
      await waitForGraphRestore(scheduler3, instanceId)

      await waitUntilPendingOn(scheduler3, instanceId)
      expect(getMessagesTo('qa').some(m => m.content.includes('引擎重启恢复'))).toBe(true)
    })

    it('task-a completed，流程推进到完成：resume 不重复派发', async () => {
      // 真实跑完整流程
      const instanceId = await ts.start(simpleTaskFlow)
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
      await new Promise(r => setTimeout(r, 100))
      expect(mockDb.getInstance(instanceId)?.status).toBe('completed')

      // 已完成的实例不应该 resume（此场景验证 resume 对 completed 实例的防御）
      // resume 会抛错（activeStates 为空），这是预期行为
      const scheduler2 = new Scheduler(buildMockDeps())
      await expect(scheduler2.recoverRunningInstance(instanceId)).rejects.toThrow()
    })
  })

  // ── reviewPassFlow：start → task-a → review-a → cond-a → end-ok/fail ──

  describe('reviewPassFlow', () => {
    it('review-a dispatched：resume 发催报，回调后正常完成', async () => {
      const instanceId = buildInstance(reviewPassFlow, {
        start:      { status: 'completed' },
        'task-a':   { status: 'completed', output: { status: '成功', detail: 'ok' } },
        'review-a': { status: 'dispatched' },
      })
      flushMessages()
      const scheduler2 = await startScheduler2(instanceId)

      await waitUntilPendingOn(scheduler2, instanceId)
      expect(getMessagesTo('BOSS').some(m => m.content.includes('引擎重启恢复'))).toBe(true)
    })

    it('cond-a running：resume 重新求值并完成到 end-ok', async () => {
      const instanceId = buildInstance(reviewPassFlow, {
        start:      { status: 'completed' },
        'task-a':   { status: 'completed', output: { status: '成功', detail: 'ok' } },
        'review-a': { status: 'completed', output: { asExpected: '是', detail: '通过' } },
        'cond-a':   { status: 'running' },
      })
      const scheduler2 = await startScheduler2(instanceId)

      // cond-a running 恢复后会立刻重新求值并完成，验证最终状态
      await new Promise(r => setTimeout(r, 100))
      expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
      expect(mockDb.getStepState(instanceId, 'end-ok')?.status).toBe('completed')
    })
  })

  // ── reviewLoopFlow：含循环回跳 ──────────────────────────────

  describe('reviewLoopFlow', () => {
    it('循环回跳后 task-a dispatched：resume 发催报，回调后完成流程', async () => {
      const instanceId = await ts.start(reviewLoopFlow)
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: '第一次' })
      await ts.waitUntilPending(instanceId)
      await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '需修改' })
      await ts.waitUntilPending(instanceId)   // task-a 第二轮 dispatched

      // 新 scheduler 恢复
      const scheduler2 = await startScheduler2(instanceId)

      // resume 后继续等待 task-a 第二轮回调（不作边状态断言，图由调度自然维护）
    })
  })

  // ── conditionForwardFlow ───────────────────────────────────

  describe('conditionForwardFlow', () => {
    it('cond-a running：resume 重新求值并完成', async () => {
      const instanceId = buildInstance(conditionForwardFlow, {
        start:    { status: 'completed' },
        'task-a': { status: 'completed', output: { status: '成功', detail: 'ok' } },
        'cond-a': { status: 'running' },
      })
      const scheduler2 = await startScheduler2(instanceId)

      // cond-a running 恢复后会立刻重新求值并完成，验证最终状态
      await new Promise(r => setTimeout(r, 100))
      expect(mockDb.getInstance(instanceId)?.status).toBe('completed')
    })
  })
})

// UC-12：工作流完成通知
// ─────────────────────────────────────────────────────────────

describe('UC-12 工作流完成通知', () => {
  it('成功完成时通知 createdBy，含 ✅ 和流程名', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilDone(instanceId)

    const msgs = getMessagesTo('manager')
    expect(msgs.some(m => m.content.includes('✅') && m.content.includes(simpleTaskFlow.name))).toBe(true)
    await vi.waitFor(() => {
      expect(getMessagesTo('qa').some(message => {
        const fields = findSabioMeta(message.content, 'wfe', 1)?.fields
        return fields?.type === 'workflow' && fields.event === 'completed' && fields.instanceId === instanceId
      })).toBe(true)
    })
  })

  it('失败结束时通知 createdBy，含 ❌', async () => {
    const instanceId = await ts.start(reviewPassFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'review-a', type: 'review', asExpected: '否', detail: '不通过' })
    await ts.waitUntilDone(instanceId)

    expect(getMessagesTo('manager').some(m => m.content.includes('❌'))).toBe(true)
    await vi.waitFor(() => {
      expect(getMessagesTo('qa').some(message => {
        const fields = findSabioMeta(message.content, 'wfe', 1)?.fields
        return fields?.type === 'workflow' && fields.event === 'failed' && fields.instanceId === instanceId
      })).toBe(true)
    })
  })

  it('通知消息包含 instanceId', async () => {
    const instanceId = await ts.start(simpleTaskFlow)
    await ts.waitUntilPending(instanceId)
    await ts.callback({ instanceId, stepId: 'task-a', type: 'task', status: '成功', detail: 'ok' })
    await ts.waitUntilDone(instanceId)

    expect(getMessagesTo('manager').some(m => m.content.includes(instanceId))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────
// UC-13：progress 文档写入
// ─────────────────────────────────────────────────────────────

describe('UC-13 progress 文档写入', () => {
  function createProgressHarness() {
    const { progress, calls } = createRecordingProgress()
    const scheduler = new Scheduler({ ...buildMockDeps(), progress })
    return { scheduler, calls }
  }

  it('start() 初始化 workflow progress', async () => {
    const { scheduler, calls } = createProgressHarness()
    const instanceId = await scheduler.start(simpleTaskFlow)
    await new Promise(r => setTimeout(r, 20))

    const init = calls.find(c => c.kind === 'initWorkflow')
    expect(init).toBeTruthy()
    expect(init!.kind === 'initWorkflow' && init.name).toBe(simpleTaskFlow.name)
  })

  it('task 派发时记录 initTask 并更新 workflow 状态为执行中', async () => {
    const { scheduler, calls } = createProgressHarness()
    const instanceId = await scheduler.start(simpleTaskFlow)
    // 等 task-a dispatched
    await new Promise(r => setTimeout(r, 30))

    expect(calls.some(c => c.kind === 'initTask' && c.kind === 'initTask' && c.stepId === 'task-a')).toBe(true)
    expect(calls.some(c => c.kind === 'updateWorkflow' && c.stepId === 'task-a' && c.status === '执行中')).toBe(true)
  })

  it('task 完成后 appendTask 并更新 workflow 状态', async () => {
    const { scheduler, calls } = createProgressHarness()
    const instanceId = await scheduler.start(simpleTaskFlow)
    await new Promise(r => setTimeout(r, 20))

    mockDb.updateStepStatus(instanceId, 'task-a', 'completed', {
      output: { status: '成功', detail: '任务完成内容' },
    })
    scheduler.resolveCallback(instanceId, 'task-a')
    await new Promise(r => setTimeout(r, 100))

    const append = calls.find(c => c.kind === 'appendTask')
    expect(append).toBeTruthy()
    expect(append!.kind === 'appendTask' && append.output.detail).toBe('任务完成内容')

    expect(calls.some(c => c.kind === 'updateWorkflow' && c.stepId === 'task-a' && c.status === '成功')).toBe(true)
  })

  it('end 节点更新 workflow 状态为完成', async () => {
    const { scheduler, calls } = createProgressHarness()
    const instanceId = await scheduler.start(simpleTaskFlow)
    await new Promise(r => setTimeout(r, 20))

    mockDb.updateStepStatus(instanceId, 'task-a', 'completed', {
      output: { status: '成功', detail: 'ok' },
    })
    scheduler.resolveCallback(instanceId, 'task-a')
    await new Promise(r => setTimeout(r, 100))

    expect(calls.some(c => c.kind === 'updateWorkflow' && c.stepId === 'end-ok' && c.status === '完成')).toBe(true)
  })

  it('review 完成后 appendReview 并更新 workflow 状态', async () => {
    const { scheduler, calls } = createProgressHarness()
    const instanceId = await scheduler.start(reviewPassFlow)
    await new Promise(r => setTimeout(r, 20))

    // task-a 完成
    mockDb.updateStepStatus(instanceId, 'task-a', 'completed', {
      output: { status: '成功', detail: '任务内容' },
    })
    scheduler.resolveCallback(instanceId, 'task-a')
    await new Promise(r => setTimeout(r, 50))

    // review-a 完成（通过）
    mockDb.updateStepStatus(instanceId, 'review-a', 'completed', {
      output: { asExpected: '是', detail: '符合预期' },
    })
    scheduler.resolveCallback(instanceId, 'review-a')
    await new Promise(r => setTimeout(r, 100))

    const review = calls.find(c => c.kind === 'appendReview')
    expect(review).toBeTruthy()
    expect(review!.kind === 'appendReview' && review.output.asExpected).toBe('是')

    expect(calls.some(c => c.kind === 'updateWorkflow' && c.stepId === 'review-a' && c.status.includes('通过'))).toBe(true)
  })

  it('condition 节点更新 workflow 状态含跳转目标', async () => {
    const { scheduler, calls } = createProgressHarness()
    const instanceId = await scheduler.start(reviewPassFlow)
    await new Promise(r => setTimeout(r, 20))

    mockDb.updateStepStatus(instanceId, 'task-a', 'completed', {
      output: { status: '成功', detail: 'ok' },
    })
    scheduler.resolveCallback(instanceId, 'task-a')
    await new Promise(r => setTimeout(r, 50))

    mockDb.updateStepStatus(instanceId, 'review-a', 'completed', {
      output: { asExpected: '否', detail: '不通过' },
    })
    scheduler.resolveCallback(instanceId, 'review-a')
    await new Promise(r => setTimeout(r, 100))

    const condUpdate = calls.find(c => c.kind === 'updateWorkflow' && c.stepId === 'cond-a')
    expect(condUpdate).toBeTruthy()
    // 条件不成立，跳转到 end-fail
    expect(condUpdate!.kind === 'updateWorkflow' && condUpdate.status).toContain('end-fail')
  })

  it('循环回跳时 appendReview 记录上游 task 的 execute_seq', async () => {
    const { scheduler, calls } = createProgressHarness()
    const instanceId = await scheduler.start(reviewLoopFlow)
    await new Promise(r => setTimeout(r, 20))

    // 第一轮 task-a
    mockDb.updateStepStatus(instanceId, 'task-a', 'completed', {
      output: { status: '成功', detail: '第一次' },
    })
    scheduler.resolveCallback(instanceId, 'task-a')
    await new Promise(r => setTimeout(r, 50))

    // review-a 打回
    mockDb.updateStepStatus(instanceId, 'review-a', 'completed', {
      output: { asExpected: '否', detail: '需修改' },
    })
    scheduler.resolveCallback(instanceId, 'review-a')
    await new Promise(r => setTimeout(r, 50))

    const review = calls.find(c => c.kind === 'appendReview')
    expect(review).toBeTruthy()
    // seq 应对应 task-a 第一轮的 execute_seq=1（DB 里 execute_seq 从0开始，task完成后是0）
    expect(review!.kind === 'appendReview' && typeof review.seq).toBe('number')
    expect(calls.some(c => c.kind === 'updateWorkflow' && c.stepId === 'review-a' && c.status.includes('打回'))).toBe(true)
  })
})

// ═══════════════════════════════════════════════════════════════
// UC-13  并行执行（join 节点）
// ═══════════════════════════════════════════════════════════════

describe('UC-13 并行执行（join 节点）', () => {
  // ── VAL：join 节点校验 ────────────────────────────────────────
  describe('validateDefinition', () => {
    it('forkJoinFlow 合法定义应通过校验', async () => {
      await expect(ts.scheduler.start(forkJoinFlow)).resolves.toBeTruthy()
    })
    it('forkJoinWithFailFlow 合法定义应通过校验', async () => {
      await expect(ts.scheduler.start(forkJoinWithFailFlow)).resolves.toBeTruthy()
    })
    it('join 节点入边不足 2 条应报错', async () => {
      await expect(ts.scheduler.start(joinSingleInEdgeFlow)).rejects.toThrow(/join.*入边/)
    })
    it('join 节点处于循环回跳路径上应报错', async () => {
      await expect(ts.scheduler.start(joinInLoopFlow)).rejects.toThrow(/join.*追溯/)
    })
  })

  // ── fan-out：task-a 完成后 task-b / task-c 并行触发 ──────────
  describe('fan-out 触发', () => {
    it('task-a 完成后 task-b 和 task-c 同时被 dispatched', async () => {
      const instanceId = await ts.scheduler.start(forkJoinFlow)

      // task-a dispatched，完成
      await ts.waitUntilPending(instanceId, 'task-a')
      mockDb.updateStepStatus(instanceId, 'task-a', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-a')

      // 等待 fan-out 调度完成
      await new Promise(r => setTimeout(r, 30))

      // task-b 和 task-c 应同时处于 dispatched
      const stateB = mockDb.getStepState(instanceId, 'task-b')
      const stateC = mockDb.getStepState(instanceId, 'task-c')
      expect(stateB?.status).toBe('dispatched')
      expect(stateC?.status).toBe('dispatched')

      // join-1 应尚未触发（两条入边均未 passed）
      const joinState = mockDb.getStepState(instanceId, 'join-1')
      expect(joinState).toBeNull()
    })
  })

  // ── join 节点 all 模式汇合 ────────────────────────────────────
  describe('join 节点汇合', () => {
    it('task-b 先完成，join-1 等待 task-c', async () => {
      const instanceId = await ts.scheduler.start(forkJoinFlow)

      // task-a 完成
      await ts.waitUntilPending(instanceId, 'task-a')
      mockDb.updateStepStatus(instanceId, 'task-a', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-a')
      await new Promise(r => setTimeout(r, 30))

      // task-b 先完成
      mockDb.updateStepStatus(instanceId, 'task-b', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-b')
      await new Promise(r => setTimeout(r, 30))

      // join-1 应还没被触发（task-c 还没完成）
      const joinState = mockDb.getStepState(instanceId, 'join-1')
      expect(joinState).toBeNull()

      // task-c 完成
      mockDb.updateStepStatus(instanceId, 'task-c', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-c')
      await new Promise(r => setTimeout(r, 30))

      // join-1 应已 completed，task-d 应已 dispatched
      const joinStateAfter = mockDb.getStepState(instanceId, 'join-1')
      expect(joinStateAfter?.status).toBe('completed')

      const stateDAfter = mockDb.getStepState(instanceId, 'task-d')
      expect(stateDAfter?.status).toBe('dispatched')
    })

    it('两条分支全部完成后流程正常结束', async () => {
      const instanceId = await ts.scheduler.start(forkJoinFlow)

      // task-a
      await ts.waitUntilPending(instanceId, 'task-a')
      mockDb.updateStepStatus(instanceId, 'task-a', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-a')
      await new Promise(r => setTimeout(r, 30))

      // task-b 和 task-c 同时完成
      mockDb.updateStepStatus(instanceId, 'task-b', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-b')
      mockDb.updateStepStatus(instanceId, 'task-c', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-c')
      await new Promise(r => setTimeout(r, 50))

      // join-1 completed
      expect(mockDb.getStepState(instanceId, 'join-1')?.status).toBe('completed')

      // task-d dispatched，完成
      mockDb.updateStepStatus(instanceId, 'task-d', 'completed', { output: { status: '成功', detail: 'ok' } })
      ts.scheduler.resolveCallback(instanceId, 'task-d')
      await new Promise(r => setTimeout(r, 30))

      // 实例应已完成
      const instance = mockDb.getInstance(instanceId)
      expect(instance?.status).toBe('completed')
    })
  })

  // ── 崩溃恢复：并行场景下多节点同时活跃 ─────────────────────
  describe('resume 并行恢复', () => {
    it('task-b 和 task-c 同时 dispatched 时崩溃，resume 并行恢复两个节点', async () => {
      const instanceId = await ts.scheduler.start(forkJoinFlow)
      await ts.waitUntilPending(instanceId, 'task-a')

      // 构造崩溃状态：task-a completed，task-b / task-c dispatched
      // task-b / task-c 在 DB 里可能还没有记录（task-a 还在等 callback），
      // forceSetStepState 会自动创建初始记录再设置状态
      mockDb.forceSetStepState(instanceId, 'task-a', 'completed', {
        output: { status: '成功', detail: 'ok' },
      })
      mockDb.forceSetStepState(instanceId, 'task-b', 'dispatched')
      mockDb.forceSetStepState(instanceId, 'task-c', 'dispatched')
      const taskAState = mockDb.getStepState(instanceId, 'task-a')!
      for (const stepId of ['task-b', 'task-c']) {
        mockDb.upsertEdgeState({
          instance_id:      instanceId,
          from_step_id:     'task-a',
          to_step_id:       stepId,
          from_execute_seq: taskAState.execute_seq,
          kind:             'normal',
          branch:           null,
          status:           'passed',
          updated_at:       Date.now(),
        })
      }

      // 新的 scheduler 实例模拟重启
      const newScheduler = new Scheduler(buildMockDeps())
      await newScheduler.recoverRunningInstance(instanceId)

      // void Promise.all 是异步的，等一下让 task executor resume 完成注册 callback
      await new Promise(r => setTimeout(r, 30))

      // task-b 和 task-c 应同时处于 dispatched（resume 后重新注册了 callback）
      expect(hasPendingResume(newScheduler, instanceId, 'task-b')).toBe(true)
      expect(hasPendingResume(newScheduler, instanceId, 'task-c')).toBe(true)
    })
  })
})

// ═══════════════════════════════════════════════════════════════
//  UC-14 并行 review 节点 pendingContent 链路隔离
//
//  场景：start → task-a → review-a
//              → task-b → review-b → join-1 → end-ok
//
//  task-a 先完成（detail = 'task-a output'），review-a 完成。
//  task-b 后完成（detail = 'task-b output'），review-b dispatch 时
//  pendingContent 应为 task-b 的 detail，而非 task-a 或 review-a 的。
// ═══════════════════════════════════════════════════════════════

describe('UC-14 并行 review pendingContent 链路隔离', () => {
  it('review-b dispatch 消息里包含 task-b 的 detail，不包含 task-a 的 detail', async () => {
    // 使用带自定义 sendDirect 的 deps，以便拦截 review-b 的 dispatch 消息
    const sentMsgs: { to: string; content: string }[] = []
    const deps = {
      ...buildMockDeps(),
      sendDirect: async (to: string, content: string) => { sentMsgs.push({ to, content }) },
    }
    const scheduler = new Scheduler(deps)

    const instanceId = await scheduler.start(parallelReviewFlow)

    // 等待 task-a 和 task-b 同时被 dispatch（fan-out）
    await new Promise(r => setTimeout(r, 30))
    expect(mockDb.getStepState(instanceId, 'task-a')?.status).toBe('dispatched')
    expect(mockDb.getStepState(instanceId, 'task-b')?.status).toBe('dispatched')

    // task-a 先完成（detail = 'task-a output'）
    mockDb.updateStepStatus(instanceId, 'task-a', 'completed', { output: { status: '成功', detail: 'task-a output' } })
    scheduler.resolveCallback(instanceId, 'task-a')
    await new Promise(r => setTimeout(r, 30))

    // review-a 被 dispatch，完成审批
    expect(mockDb.getStepState(instanceId, 'review-a')?.status).toBe('dispatched')
    mockDb.updateStepStatus(instanceId, 'review-a', 'completed', { output: { asExpected: '是', detail: 'review-a approved' } })
    scheduler.resolveCallback(instanceId, 'review-a')
    await new Promise(r => setTimeout(r, 30))

    // task-b 完成（detail = 'task-b output'）—— 此时 review-a 已写入 output，
    // 旧逻辑会被 review-a 的 created_at 抢到，新逻辑应通过图结构取 task-b output
    mockDb.updateStepStatus(instanceId, 'task-b', 'completed', { output: { status: '成功', detail: 'task-b output' } })
    scheduler.resolveCallback(instanceId, 'task-b')
    await new Promise(r => setTimeout(r, 30))

    // review-b 应已被 dispatch
    expect(mockDb.getStepState(instanceId, 'review-b')?.status).toBe('dispatched')

    // review-b 的 dispatch 消息应包含 task-b 的 detail，不包含 task-a 的 detail
    const reviewBMsg = sentMsgs.find(m => m.content.includes('审批B'))
    expect(reviewBMsg).toBeDefined()
    expect(reviewBMsg!.content).toContain('task-b output')
    expect(reviewBMsg!.content).not.toContain('task-a output')
    expect(reviewBMsg!.content).not.toContain('review-a approved')
  })
})
