/**
 * 调度器
 *
 * 职责：基于有向图驱动节点调度，不包含任何节点执行细节。
 * 节点执行细节由各 Executor 类负责（executors/）。
 *
 * 调度循环入口：scheduleFrom(instanceId, stepId)
 *   - 检查入边状态 → 判断节点是否可执行
 *   - 分发给对应 Executor 执行
 *   - 根据执行结果更新边状态，递归调度下游节点
 *   - 并行节点各自独立调度；乐观锁防止同一节点被重复 dispatch
 */

import { nanoid } from 'nanoid'
import * as defaultRepo from '../db/repository.js'
import { sendDirect as defaultSendDirect, sendGroup as defaultSendGroup, getSelfName, getUserKind as defaultGetUserKind } from '../teamchat/client.js'
import { ensureAutoGroup, ensureWorkflowAutoGroup } from '../teamchat/auto-group.js'
import { handleWorkflowEndedAutoGroups } from '../teamchat/auto-group-cleanup.js'
import { syncUpgradeGroups } from '../teamchat/upgrade.js'
import { notifyWorkflowEndedOwners } from '../teamchat/workflow-ended.js'
import {
  initWorkflowProgress, initTaskProgress,
  appendTaskProgress, appendReviewProgress, updateWorkflowProgress, isUpgradeProgressReady,
} from '../progress/writer.js'
import type { WorkflowDefinitionJSON, WorkflowStep, StartStep, TaskStep, ReviewStep, ConditionStep, JoinStep, EndStep, TaskOutput, ReviewOutput, StepType, ValidateStep } from '../db/schema.js'
import { buildGraph, canExecute, findSCCs, type Edge, type Graph } from './graph.js'
import { registerReportSchedule, unregisterReportSchedule, sendWorkflowEndReport } from '../report/service.js'
import { unregisterAllStepReminders, unregisterStepReminder } from '../monitor/step-reminder.js'
import { workflowReportPath, stepReportPath } from '../report/writer.js'
import { releaseAgentLeasesByWorkflow } from '../teamchat/client.js'
import { StartExecutor }     from '../executors/start.js'
import { TaskExecutor }      from '../executors/task.js'
import { ReviewExecutor }    from '../executors/review.js'
import { ConditionExecutor } from '../executors/condition.js'
import { JoinExecutor }      from '../executors/join.js'
import { EndExecutor }       from '../executors/end.js'
import type { CallbackWakeReason, ExecutorContext } from '../executors/base.js'
import { buildStepPausedNotice, buildWorkflowErrorMessage } from '../messages/index.js'
import type { ContinueScene } from '../messages/index.js'

// ── 依赖接口 ─────────────────────────────────────────────────

export type SchedulerDeps = {
  repo: Pick<typeof defaultRepo,
    | 'upsertDefinition' | 'getDefinition' | 'createInstance' | 'getInstance'
    | 'updateInstanceStatus' | 'getStepState' | 'getAllStepStates' | 'getLatestStepState'
    | 'updateStepStatus' | 'resetStepForLoop' | 'getStepOutput' | 'getInjectInput'
    | 'hasReachedStep' | 'pauseStep' | 'dispatchStep' | 'rollbackStepDispatch'
    | 'pauseInstance' | 'resumeInstance' | 'upsertEdgeState' | 'getLatestEdgeStates'
    | 'getWorkflowRuntime' | 'saveWorkflowRuntime'
  >
  sendDirect:  (to: string, content: string) => Promise<void>
  sendGroup:   (groupId: string, content: string) => Promise<void>
  getSelfName: () => string
  getUserKind?: (userId: string) => Promise<'agent' | 'person' | 'system' | 'unknown'>
  progress: {
    initWorkflow:   (instanceId: string, name: string, stepIds: string[]) => string
    initTask:       (instanceId: string, stepId: string, name: string, owner: string) => string
    appendTask:     (taskPath: string, workflowPath: string, stepId: string, output: TaskOutput, seq: number) => void
    appendReview:   (taskPath: string, workflowPath: string, stepId: string, output: ReviewOutput, seq: number) => void
    updateWorkflow: (path: string, stepId: string, status: string) => void
    isUpgradeReady?: (instanceId: string, definition: WorkflowDefinitionJSON, upgradeId: string) => boolean
  }
  lifecycle?: {
    releaseByWorkflow?: (instanceId: string, reason: string) => Promise<void>
  }
}

// ── 默认依赖（生产用） ─────────────────────────────────────────

export const defaultDeps: SchedulerDeps = {
  repo: defaultRepo,
  sendDirect:  defaultSendDirect,
  sendGroup:   defaultSendGroup,
  getSelfName: getSelfName,
  getUserKind: defaultGetUserKind,
  progress: {
    initWorkflow:   initWorkflowProgress,
    initTask:       initTaskProgress,
    appendTask:     appendTaskProgress,
    appendReview:   appendReviewProgress,
    updateWorkflow: updateWorkflowProgress,
    isUpgradeReady: isUpgradeProgressReady,
  },
  lifecycle: {
    releaseByWorkflow: async (instanceId, reason) => {
      await releaseAgentLeasesByWorkflow({ workflowInstanceId: instanceId, reason })
    },
  },
}

// ── 流程图校验 ────────────────────────────────────────────────

const TOP_LEVEL_FIELDS = ['workflowId', 'name', 'description', 'createdBy', 'requirementFrom', 'groupId', 'reportConfig', 'steps'] as const
const REPORT_CONFIG_FIELDS = ['reporter', 'intervalMinutes'] as const
const BASE_STEP_FIELDS = ['id', 'type', 'name', 'description', 'dependsOn', 'onError'] as const
const STEP_REMINDER_FIELDS = ['intervalMinutes'] as const
const EXTRA_REPLY_FIELD_FIELDS = ['name', 'description', 'required', 'type'] as const
const STEP_FIELDS_BY_TYPE: Record<StepType, readonly string[]> = {
  start:     BASE_STEP_FIELDS,
  task:      [...BASE_STEP_FIELDS, 'owner', 'reminder', 'replyMode', 'extraReplyFields'],
  review:    [...BASE_STEP_FIELDS, 'owner', 'reminder', 'replyMode'],
  validate:  [...BASE_STEP_FIELDS, 'script'],
  condition: [...BASE_STEP_FIELDS, 'when', 'gotoOnYes', 'gotoOnNo', 'injectInput'],
  join:      [...BASE_STEP_FIELDS, 'reminder'],
  end:       [...BASE_STEP_FIELDS, 'status', 'reason'],
}

function assertAllowedFields(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${path}: 未知字段 '${key}'，允许字段：${allowed.join(' / ')}`)
    }
  }
}

/** 校验节点级 reminder 的间隔配置。 */
function validateReminderInterval(
  reminder: TaskStep['reminder'] | ReviewStep['reminder'] | JoinStep['reminder'],
  workflowId: string,
  stepId: string,
  stepType: string,
): void {
  // join 的 reminder 是可选字段；未配置时无需校验。
  if (!reminder) return
  // intervalMinutes 是新字段，必须是有限正数。
  if (reminder.intervalMinutes !== undefined && (
    typeof reminder.intervalMinutes !== 'number' ||
    !Number.isFinite(reminder.intervalMinutes) ||
    reminder.intervalMinutes <= 0
  )) {
    throw new Error(`workflow ${workflowId}: ${stepType} 节点 '${stepId}' 的 reminder.intervalMinutes 须为正数`)
  }
}

/** 判断 targetId 是否位于 currentId 的任一上游路径。 */
function isUpstreamStep(targetId: string, currentId: string, graph: Graph): boolean {
  const visited = new Set<string>()
  const queue = [currentId]
  while (queue.length > 0) {
    const nodeId = queue.shift()!
    for (const edge of graph.inEdges(nodeId)) {
      if (edge.from === targetId) return true
      if (!visited.has(edge.from)) {
        visited.add(edge.from)
        queue.push(edge.from)
      }
    }
  }
  return false
}

/**
 * 基于 graph 校验工作流定义合法性。
 *
 * 规则：
 *   1. start 节点有且仅有一个，且无入边
 *   2. 所有边的 from/to 必须存在于 nodes 中（无悬空引用）
 *   3. end 节点：status=success 的有且仅有一个，status=failed 的可以0到多个
 *   4. 非 condition 节点：允许多条 normal 出边（并行分叉），error 出边 ≤ 1
 *   5. condition 节点：gotoOnYes / gotoOnNo 均支持多目标，各分支内无重复且两分支无交集
 */
function validateDefinition(def: WorkflowDefinitionJSON, graph: Graph): void {
  const wid = def.workflowId

  // ── 字段级校验 ────────────────────────────────────────────

  assertAllowedFields(def as unknown as Record<string, unknown>, TOP_LEVEL_FIELDS, `workflow ${wid || '(未知)'}`)

  // 顶层必填字段
  if (!def.workflowId || typeof def.workflowId !== 'string')
    throw new Error(`workflow: workflowId 必填且须为字符串`)
  if (!def.name || typeof def.name !== 'string')
    throw new Error(`workflow ${wid}: name 必填且须为字符串`)
  if (!def.description || typeof def.description !== 'string')
    throw new Error(`workflow ${wid}: description 必填且须为字符串`)
  if (!def.createdBy || typeof def.createdBy !== 'string')
    throw new Error(`workflow ${wid}: createdBy 必填且须为字符串`)
  if (!def.requirementFrom || typeof def.requirementFrom !== 'string')
    throw new Error(`workflow ${wid}: requirementFrom 必填且须为字符串`)
  if (def.groupId !== undefined && typeof def.groupId !== 'string' && def.groupId !== true)
    throw new Error(`workflow ${wid}: groupId 须为字符串群 ID，或 boolean true 表示自动建立实例级大群`)
  if (!Array.isArray(def.steps) || def.steps.length === 0)
    throw new Error(`workflow ${wid}: steps 必填且须为非空数组`)

  // reportConfig 字段校验（存在时才校验）
  if (def.reportConfig !== undefined) {
    if (typeof def.reportConfig !== 'object' || def.reportConfig === null || Array.isArray(def.reportConfig))
      throw new Error(`workflow ${wid}: reportConfig 须为对象`)
    assertAllowedFields(def.reportConfig as unknown as Record<string, unknown>, REPORT_CONFIG_FIELDS, `workflow ${wid}: reportConfig`)
    // reportConfig 没有默认间隔；启用定时汇报时必须显式给 intervalMinutes。
    if (def.reportConfig.intervalMinutes === undefined)
      throw new Error(`workflow ${wid}: reportConfig.intervalMinutes 必填`)
    // intervalMinutes 是新字段，必须是有限正数。
    if (def.reportConfig.intervalMinutes !== undefined && (
      typeof def.reportConfig.intervalMinutes !== 'number' ||
      !Number.isFinite(def.reportConfig.intervalMinutes) ||
      def.reportConfig.intervalMinutes <= 0
    ))
      throw new Error(`workflow ${wid}: reportConfig.intervalMinutes 须为正数`)
    if (def.reportConfig.reporter !== undefined && typeof def.reportConfig.reporter !== 'string')
      throw new Error(`workflow ${wid}: reportConfig.reporter 须为字符串`)
  }

  // 节点字段校验
  for (const step of def.steps) {
    const sid = step.id ?? '(未知)'

    // 公共必填字段
    if (!step.id || typeof step.id !== 'string')
      throw new Error(`workflow ${wid}: 节点缺少必填字段 id`)
    if (!step.type || typeof step.type !== 'string')
      throw new Error(`workflow ${wid}: 节点 '${sid}' 缺少必填字段 type`)
    if (!step.name || typeof step.name !== 'string')
      throw new Error(`workflow ${wid}: 节点 '${sid}' 缺少必填字段 name`)
    if (!step.description || typeof step.description !== 'string')
      throw new Error(`workflow ${wid}: 节点 '${sid}' 缺少必填字段 description`)

    // type 枚举校验
    const validTypes: StepType[] = ['start', 'task', 'review', 'validate', 'condition', 'join', 'end']
    if (!validTypes.includes(step.type as StepType))
      throw new Error(`workflow ${wid}: 节点 '${sid}' 的 type '${step.type}' 不合法，允许值：${validTypes.join(' / ')}`)
    assertAllowedFields(
      step as unknown as Record<string, unknown>,
      STEP_FIELDS_BY_TYPE[step.type as StepType],
      `workflow ${wid}: 节点 '${sid}'`
    )

    // dependsOn 类型校验
    if (step.dependsOn !== undefined) {
      if (!Array.isArray(step.dependsOn))
        throw new Error(`workflow ${wid}: 节点 '${sid}' 的 dependsOn 须为字符串数组`)
      for (const dep of step.dependsOn) {
        if (typeof dep !== 'string')
          throw new Error(`workflow ${wid}: 节点 '${sid}' 的 dependsOn 元素须为字符串`)
      }
    }

    // onError 类型校验
    if (step.onError !== undefined && typeof step.onError !== 'string')
      throw new Error(`workflow ${wid}: 节点 '${sid}' 的 onError 须为字符串`)

    // 各类型专有字段校验
    switch (step.type as StepType) {
      case 'task':
      case 'review': {
        const s = step as TaskStep | ReviewStep
        if (!s.owner || typeof s.owner !== 'string')
          throw new Error(`workflow ${wid}: ${step.type} 节点 '${sid}' 缺少必填字段 owner`)
        if (s.replyMode !== undefined && s.replyMode !== 'manual' && s.replyMode !== 'auto')
          throw new Error(`workflow ${wid}: ${step.type} 节点 '${sid}' 的 replyMode 只能是 manual 或 auto`)
        if (!s.reminder || typeof s.reminder !== 'object' || Array.isArray(s.reminder))
          throw new Error(`workflow ${wid}: ${step.type} 节点 '${sid}' 缺少必填字段 reminder`)
        assertAllowedFields(s.reminder as unknown as Record<string, unknown>, STEP_REMINDER_FIELDS, `workflow ${wid}: 节点 '${sid}'.reminder`)
        validateReminderInterval(s.reminder, wid, sid, step.type)
        if (step.type === 'task') {
          const taskStep = s as TaskStep
          if (taskStep.extraReplyFields !== undefined) {
            if (!Array.isArray(taskStep.extraReplyFields))
              throw new Error(`workflow ${wid}: task 节点 '${sid}' 的 extraReplyFields 须为数组`)
            for (const [i, field] of taskStep.extraReplyFields.entries()) {
              if (typeof field !== 'object' || field === null || Array.isArray(field))
                throw new Error(`workflow ${wid}: task 节点 '${sid}' 的 extraReplyFields[${i}] 须为对象`)
              assertAllowedFields(field as unknown as Record<string, unknown>, EXTRA_REPLY_FIELD_FIELDS, `workflow ${wid}: 节点 '${sid}'.extraReplyFields[${i}]`)
              if (!field.name || typeof field.name !== 'string')
                throw new Error(`workflow ${wid}: task 节点 '${sid}' 的 extraReplyFields[${i}].name 必填且须为字符串`)
              if (['revisionResponse', 'artifacts', 'status', 'detail'].includes(field.name))
                throw new Error(`workflow ${wid}: task 节点 '${sid}' 的 extraReplyFields[${i}].name 不得使用 WFE 内建字段 status/detail/revisionResponse/artifacts`)
              if (!field.description || typeof field.description !== 'string')
                throw new Error(`workflow ${wid}: task 节点 '${sid}' 的 extraReplyFields[${i}].description 必填且须为字符串`)
              if (field.required !== undefined && typeof field.required !== 'boolean')
                throw new Error(`workflow ${wid}: task 节点 '${sid}' 的 extraReplyFields[${i}].required 须为布尔值`)
              if (field.type !== undefined && field.type !== 'number')
                throw new Error(`workflow ${wid}: task 节点 '${sid}' 的 extraReplyFields[${i}].type 仅支持 number`)
            }
          }
        }
        break
      }
      case 'condition': {
        const s = step as ConditionStep
        if (!s.when || typeof s.when !== 'string')
          throw new Error(`workflow ${wid}: condition 节点 '${sid}' 缺少必填字段 when`)
        // when 必须是合法的 JS 表达式（先把 stepId.output.field 占位符替换成 null 再试 eval）
        {
          const testExpr = s.when.replace(/([\w-]+)\.output\.([\w]+)/g, 'null')
          try { eval(testExpr) } catch {
            throw new Error(`workflow ${wid}: condition 节点 '${sid}' 的 when 字段不是合法的 JavaScript 表达式: ${s.when}`)
          }
        }
        if (!Array.isArray(s.gotoOnYes) || s.gotoOnYes.length === 0)
          throw new Error(`workflow ${wid}: condition 节点 '${sid}' 的 gotoOnYes 须为非空字符串数组`)
        for (const t of s.gotoOnYes) {
          if (typeof t !== 'string' || !t)
            throw new Error(`workflow ${wid}: condition 节点 '${sid}' 的 gotoOnYes 元素须为非空字符串`)
        }
        if (!Array.isArray(s.gotoOnNo) || s.gotoOnNo.length === 0)
          throw new Error(`workflow ${wid}: condition 节点 '${sid}' 的 gotoOnNo 须为非空字符串数组`)
        for (const t of s.gotoOnNo) {
          if (typeof t !== 'string' || !t)
            throw new Error(`workflow ${wid}: condition 节点 '${sid}' 的 gotoOnNo 元素须为非空字符串`)
        }
        if (s.injectInput !== undefined) {
          if (typeof s.injectInput !== 'object' || s.injectInput === null || Array.isArray(s.injectInput))
            throw new Error(`workflow ${wid}: condition 节点 '${sid}' 的 injectInput 须为对象`)
          for (const [k, v] of Object.entries(s.injectInput)) {
            if (typeof v !== 'string')
              throw new Error(`workflow ${wid}: condition 节点 '${sid}' 的 injectInput['${k}'] 须为字符串`)
          }
        }
        break
      }
      case 'end': {
        const s = step as EndStep
        if (!s.status || !['success', 'failed'].includes(s.status))
          throw new Error(`workflow ${wid}: end 节点 '${sid}' 的 status 必填，允许值：success / failed`)
        if (s.reason !== undefined && typeof s.reason !== 'string')
          throw new Error(`workflow ${wid}: end 节点 '${sid}' 的 reason 须为字符串`)
        break
      }
      case 'validate': {
        const s = step as ValidateStep
        if (!s.script || typeof s.script !== 'string')
          throw new Error(`workflow ${wid}: validate 节点 '${sid}' 缺少必填字段 script`)
        break
      }
      case 'join': {
        const s = step as JoinStep
        if (s.reminder !== undefined) {
          if (typeof s.reminder !== 'object' || s.reminder === null || Array.isArray(s.reminder))
            throw new Error(`workflow ${wid}: join 节点 '${sid}' 的 reminder 须为对象`)
          assertAllowedFields(s.reminder as unknown as Record<string, unknown>, STEP_REMINDER_FIELDS, `workflow ${wid}: 节点 '${sid}'.reminder`)
          validateReminderInterval(s.reminder, wid, sid, step.type)
        }
        break
      }
    }
  }

  // ── 图结构校验 ────────────────────────────────────────────

  // 规则 0：step id 不重复
  const ids = def.steps.map(s => s.id)
  const dupId = ids.find((id, i) => ids.indexOf(id) !== i)
  if (dupId) throw new Error(`workflow ${wid}: step id '${dupId}' 重复`)

  // 规则 1：start 节点
  const startSteps = def.steps.filter(s => s.type === 'start')
  if (startSteps.length === 0) throw new Error(`workflow ${wid}: 缺少 start 节点`)
  if (startSteps.length > 1)   throw new Error(`workflow ${wid}: start 节点只能有一个，当前有 ${startSteps.length} 个`)
  if (graph.inEdges(startSteps[0].id).length > 0)
    throw new Error(`workflow ${wid}: start 节点不能有入边`)

  // 规则 2：无悬空引用（先于 end 节点校验，防止悬空引用被其他规则掩盖）
  for (const e of graph.edges) {
    if (!graph.nodes.has(e.from))
      throw new Error(`workflow ${wid}: 边引用了不存在的节点 '${e.from}'`)
    if (!graph.nodes.has(e.to))
      throw new Error(`workflow ${wid}: 边引用了不存在的节点 '${e.to}'`)
  }

  // 规则 2a：审批结果驱动的回跳必须把审批 detail 注入重做节点，避免意见在下一轮丢失。
  for (const step of def.steps) {
    if (step.type !== 'condition') continue
    const loopTargets = [...step.gotoOnYes, ...step.gotoOnNo]
      .filter(targetId => isUpstreamStep(targetId, step.id, graph))
    if (loopTargets.length === 0) continue

    const reviewStepIds = [...step.when.matchAll(/([\w-]+)\.output\.asExpected\b/g)]
      .map(match => match[1])
    for (const reviewStepId of new Set(reviewStepIds)) {
      const detailRef = `${reviewStepId}.output.detail`
      if (!Object.values(step.injectInput ?? {}).includes(detailRef)) {
        throw new Error(
          `workflow ${wid}: condition 节点 '${step.id}' 回跳到 ${loopTargets.join(', ')} 时，` +
          `injectInput 必须注入 '${detailRef}'，确保审批打回意见传递到下一轮任务`,
        )
      }
    }
  }

  // 规则 2b：同一 from/to 只允许一种边类型，避免调度与 edge_states 持久化语义歧义。
  const edgeKindsByPair = new Map<string, Set<string>>()
  for (const e of graph.edges) {
    const key = `${e.from}->${e.to}`
    const kinds = edgeKindsByPair.get(key) ?? new Set<string>()
    kinds.add(e.kind)
    edgeKindsByPair.set(key, kinds)
  }
  for (const [key, kinds] of edgeKindsByPair.entries()) {
    if (kinds.size > 1) {
      throw new Error(`workflow ${wid}: 边 '${key}' 存在多种类型：${[...kinds].join(', ')}，同一 from/to 只能声明一种边`)
    }
  }

  // 规则 3：end 节点
  const endSteps = def.steps.filter(s => s.type === 'end')
  if (endSteps.length === 0) throw new Error(`workflow ${wid}: 缺少 end 节点`)
  const successEnds = endSteps.filter(s => (s as import('../db/schema.js').EndStep).status === 'success')
  if (successEnds.length === 0) throw new Error(`workflow ${wid}: 缺少 status=success 的 end 节点`)
  if (successEnds.length > 1)   throw new Error(`workflow ${wid}: status=success 的 end 节点只能有一个，当前有 ${successEnds.length} 个`)

  // 规则 4 & 5：出边约束
  for (const step of def.steps) {
    const outEdges = graph.outEdges(step.id)

    if (step.type === 'condition') {
      const condEdges = outEdges.filter(e => e.kind === 'condition')
      // yes 分支内不重复，no 分支内不重复，yes 与 no 之间无交集
      const yesTargets = condEdges.filter(e => e.branch === 'yes').map(e => e.to)
      const noTargets  = condEdges.filter(e => e.branch === 'no').map(e => e.to)
      if (new Set(yesTargets).size !== yesTargets.length)
        throw new Error(`workflow ${wid}: condition 节点 '${step.id}' 的 gotoOnYes 中有重复目标`)
      if (new Set(noTargets).size !== noTargets.length)
        throw new Error(`workflow ${wid}: condition 节点 '${step.id}' 的 gotoOnNo 中有重复目标`)
      const yesSet = new Set(yesTargets)
      const overlap = noTargets.filter(t => yesSet.has(t))
      if (overlap.length > 0)
        throw new Error(`workflow ${wid}: condition 节点 '${step.id}' 的 gotoOnYes 与 gotoOnNo 存在交集目标：${overlap.join(', ')}`)
    } else {
      // 删除 fan-out 限制：join 节点允许多条 normal 入边；fan-out（普通节点多条 normal 出边）合法
      const errorEdges = outEdges.filter(e => e.kind === 'error')
      if (errorEdges.length > 1)
        throw new Error(`workflow ${wid}: 节点 '${step.id}' 有 ${errorEdges.length} 条 error 出边，最多允许 1 条`)
    }
  }

  // 规则 4b：join 节点专有校验
  for (const step of def.steps) {
    if (step.type !== 'join') continue

    // join 节点至少需要 2 条入边
    const inEdges = graph.inEdges(step.id)
    if (inEdges.length < 2)
      throw new Error(`workflow ${wid}: join 节点 '${step.id}' 至少需要 2 条入边，当前只有 ${inEdges.length} 条`)

    // join 节点不能出现在循环回跳路径上：
    // 从每条入边的来源出发，沿出边 DFS，若能到达 join 节点自身，则非法
    const canReach = (from: string, target: string): boolean => {
      const visited = new Set<string>()
      const stack = [from]
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (cur === target) return true
        if (visited.has(cur)) continue
        visited.add(cur)
        for (const e of graph.outEdges(cur)) stack.push(e.to)
      }
      return false
    }

    for (const e of inEdges) {
      // 检查：从 join 节点出发，沿出边能否到达入边的来源节点
      // 如果能到达，说明 join 节点在该入边来源的上游，形成了循环（join 依赖 from，from 又依赖 join 下游节点回跳回来）
      if (canReach(step.id, e.from)) {
        throw new Error(
          `workflow ${wid}: join 节点 '${step.id}' 的入边来源 '${e.from}' 可追溯回 join 节点自身，` +
          `join 节点不允许出现在循环回跳路径上`
        )
      }
    }
  }

  // 规则 6：死循环检测
  //
  // 允许存在环（重试语义），但环路必须有出口——即环内至少有一条边能最终抵达 end 节点。
  //
  // 算法分三步：
  //   Step A：Tarjan SCC 找出所有强连通分量（size > 1 的即真实环路）
  //   Step B：反向图 BFS，从所有 end 节点出发，标记可逆向到达 end 的节点集合 canReachEnd
  //   Step C：对每个环路 SCC，检查是否存在至少一条出边（from 在环内，to 在 canReachEnd 且不在环内）
  //           若所有出边都留在环内或无法到达 end，则判定为死循环

  // ── Step A：Tarjan SCC ────────────────────────────────────
  const sccs = findSCCs(graph)
  const cyclicSCCs = sccs.filter(scc => scc.size > 1)

  if (cyclicSCCs.length === 0) return  // 纯 DAG，无需继续检查

  // ── Step B：反向图 BFS，标记 canReachEnd ──────────────────
  // 只考虑 normal + condition 边（与 SCC 检测保持一致）
  const relevantEdges = graph.edges.filter(e => e.kind === 'normal' || e.kind === 'condition')

  // 构建反向邻接表
  const reverseAdj = new Map<string, string[]>()
  for (const id of graph.nodes) reverseAdj.set(id, [])
  for (const e of relevantEdges) reverseAdj.get(e.to)!.push(e.from)

  const canReachEnd = new Set<string>()
  const bfsQueue: string[] = []

  // 所有 end 节点作为 BFS 起点
  for (const step of def.steps) {
    if (step.type === 'end') {
      canReachEnd.add(step.id)
      bfsQueue.push(step.id)
    }
  }

  // 反向 BFS：沿反向边传播"可达 end"标记
  let head = 0
  while (head < bfsQueue.length) {
    const cur = bfsQueue[head++]
    for (const prev of reverseAdj.get(cur) ?? []) {
      if (!canReachEnd.has(prev)) {
        canReachEnd.add(prev)
        bfsQueue.push(prev)
      }
    }
  }

  // ── Step C：对每个环路 SCC 判断是否有有效出口 ─────────────
  for (const scc of cyclicSCCs) {
    // 出口条件：环内节点有出边指向「能到达 end 的节点」且该节点不在本 SCC 内
    const hasExit = relevantEdges.some(
      e => scc.has(e.from) && !scc.has(e.to) && canReachEnd.has(e.to)
    )

    if (!hasExit) {
      const cycleNodes = [...scc].join(', ')
      throw new Error(
        `workflow ${wid}: 流程图存在死循环（DAG 校验失败）。` +
        `环路节点：{ ${cycleNodes} }。` +
        `环路中没有任何出边能抵达 end 节点，流程将永远无法结束。` +
        `请确保环路中至少有一个 condition 节点的某条出边最终可达 end 节点。`
      )
    }
  }
}

export { validateDefinition }

/** 生成可读且低碰撞的工作流定义 ID。 */
export function createWorkflowId(workflowName?: string, now = new Date()): string {
  const date = now.toISOString().slice(2, 10).replaceAll('-', '')
  const slug = (workflowName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'workflow'

  return `wf_${slug}_${date}_${nanoid(8)}`
}

/** 根据工作流定义 ID 生成每次执行对应的实例 ID。 */
export function createWorkflowInstanceId(workflowId: string, now = new Date()): string {
  const date = now.toISOString().slice(2, 10).replaceAll('-', '')
  const slug = workflowId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'workflow'

  return `inst_${slug}_${date}_${nanoid(8)}`
}

// ── 执行器注册表 ──────────────────────────────────────────────

const startExecutor     = new StartExecutor()
const taskExecutor      = new TaskExecutor()
const reviewExecutor    = new ReviewExecutor()
const conditionExecutor = new ConditionExecutor()
const joinExecutor      = new JoinExecutor()
const endExecutor       = new EndExecutor()

// ── Scheduler 类 ──────────────────────────────────────────────

export type RevertOptions = {
  reason?: string
  revertedBy?: string
}

export type PauseResult = {
  instanceId: string
  status: 'paused'
  pausedStepIds: string[]
}

export type ResumeResult = {
  instanceId: string
  status: 'running'
  resumedStepIds: string[]
}

export type StartOptions = {
  beforeDispatch?: (instanceId: string) => Promise<void>
}

export class Scheduler {
  /** key: `${instanceId}:${stepId}:${executeSeq}` → resolve，供测试断言 */
  readonly _pendingResumes = new Map<string, (reason: CallbackWakeReason) => void>()

  /** 每个实例的有向图（内存中，重启后重建） */
  private graphs = new Map<string, Graph>()
  // 记录每个实例尚未返回的调度调用数量；并行分支各占一次，finally 中归还。
  // paused 只说明状态已切换，网络派发等旧异步调用仍可能收尾，升级前必须确认计数清空。
  private executions = new Map<string, number>()
  // 覆盖一次升级的校验、租约绑定、定义切换及外围同步，阻止同实例升级/恢复/终止交错。
  // 这是单 Scheduler 的进程内互斥位，不是分布式锁；同步失败的恢复限制另由数据库状态保证。
  private upgradesInProgress = new Set<string>()

  /** 供测试断言：获取实例的内存 graph（包含节点和边的当前状态） */
  _getGraph(instanceId: string): Graph | undefined {
    return this.graphs.get(instanceId)
  }

  constructor(private readonly deps: SchedulerDeps) {}

  // ── 公开接口 ───────────────────────────────────────────────

  /**
   * 注册工作流定义并启动新实例。
   *
   * beforeDispatch 在 instance 入库后、start 节点调度前执行，用于临时 agent lease 绑定这类启动闸门。
   */
  async start(
    definitionJson: WorkflowDefinitionJSON,
    options: StartOptions = {},
  ): Promise<string> {
    const graph = buildGraph(definitionJson)
    validateDefinition(definitionJson, graph)

    const instanceId = createWorkflowInstanceId(definitionJson.workflowId)
    const now = Date.now()

    this.deps.repo.upsertDefinition({
      workflow_id: definitionJson.workflowId,
      name:        definitionJson.name,
      definition:  JSON.stringify(definitionJson),
      created_by:  definitionJson.createdBy,
      template_id: null,
      created_at:  now,
      updated_at:  now,
    })

    this.deps.repo.createInstance({
      instance_id: instanceId,
      workflow_id: definitionJson.workflowId,
      status:      'running',
      created_by:  definitionJson.createdBy,
      created_at:  now,
      updated_at:  now,
    })

    // beforeDispatch 用于把临时 agent lease 绑定到刚创建的 instance；这一步完成前不能派发 start 节点。
    if (options.beforeDispatch) {
      try {
        await options.beforeDispatch(instanceId)
      } catch (err) {
        this.deps.repo.updateInstanceStatus(instanceId, 'failed')
        throw err
      }
    }

    const startStep = definitionJson.steps.find(s => s.type === 'start')!

    // 只写入 start 节点，其他节点按需写入
    this.deps.repo.resetStepForLoop(instanceId, startStep.id)

    this.graphs.set(instanceId, graph)

    console.log(`[scheduler] instance started: ${instanceId} (workflow: ${definitionJson.workflowId})`)

    const workflowProgressPath = this.deps.progress.initWorkflow(
      instanceId, definitionJson.name, definitionJson.steps.map(s => s.id)
    )


    this.dispatchStart(instanceId, definitionJson, graph, workflowProgressPath, now)
    return instanceId
  }

  /**
   * 崩溃恢复：恢复一个 running 实例。
   *
   * 引擎重启后恢复实例。重启时内存已清空，_pendingResumes 必然为空。
   *
   * 恢复逻辑：
   *   1. 先从 edge_states 恢复内存 graph 的真实边状态
   *   2. 恢复 pending/dispatched/running 活跃节点
   *   3. 只恢复“入边已满足”的 paused 节点，避免把 revert 暂停的旧执行线主动拉起
   *   4. 若无任何可恢复节点，说明实例已完成或数据异常，直接报错
   */
  async recoverRunningInstance(instanceId: string): Promise<void> {
    // 重启恢复同样遵守升级同步门禁，不能绕过人工 resume 的文件及同步检查。
    this.assertUpgradeSynced(instanceId)
    console.log(`[scheduler] resuming instance: ${instanceId}`)
    const instance = this.deps.repo.getInstance(instanceId)
    if (!instance) throw new Error(`resume: instance not found: ${instanceId}`)
    if (instance.status !== 'running') {
      throw new Error(`resume: instance ${instanceId} status is ${instance.status}, only running instance can be recovered`)
    }
    if ([...this._pendingResumes.keys()].some(k => k.startsWith(instanceId + ':'))) {
      throw new Error(`resume: unexpected pending callback for ${instanceId}, should use resolveCallback instead`)
    }

    const { definition, graph, workflowProgressPath, workflowStartedAt } = await this.loadInstance(instanceId)
    validateDefinition(definition, graph)

    // loadInstance 含 await，返回后再次检查实例，防止恢复期间暂停或切图后仍推进旧定义。
    const recoveredInstance = this.deps.repo.getInstance(instanceId)
    if (recoveredInstance?.status !== 'running' || recoveredInstance.workflow_id !== definition.workflowId) return

    registerReportSchedule(instanceId, definition, workflowStartedAt)

    // 取每个 step 的最新状态记录
    const allStates = this.deps.repo.getAllStepStates(instanceId)
    if (allStates.length === 0) {
      throw new Error(`resume: no step records found for instance ${instanceId}`)
    }

    // 恢复图边状态：只使用 edge_states 中持久化的边状态。
    // 必须在恢复活跃/paused 节点之前执行，否则 canExecute 无法判断 paused 是否已被新路径重新触达。
    this.restoreGraphEdges(graph, instanceId, allStates)

    // 找出所有处于活跃态的节点（可能有多个，并行场景）。
    // 升级允许移除从未到达的预建 pending；历史行保留，但不能再把它当作当前定义的任务恢复。
    const activeStates = allStates.filter(s =>
      (s.status === 'pending' || s.status === 'dispatched' || s.status === 'running') &&
      definition.steps.some(step => step.id === s.step_id)
    )
    const runnablePausedStates = this.findRunnablePausedStates(instanceId, definition, graph, allStates)

    if (activeStates.length === 0 && runnablePausedStates.length === 0) {
      // 所有 DB 记录都是终态（completed/failed）：
      // 可能是 join 节点卡住——前置节点都完成了但 join 从未被写入 DB。
      // 这里只使用 edge_states 恢复后的 graph 判断 join 入边，避免从 completed 节点粗略反推边状态。
      const blockedJoins = definition.steps.filter(s =>
        s.type === 'join' &&
        !this.deps.repo.getStepState(instanceId, s.id) &&
        canExecute(graph, s, undefined) === 'yes'
      )
      if (blockedJoins.length === 0) {
        throw new Error(`resume: no active step found for instance ${instanceId}, instance may have already completed`)
      }
      console.log(`[recovery] found ${blockedJoins.length} blocked join node(s) for ${instanceId}: ${blockedJoins.map(s => s.id).join(', ')}`)
      void this.scheduleAll(instanceId, blockedJoins.map(s => s.id), undefined, definition, graph, workflowProgressPath)
      return
    }

    // 并行恢复所有活跃节点（void：task/review 节点 resume 后等待 callback，scheduleFrom 不会立即返回）
    const activeTasks = activeStates.map(s => {
      const step = definition.steps.find(defStep => defStep.id === s.step_id)!
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      return this.scheduleFrom(instanceId, s.step_id, fromStepId, definition, graph, workflowProgressPath, true)
    })
    const pausedTasks = runnablePausedStates.map(s => {
      const step = definition.steps.find(defStep => defStep.id === s.step_id)!
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      return this.scheduleFrom(instanceId, s.step_id, fromStepId, definition, graph, workflowProgressPath)
    })
    void Promise.all([...activeTasks, ...pausedTasks])
  }

  /** 暂停整个工作流实例，并暂停所有当前活跃节点。 */
  async pause(instanceId: string): Promise<PauseResult> {
    const instance = this.deps.repo.getInstance(instanceId)
    if (!instance) throw new Error(`pause: instance not found: ${instanceId}`)
    if (instance.status !== 'running') {
      throw new Error(`pause: instance ${instanceId} status is ${instance.status}, only running instance can be paused`)
    }
    if (!this.deps.repo.pauseInstance(instanceId)) {
      throw new Error(`pause: instance ${instanceId} is no longer running`)
    }

    const { definition, graph, workflowProgressPath } = await this.loadInstance(instanceId)
    // 暂停 1：实例先进入 paused，阻止新调度；再恢复有效边事实，识别本轮真正的执行位置。
    const pauseStates = this.deps.repo.getAllStepStates(instanceId)
    this.restoreGraphEdges(graph, instanceId, pauseStates)
    const runtime = this.deps.repo.getWorkflowRuntime(instanceId) ?? { frontier: [], edgeCutoffs: {}, upgrades: [] }
    // 暂停 2：保存原节点 ID 和轮次。已派发/运行中的节点直接保留；pending 必须已具备执行资格。
    // revert 遗留的 paused 下游不能一律恢复；只有已有升级恢复点才直接保留其资格。
    runtime.frontier = pauseStates.filter(state => {
      if (state.status === 'dispatched' || state.status === 'running') return true
      if (state.status === 'paused') return this.isUpgradeFrontier(instanceId, state.step_id)
      if (state.status !== 'pending') return false
      if (this.isUpgradeFrontier(instanceId, state.step_id)) return true
      const step = definition.steps.find(item => item.id === state.step_id)
      if (!step) return false
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      if (!fromStepId && graph.inEdges(step.id).length && step.type !== 'join') return false
      return this.isUpgradeFrontier(instanceId, state.step_id) || canExecute(graph, step, fromStepId) === 'yes'
    }).map(state => ({ stepId: state.step_id, executeSeq: state.execute_seq }))
    // 暂停 3：先保存恢复位置，再暂停节点、唤醒 callback 等待者并发送暂停通知。
    // 旧异步调用是否真正退出由 executions 检查，而不把本方法返回等同于所有调用已结束。
    this.deps.repo.saveWorkflowRuntime(instanceId, runtime)
    unregisterReportSchedule(instanceId, definition)
    unregisterAllStepReminders(instanceId)
    const pausedStepIds: string[] = []
    const stepById = new Map(definition.steps.map(step => [step.id, step]))
    for (const state of this.deps.repo.getAllStepStates(instanceId)) {
      if (state.status !== 'dispatched' && state.status !== 'running') continue
      if (!this.deps.repo.pauseStep(instanceId, state.step_id)) continue
      pausedStepIds.push(state.step_id)
      unregisterStepReminder(instanceId, state.step_id)
      this.pausePendingCallback(instanceId, state.step_id)
      const step = stepById.get(state.step_id)
      if (step?.type !== 'task' && step?.type !== 'review') continue
      try {
        await this.notifyStepPausedOwner(instanceId, definition, graph, workflowProgressPath, step, {
          scene: 'workflow_pause',
        })
      } catch (err) {
        console.error(`[scheduler] failed to notify paused owner for ${instanceId}/${state.step_id}:`, err)
      }
    }
    return { instanceId, status: 'paused', pausedStepIds }
  }

  /** 用户主动恢复 paused 实例。 */
  async resumePaused(instanceId: string): Promise<ResumeResult> {
    // 恢复 1：升级操作尚在进行或外围同步未完成时，不允许把实例改回 running。
    if (this.isUpgrading(instanceId)) throw new Error('实例正在升级，请等待同步完成后再恢复')
    const instance = this.deps.repo.getInstance(instanceId)
    if (!instance) throw new Error(`resume: instance not found: ${instanceId}`)
    if (instance.status !== 'paused') {
      throw new Error(`resume: instance ${instanceId} status is ${instance.status}, only paused instance can be resumed`)
    }
    this.assertUpgradeSynced(instanceId)

    const { definition, graph, workflowProgressPath, workflowStartedAt } = await this.loadInstance(instanceId)
    validateDefinition(definition, graph)
    // 恢复 2：加载最新定义后再次检查，封住 await 期间另一请求开始升级的窗口。
    if (this.isUpgrading(instanceId) || this.deps.repo.getInstance(instanceId)?.workflow_id !== definition.workflowId) {
      throw new Error('实例正在升级或定义已变化，请同步完成后重新恢复')
    }
    this.assertUpgradeSynced(instanceId)
    if (!this.deps.repo.resumeInstance(instanceId)) {
      throw new Error(`resume: instance ${instanceId} is no longer paused`)
    }
    const allStates = this.deps.repo.getAllStepStates(instanceId)
    this.restoreGraphEdges(graph, instanceId, allStates)
    registerReportSchedule(instanceId, definition, workflowStartedAt)

    if (allStates.length === 0) {
      const startStep = definition.steps.find(step => step.type === 'start')!
      void this.scheduleFrom(instanceId, startStep.id, undefined, definition, graph, workflowProgressPath)
      return { instanceId, status: 'running', resumedStepIds: [] }
    }

    // 恢复 3：原轮次恢复点直接延续，不用新增前置否定已派发任务；其他节点仍走正常入边判定。
    const runnableStates = allStates.filter(state => {
      if (!['paused', 'pending', 'dispatched', 'running'].includes(state.status)) return false
      const step = definition.steps.find(item => item.id === state.step_id)
      if (!step) return false
      if (this.isUpgradeFrontier(instanceId, state.step_id)) return true
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      if (!fromStepId && graph.inEdges(step.id).length && step.type !== 'join') return false
      return canExecute(graph, step, fromStepId) === 'yes'
    })
    const knownStepIds = new Set(allStates.map(state => state.step_id))
    // 恢复 4：升级后不靠旧转移补派尚未留下节点记录的任务，新增工作由恢复点完成后沿新图触发。
    const unroutedSteps = definition.steps.filter(step => {
      if (this.deps.repo.getWorkflowRuntime(instanceId)?.upgrades.length) return false
      if (knownStepIds.has(step.id)) return false
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      try {
        return canExecute(graph, step, fromStepId) === 'yes'
      } catch {
        return false
      }
    })
    for (const state of runnableStates) {
      const step = definition.steps.find(item => item.id === state.step_id)!
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      void this.scheduleFrom(
        instanceId, state.step_id, fromStepId, definition, graph, workflowProgressPath,
        state.status === 'dispatched' || state.status === 'running', 'workflow_resume',
      )
    }
    for (const step of unroutedSteps) {
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      void this.scheduleFrom(instanceId, step.id, fromStepId, definition, graph, workflowProgressPath)
    }

    return {
      instanceId,
      status: 'running',
      resumedStepIds: runnableStates
        .filter(state => state.status !== 'pending')
        .map(state => state.step_id)
    }
  }

  /**
   * 外部触发回调（callback.ts 调用）。
   *
   * 这里按 latest execute_seq 定位等待者。若同一节点已经被 revert 开启新轮次，
   * 旧轮次 executor 不会被新轮次 callback 唤醒；executor 侧还会再做 DB 二次校验。
   */
  resolveCallback(instanceId: string, stepId: string): void {
    const state = this.deps.repo.getStepState(instanceId, stepId)
    if (!state) throw new Error(`resolveCallback: step state not found for ${instanceId}/${stepId}`)

    // callback 只唤醒当前 latest execute_seq 的等待者，避免同一节点 revert 后新旧轮次快速切换时串线。
    const key = this.callbackKey(instanceId, stepId, state.execute_seq)
    const resolve = this._pendingResumes.get(key)
    if (resolve) {
      console.log(`[scheduler] callback resolved: ${instanceId}/${stepId}`)
      this._pendingResumes.delete(key)
      resolve('completed')
    } else {
      throw new Error(`resolveCallback: no pending callback found for ${instanceId}/${stepId}`)
    }
  }

  /**
   * 用户触发 revert：回到已到达且当前不活跃的节点，并从该节点重新推进。
   *
   * 关键语义：
   * - 目标节点必须历史上实际到达过，但当前不能是 dispatched/running/paused；
   * - 目标下游仍在 dispatched/running 的旧任务会被 pause，避免旧执行线继续推进；
   * - 历史结果不删除，目标节点通过 resetStepForLoop 新增一轮 pending 后重新调度。
   */
  async revert(instanceId: string, targetStepId: string, options: RevertOptions = {}): Promise<void> {
    console.log(`[scheduler] reverting instance: ${instanceId} -> ${targetStepId}`)
    const instance = this.deps.repo.getInstance(instanceId)
    if (!instance) throw new Error(`revert: instance not found: ${instanceId}`)
    if (instance.status !== 'running') {
      throw new Error(`revert: instance ${instanceId} status is ${instance.status}, only running instance can be reverted`)
    }

    const { definition, graph, workflowProgressPath } = await this.loadInstance(instanceId)
    validateDefinition(definition, graph)

    // target 节点范围：必须存在于定义中，且至少经历过 paused/dispatched/running/completed/failed。
    // 单纯 pending 只是调度预创建，不算“已到达”。
    if (!definition.steps.some(s => s.id === targetStepId)) {
      throw new Error(`revert: target step not found: ${targetStepId}`)
    }
    if (!this.deps.repo.hasReachedStep(instanceId, targetStepId)) {
      throw new Error(`revert: target step has not been reached: ${instanceId}/${targetStepId}`)
    }

    // 不能 revert 到当前仍活跃或已暂停的目标节点；这些状态应先由当前执行自然推进，
    // 或等待流程重新调度 paused 节点。revert 只负责回到稳定历史点。
    const targetState = this.deps.repo.getStepState(instanceId, targetStepId)
    if (targetState?.status === 'dispatched' || targetState?.status === 'running' || targetState?.status === 'paused') {
      throw new Error(`revert: target step ${targetStepId} is ${targetState.status}, cannot revert to active or paused step`)
    }
    // 升级后人工回退先补回目标路径所需群成员，保证接下来的重新派发有可用沟通群。
    const upgradeRuntime = this.deps.repo.getWorkflowRuntime(instanceId)
    if (upgradeRuntime?.upgrades.length) await syncUpgradeGroups(instanceId, definition, definition, upgradeRuntime, [targetStepId])

    // 只暂停目标下游的当前活跃节点。已 completed/failed 的历史结果保留；
    // 未来新执行流再次走到这些节点时，再由 resetNextNode 开新执行轮次。
    const pausedStepIds: string[] = []
    const downstreamIds = this.collectReachableDownstream(graph, targetStepId)
    const stepById = new Map(definition.steps.map(step => [step.id, step]))
    for (const state of this.deps.repo.getAllStepStates(instanceId)) {
      if (!downstreamIds.has(state.step_id)) continue
      if (state.status !== 'dispatched' && state.status !== 'running') continue
      if (!this.deps.repo.pauseStep(instanceId, state.step_id)) continue
      pausedStepIds.push(state.step_id)
      unregisterStepReminder(instanceId, state.step_id)
      this.pausePendingCallback(instanceId, state.step_id)
      const step = stepById.get(state.step_id)
      if (step?.type === 'task' || step?.type === 'review') {
        await this.notifyStepPausedOwner(instanceId, definition, graph, workflowProgressPath, step, {
          scene: 'revert', targetStepId, reason: options.reason, revertedBy: options.revertedBy,
        })
      }
    }

    this.deps.repo.resetStepForLoop(instanceId, targetStepId)
    const runtime = this.deps.repo.getWorkflowRuntime(instanceId)
    if (runtime?.upgrades.length) {
      // 目标节点已开新轮次：移除旧下游恢复资格，改为从回退目标继续，历史结果不清空。
      // 下游已结束轮次的旧边也需隔离，避免之后暂停/重启重新激活已被回退的路径。
      runtime.frontier = runtime.frontier.filter(point => point.stepId !== targetStepId && !downstreamIds.has(point.stepId))
      runtime.frontier.push({ stepId: targetStepId, executeSeq: this.deps.repo.getStepState(instanceId, targetStepId)!.execute_seq })
      for (const state of this.deps.repo.getAllStepStates(instanceId)) {
        if (downstreamIds.has(state.step_id) && (state.status === 'completed' || state.status === 'failed')) runtime.edgeCutoffs[state.step_id] = state.execute_seq
      }
      this.deps.repo.saveWorkflowRuntime(instanceId, runtime)
    }
    this.restoreGraphEdges(graph, instanceId, this.deps.repo.getAllStepStates(instanceId))

    console.log(`[scheduler] reverted ${instanceId} to ${targetStepId}; paused downstream: ${pausedStepIds.join(', ') || '(none)'}`)
    const fromStepId = this.isUpgradeFrontier(instanceId, targetStepId) ? undefined : this.findRevertTriggerStepId(graph, targetStepId)
    void this.scheduleFrom(
      instanceId,
      targetStepId,
      fromStepId,
      definition,
      graph,
      workflowProgressPath,
      false,
      'revert',
      options,
    )
  }

  // ── 私有调度逻辑 ───────────────────────────────────────────

  private dispatchStart(
    instanceId: string,
    definition: WorkflowDefinitionJSON,
    graph: Graph,
    workflowProgressPath: string,
    workflowStartedAt: number,
  ): void {
    if (!this.isInstanceRunning(instanceId)) {
      console.log(`[scheduler] ${instanceId} is no longer running before initial dispatch, stop scheduling`)
      return
    }

    const startStep = definition.steps.find(s => s.type === 'start')!
    registerReportSchedule(instanceId, definition, workflowStartedAt)
    void this.scheduleFrom(instanceId, startStep.id, undefined, definition, graph, workflowProgressPath)
  }

  /** 并行调度多个节点 */
  private scheduleAll(
    instanceId: string,
    stepIds: string[],
    fromStepId: string | undefined,
    definition: WorkflowDefinitionJSON,
    graph: Graph,
    workflowProgressPath: string,
    isResume = false,
  ): Promise<void[]> {
    return Promise.all(
      stepIds.map(id => this.scheduleFrom(instanceId, id, fromStepId, definition, graph, workflowProgressPath, isResume))
    )
  }

  /**
   * 核心调度循环：从 stepId 开始递归推进。
   *
   * revert 入口也走同一套入边检查；调用方需要传入一个可触发目标节点的 fromStepId。
   */
  private async scheduleFrom(...args: Parameters<Scheduler['runStep']>): Promise<void> {
    // 覆盖完整的异步节点执行（包括等待回调与通知收尾），不能只统计进入 executeStep 的瞬间。
    const instanceId = args[0]
    this.executions.set(instanceId, (this.executions.get(instanceId) ?? 0) + 1)
    try {
      await this.runStep(...args)
    } finally {
      const remaining = (this.executions.get(instanceId) ?? 1) - 1
      if (remaining) this.executions.set(instanceId, remaining)
      else this.executions.delete(instanceId)
    }
  }

  private async runStep(
    instanceId: string,
    stepId: string,
    fromStepId: string | undefined,
    definition: WorkflowDefinitionJSON,
    graph: Graph,
    workflowProgressPath: string,
    isResume = false,
    // revert 下游 paused 节点由普通递归调度重新触达，当前依赖此默认值恢复回退文案；
    // workflow resume 入口必须显式传入 workflow_resume，普通 dispatch/resume 消息不会读取该字段。
    // TODO: 将暂停来源持久化到节点状态，调度 paused 节点时读取来源，移除通用调度方法的业务默认值。
    continueScene: ContinueScene = 'revert',
    revertOptions?: RevertOptions,
  ): Promise<void> {
    const stepMap = new Map(definition.steps.map(s => [s.id, s]))
    const step = stepMap.get(stepId)
    if (!step) throw new Error(`scheduleFrom: step not found: ${stepId}`)

    if (!this.isInstanceRunning(instanceId)) {
      console.log(`[scheduler] ${instanceId}/${stepId} ignored because instance is no longer running`)
      return
    }

    // ── 1. 检查入边，判断节点是否可执行 ──────────────────────
    // recoverRunningInstance() 会先用 edge_states 恢复 graph，因此 crash resume 和普通调度都应走同一套入边判断。
    if (this.deps.repo.getInstance(instanceId)?.workflow_id !== definition.workflowId) return
    // 同轮延续只豁免当前任务的新前置检查；任务完成后的出边传播仍使用新 graph。
    const canExec = this.isUpgradeFrontier(instanceId, stepId) ? 'yes' : canExecute(graph, step, fromStepId)

    if (canExec === 'no') {
      // 依赖未满足，跳出（等待另一并行链完成后触发）
      console.log(`[scheduler] ${instanceId}/${stepId} waiting for deps`)
      return
    }

    if (canExec === 'skipped') {
      // 节点被跳过：DB 不写入，只更新内存图出边状态，对所有 next 节点继续传播。
      // 终止条件：节点在 DB 已有记录（说明是已走到的节点），不能被 skipped 传播覆盖。
      const state = this.deps.repo.getStepState(instanceId, stepId)
      if (state) return  // 已走到的节点，终止 skipped 传播
      const nextIds: string[] = []
      for (const e of graph.outEdges(stepId)) {
        if (e.status === 'skipped') continue  // 已传播过，跳过防止循环
        this.setEdgeStatus(instanceId, e, 'skipped', 0)
        nextIds.push(e.to)
      }
      if (nextIds.length > 0) {
        void this.scheduleAll(instanceId, nextIds, stepId, definition, graph, workflowProgressPath)
      }
      return
    }

    // canExec === 'yes'
    // ── 2. 按需写入节点记录，检查节点当前状态 ────────────────
    // 确保节点在 DB 有记录（首次到达写入 seq=0，幂等靠 getStepState 判断）
    if (!this.deps.repo.getStepState(instanceId, stepId)) {
      this.deps.repo.resetStepForLoop(instanceId, stepId)
    }
    const state = this.deps.repo.getStepState(instanceId, stepId)
    if (!state) throw new Error(`scheduleFrom: step state not found: ${instanceId}/${stepId}`)

    if (isResume) {
      // 崩溃恢复只恢复系统已经入队或正在执行的节点。
      // paused 是显式 pause/revert 产生的被动可调度状态，不走 resumeStep；
      // 若 edge_states 证明它已被新路径重新触达，recoverRunningInstance() 会用普通调度路径恢复它。
      if (state.status !== 'pending' && state.status !== 'dispatched' && state.status !== 'running') {
        throw new Error(`scheduleFrom: unexpected state '${state.status}' when canExec=yes (resume) for ${instanceId}/${stepId}`)
      }
    } else {
      // paused 与 pending 一样可被调度；区别是 paused 来自旧任务 pause，可重新进入 dispatched/running。
      if (state.status !== 'pending' && state.status !== 'paused') {
        throw new Error(`scheduleFrom: unexpected state '${state.status}' when canExec=yes for ${instanceId}/${stepId}`)
      }
    }

    // ── 3. 执行节点 ───────────────────────────────────────────
    const ctx = await this.buildContext(
      instanceId,
      definition,
      graph,
      workflowProgressPath,
      step,
      continueScene,
      revertOptions,
    )
    if (!this.isInstanceRunning(instanceId)) {
      console.log(`[scheduler] ${instanceId}/${stepId} stopped before execute because instance is no longer running`)
      return
    }
    if (this.deps.repo.getInstance(instanceId)?.workflow_id !== definition.workflowId) return

    try {
      const result = await (isResume ? this.resumeStep(step, ctx) : this.executeStep(step, ctx))
      if (this.deps.repo.getInstance(instanceId)?.workflow_id !== definition.workflowId) return
      if (result.kind !== 'end' && !this.isInstanceRunning(instanceId)) {
        const status = this.deps.repo.getInstance(instanceId)?.status
        if (status !== 'paused') {
          console.log(`[scheduler] ${instanceId}/${stepId} completed after instance ended, stop downstream scheduling`)
          return
        }
        console.log(`[scheduler] ${instanceId}/${stepId} returned while paused, persist result without running downstream`)
      }

      if (result.kind === 'end') {
        const workflowStatus = step.type === 'end' && (step as EndStep).status === 'failed' ? 'failed' : 'completed'
        await notifyWorkflowEndedOwners({ instanceId, definition, status: workflowStatus, selfName: this.deps.getSelfName(), sendDirect: this.deps.sendDirect })
        unregisterReportSchedule(instanceId, definition)
        unregisterAllStepReminders(instanceId)
        await sendWorkflowEndReport(instanceId, definition)
        // 先清理沟通群，再回收临时 agent；租约释放会删除临时群路由映射。
        await handleWorkflowEndedAutoGroups(instanceId)
        // end 节点已经写入实例终态，临时 agent 回收失败不能影响工作流完成结果。
        const releaseReason = workflowStatus === 'failed'
          ? 'workflow_failed'
          : 'workflow_completed'
        await this.releaseTemporaryAgents(instanceId, releaseReason, definition)
        return
      }

      if (result.kind === 'dispatched_by_other') {
        console.log(`[scheduler] ${instanceId}/${stepId} dispatched_by_other, skipping`)
        return
      }

      if (result.kind === 'condition_loop') {
        // condition 回跳：设置出边状态，重置所有回跳目标节点，调度所有 condition 出边目标
        this.setConditionEdges(instanceId, graph, stepId, result.gotoStepIds)
        const condTargets = graph.outEdges(stepId)
          .filter(e => e.kind === 'condition')
          .map(e => e.to)
        for (const id of result.gotoStepIds) this.resetNextNode(instanceId, id, result.injectInput)
        void this.scheduleAll(instanceId, condTargets, stepId, definition, graph, workflowProgressPath)
        return
      }

      if (result.kind === 'condition_forward') {
        // condition 向前跳转：设置出边状态，重置所有命中分支目标节点，调度所有 condition 出边目标
        this.setConditionEdges(instanceId, graph, stepId, result.gotoStepIds)
        const condTargets = graph.outEdges(stepId)
          .filter(e => e.kind === 'condition')
          .map(e => e.to)
        for (const id of result.gotoStepIds) this.resetNextNode(instanceId, id, result.injectInput)
        void this.scheduleAll(instanceId, condTargets, stepId, definition, graph, workflowProgressPath)
        return
      }

      // kind === 'completed'：正常完成——normal 出边 passed，error 出边 skipped
      const nextStepIds: string[] = []
      for (const e of graph.outEdges(stepId)) {
        if (e.kind === 'normal') {
          this.setEdgeStatus(instanceId, e, 'passed')
          nextStepIds.push(e.to)
        }
        if (e.kind === 'error') this.setEdgeStatus(instanceId, e, 'skipped')
      }
      for (const id of nextStepIds) this.resetNextNode(instanceId, id)
      void this.scheduleAll(instanceId, nextStepIds, stepId, definition, graph, workflowProgressPath)

    } catch (err) {
      if (this.deps.repo.getInstance(instanceId)?.workflow_id !== definition.workflowId) return
      console.error(`[scheduler] error at ${instanceId}/${stepId}:`, err)
      this.deps.repo.updateStepStatus(instanceId, stepId, 'failed')
      this.deps.progress.updateWorkflow(workflowProgressPath, stepId, '失败')

      if (step.onError) {
        // 走异常边：置 passed，重置目标节点，调度
        const errorEdge = graph.outEdges(stepId).find(e => e.kind === 'error' && e.to === step.onError)
        if (errorEdge) this.setEdgeStatus(instanceId, errorEdge, 'passed')
        this.resetNextNode(instanceId, step.onError)
        void this.scheduleFrom(instanceId, step.onError, stepId, definition, graph, workflowProgressPath)
      } else {
        this.deps.repo.updateInstanceStatus(instanceId, 'failed')
        await notifyWorkflowEndedOwners({ instanceId, definition, status: 'failed', selfName: this.deps.getSelfName(), sendDirect: this.deps.sendDirect })
        unregisterReportSchedule(instanceId, definition)
        unregisterAllStepReminders(instanceId)
        await sendWorkflowEndReport(instanceId, definition)
        await ctx.send(
          definition.createdBy,
          buildWorkflowErrorMessage({ name: definition.name, instanceId, stepId, stepName: step.name, error: err, selfName: this.deps.getSelfName() })
        )
        await handleWorkflowEndedAutoGroups(instanceId)
        await this.releaseTemporaryAgents(instanceId, 'workflow_failed', definition)
      }
    }
  }

  private isInstanceRunning(instanceId: string): boolean {
    return this.deps.repo.getInstance(instanceId)?.status === 'running'
  }

  /** 分发到对应 Executor（正常执行） */
  private executeStep(step: WorkflowStep, ctx: ExecutorContext) {
    switch (step.type) {
      case 'start':     return startExecutor.execute(step as StartStep, ctx)
      case 'task':      return taskExecutor.execute(step as TaskStep, ctx)
      case 'review':    return reviewExecutor.execute(step as ReviewStep, ctx)
      case 'condition': return conditionExecutor.execute(step as ConditionStep, ctx)
      case 'join':      return joinExecutor.execute(step as JoinStep, ctx)
      case 'end':       return endExecutor.execute(step as EndStep, ctx)
      default:          throw new Error(`未知节点类型: ${(step as WorkflowStep).type}`)
    }
  }

  /** 分发到对应 Executor（重启恢复） */
  private resumeStep(step: WorkflowStep, ctx: ExecutorContext) {
    switch (step.type) {
      case 'start':     return startExecutor.resume(step as StartStep, ctx)
      case 'task':      return taskExecutor.resume(step as TaskStep, ctx)
      case 'review':    return reviewExecutor.resume(step as ReviewStep, ctx)
      case 'condition': return conditionExecutor.resume(step as ConditionStep, ctx)
      case 'join':      return joinExecutor.resume(step as JoinStep, ctx)
      case 'end':       return endExecutor.resume(step as EndStep, ctx)
      default:          throw new Error(`未知节点类型: ${(step as WorkflowStep).type}`)
    }
  }

  /** 构建 ExecutorContext */
  private async buildContext(
    instanceId: string,
    definition: WorkflowDefinitionJSON,
    graph: Graph,
    workflowProgressPath: string,
    step: WorkflowStep,
    continueScene: ContinueScene = 'revert',
    revertOptions?: RevertOptions,
  ): Promise<ExecutorContext> {
    // 提前解析本节点实际使用的群 ID，用于消息文案（"在群里" vs "私聊"）
    let resolvedGroupId: string | undefined = typeof definition.groupId === 'string' ? definition.groupId : undefined

    if (!resolvedGroupId && definition.groupId === true) {
      try {
        resolvedGroupId = await ensureWorkflowAutoGroup({ instanceId, definition })
      } catch (err) {
        console.warn(`[scheduler] ensureWorkflowAutoGroup failed, fallback to direct/per-step: ${err}`)
        resolvedGroupId = undefined
      }
    }

    if (!resolvedGroupId && definition.groupId !== true && (step.type === 'task' || step.type === 'review')) {
      try {
        resolvedGroupId = await ensureAutoGroup({
          instanceId,
          stepId:          step.id,
          workflowName:    definition.name,
          stepName:        step.name,
          ownerId:         (step as TaskStep | ReviewStep).owner,
          createdBy:       definition.createdBy,
          requirementFrom: definition.requirementFrom,
        })
      } catch (err) {
        console.warn(`[scheduler] ensureAutoGroup failed, fallback to direct: ${err}`)
        resolvedGroupId = undefined
      }
    }

    // 仅为同轮 task/review 构造派发时的上游输入视图，避免插入新前置后丢掉原交付资料。
    // 实际调度仍持有新图；连续升级取最早包含该节点该轮次的记录，以保持原始输入来源。
    let inputGraph = graph
    if ((step.type === 'task' || step.type === 'review') && this.isUpgradeFrontier(instanceId, step.id)) {
      const state = this.deps.repo.getStepState(instanceId, step.id)!
      const original = this.deps.repo.getWorkflowRuntime(instanceId)?.upgrades.find(upgrade =>
        upgrade.frontier.some(point => point.stepId === step.id && point.executeSeq === state.execute_seq))
      const row = original && this.deps.repo.getDefinition(original.from)
      if (row) {
        inputGraph = buildGraph(JSON.parse(row.definition))
        for (const fact of this.deps.repo.getLatestEdgeStates(instanceId)) {
          const edge = inputGraph.edges.find(item => item.from === fact.from_step_id && item.to === fact.to_step_id && item.kind === fact.kind && (item.branch ?? null) === fact.branch)
          if (edge) edge.status = fact.status
        }
      }
    }

    return {
      instanceId,
      workflowProgressPath,
      definition,
      graph: inputGraph,
      repo:       this.deps.repo,
      send: async (to, content) => {
        if (resolvedGroupId) {
          return this.deps.sendGroup(resolvedGroupId, `@${to} ${content}`)
        }
        return this.deps.sendDirect(to, content)
      },
      resolvedGroupId,
      workflowStartedAt: this.deps.repo.getInstance(instanceId)?.created_at ?? Date.now(),
      selfName: this.deps.getSelfName(),
      getUserKind: this.deps.getUserKind ?? (async () => 'unknown'),
      continueScene,
      revertOptions,
      progress:   this.deps.progress,
      waitForCallback: (stepId, executeSeq) => new Promise(resolve => {
        // 派发 await 返回时可能已经暂停或切图；此时立即退出旧等待链，不重新注册遗留 callback。
        if (!this.isInstanceRunning(instanceId) || this.deps.repo.getInstance(instanceId)?.workflow_id !== definition.workflowId) {
          resolve('paused')
          return
        }
        // executeSeq 是等待 key 的一部分，避免同一节点旧执行轮次被新轮次 callback 误唤醒。
        this._pendingResumes.set(this.callbackKey(instanceId, stepId, executeSeq), resolve)
      }),
      workflowReportPath: workflowReportPath(instanceId),
      stepReportPath:     (stepId) => stepReportPath(instanceId, stepId),
    }
  }

  /**
   * 设置 condition 节点的出边状态：
   * 命中的分支边 → passed，其余 → skipped。
   *
   * condition 的 yes/no 不能从节点 completed 状态反推，必须在判断结果产生时同时持久化。
   */
  private setConditionEdges(instanceId: string, graph: Graph, conditionStepId: string, matchedGotos: string[]): void {
    const matched = new Set(matchedGotos)
    for (const e of graph.outEdges(conditionStepId).filter(e => e.kind === 'condition')) {
      this.setEdgeStatus(instanceId, e, matched.has(e.to) ? 'passed' : 'skipped')
    }
  }

  /**
   * 调度前按需重置目标节点 DB 状态。
   *
   * pending：已经准备好执行，无需新增轮次。
   * paused：旧活跃任务被暂停，等待流程重新调度，也无需新增轮次。
   * 其他已到达状态：说明旧结果已稳定，重新调度前新增 execute_seq，保留历史。
   */
  private resetNextNode(
    instanceId: string,
    stepId: string,
    injectInput: Record<string, string> = {},
  ): void {
    const state = this.deps.repo.getStepState(instanceId, stepId)
    if (!state || state.status === 'pending' || state.status === 'paused') return
    this.deps.repo.resetStepForLoop(instanceId, stepId, injectInput)
  }

  /**
   * 用 paused 原因唤醒正在等待外部回调的 executor。
   *
   * 不能直接丢弃 callback，也不能用 completed 唤醒；executor 需要收到 paused
   * 后主动退出，避免继续读取旧 output、更新 progress 或推进下游。
   */
  private pausePendingCallback(instanceId: string, stepId: string): void {
    // pause 是按节点语义生效的，需要清理该 step 的所有等待轮次，确保旧协程不会悬挂或继续推进。
    const prefix = `${instanceId}:${stepId}:`
    for (const [key, resolve] of [...this._pendingResumes.entries()]) {
      if (!key.startsWith(prefix)) continue
      this._pendingResumes.delete(key)
      resolve('paused')
    }
  }

  private callbackKey(instanceId: string, stepId: string, executeSeq: number): string {
    return `${instanceId}:${stepId}:${executeSeq}`
  }

  /**
   * 同步更新内存边状态和 DB 边状态事实。
   *
   * from_execute_seq 取自 from 节点当前 latest 轮次；这样 revert/loop 后同一条边的旧状态会保留为历史，
   * 但恢复 graph 时只会读取 from 节点最新轮次对应的边状态。
   */
  private setEdgeStatus(instanceId: string, edge: Edge, status: Edge['status'], fallbackExecuteSeq?: number): void {
    edge.status = status
    const fromState = this.deps.repo.getStepState(instanceId, edge.from)
    const fromExecuteSeq = fromState?.execute_seq ?? fallbackExecuteSeq
    if (fromExecuteSeq === undefined) return
    this.deps.repo.upsertEdgeState({
      instance_id:      instanceId,
      from_step_id:     edge.from,
      to_step_id:       edge.to,
      from_execute_seq: fromExecuteSeq,
      kind:             edge.kind,
      branch:           edge.branch ?? null,
      status,
      updated_at:       Date.now(),
    })
  }

  private async notifyStepPausedOwner(
    instanceId: string,
    definition: WorkflowDefinitionJSON,
    graph: Graph,
    workflowProgressPath: string,
    step: TaskStep | ReviewStep,
    options: RevertOptions & { scene: 'workflow_pause' | 'revert'; targetStepId?: string },
  ): Promise<void> {
    const ctx = await this.buildContext(instanceId, definition, graph, workflowProgressPath, step)
    await ctx.send(step.owner, buildStepPausedNotice({
      instanceId,
      scene: options.scene,
      targetStepId: options.targetStepId,
      step,
      reason: options.reason,
      revertedBy: options.revertedBy,
      selfName: this.deps.getSelfName(),
    }))
  }

  /**
   * 释放当前 workflow instance 绑定的临时 agent。
   *
   * 工作流终态已经写入数据库后才调用本函数；释放失败只记录并通知 createdBy，不改变实例终态。
   */
  private async releaseTemporaryAgents(instanceId: string, reason: string, definition: WorkflowDefinitionJSON): Promise<void> {
    try {
      await this.deps.lifecycle?.releaseByWorkflow?.(instanceId, reason)
    } catch (err) {
      console.error(`[scheduler] failed to release temporary agents for ${instanceId}:`, err)
      try {
        await this.deps.sendDirect(
          definition.createdBy,
          `工作流实例 ${instanceId} 已结束，但临时 agent 自动回收失败，请管理员手动处理。错误：${err instanceof Error ? err.message : String(err)}`
        )
      } catch (notifyErr) {
        console.error(`[scheduler] failed to notify ${definition.createdBy} about temporary agent cleanup:`, notifyErr)
      }
    }
  }

  /**
   * 收集 target 的所有可达下游节点。
   *
   * revert 只暂停目标下游的活跃节点，不影响不依赖 target 的并行分支。
   */
  private collectReachableDownstream(graph: Graph, stepId: string): Set<string> {
    const result = new Set<string>()
    const queue = graph.outEdges(stepId).map(e => e.to)
    while (queue.length > 0) {
      const id = queue.shift()!
      if (result.has(id)) continue
      result.add(id)
      for (const e of graph.outEdges(id)) queue.push(e.to)
    }
    return result
  }

  /**
   * 为 revert 目标选择一个普通调度所需的触发来源。
   *
   * 普通节点的 canExecute 需要 fromStepId 来定位触发入边；revert 不绕过这个检查，
   * 因此这里只选择已恢复为 passed 的入边来源。start 无入边返回 undefined；
   * join 节点忽略 fromStepId，也返回 undefined。
   */
  private findRevertTriggerStepId(graph: Graph, stepId: string): string | undefined {
    const inEdges = graph.inEdges(stepId)
    if (inEdges.length === 0) return undefined

    const passedEdge = inEdges.find(e => e.status === 'passed')
    if (passedEdge) return passedEdge.from

    throw new Error(`revert: target step ${stepId} dependencies are not satisfied`)
  }

  /**
   * 找出崩溃恢复时可以安全拉起的 paused 节点。
   *
   * paused 不能无条件参与 resume；只有 edge_states 恢复出的入边已经满足，
   * 才说明新执行路径在崩溃前确实重新触达了该节点。
   */
  private findRunnablePausedStates(
    instanceId: string,
    definition: WorkflowDefinitionJSON,
    graph: Graph,
    states: Array<{ step_id: string; status: string }>,
  ): Array<{ step_id: string; status: string }> {
    const stepMap = new Map(definition.steps.map(s => [s.id, s]))
    return states.filter(s => {
      if (s.status !== 'paused') return false
      if (this.isUpgradeFrontier(instanceId, s.step_id)) return true
      const step = stepMap.get(s.step_id)
      if (!step) return false
      const fromStepId = this.findSatisfiedTriggerStepId(graph, step)
      try {
        return canExecute(graph, step, fromStepId) === 'yes'
      } catch {
        return false
      }
    })
  }

  /**
   * 普通节点的 canExecute 需要一个触发入边来源。
   * join 会扫描所有入边，因此不需要 fromStepId；其他节点选择任一 passed 入边作为触发来源。
   */
  private findSatisfiedTriggerStepId(graph: Graph, step: WorkflowStep): string | undefined {
    const inEdges = graph.inEdges(step.id)
    if (inEdges.length === 0 || step.type === 'join') return undefined
    return inEdges.find(e => e.status === 'passed')?.from
  }

  /**
   * 根据 DB 当前状态重建内存 graph 边状态。
   *
   * 只使用 edge_states，能精确恢复 condition yes/no、normal、error 边。
   * 没有持久化记录的边保持 unreach，避免从 completed 节点粗略反推出错误分支。
   */
  private restoreGraphEdges(graph: Graph, instanceId: string, _states: Array<{ step_id: string; status: string }>): void {
    for (const e of graph.edges) e.status = 'unreach'
    const edgeStates = this.deps.repo.getLatestEdgeStates(instanceId)
    const cutoffs = this.deps.repo.getWorkflowRuntime(instanceId)?.edgeCutoffs
    for (const state of edgeStates) {
      // 不删除历史，只过滤升级/回退前已结束来源的旧轮次；来源再次执行后的更大轮次仍能恢复。
      const cutoff = cutoffs?.[state.from_step_id]
      if (cutoff !== undefined && state.from_execute_seq <= cutoff) continue
      const edge = graph.edges.find(e =>
        e.from === state.from_step_id &&
        e.to === state.to_step_id &&
        e.kind === state.kind &&
        (e.branch ?? null) === state.branch
      )
      if (edge) edge.status = state.status
    }
  }

  /** 加载实例元数据（重建图 + progress path） */
  private async loadInstance(instanceId: string): Promise<{
    definition: WorkflowDefinitionJSON
    graph: Graph
    workflowProgressPath: string
    workflowStartedAt: number
  }> {
    const instance = this.deps.repo.getInstance(instanceId)
    if (!instance) throw new Error(`loadInstance: instance not found: ${instanceId}`)

    const defRow = this.deps.repo.getDefinition(instance.workflow_id)
    if (!defRow) throw new Error(`loadInstance: definition not found: ${instance.workflow_id}`)

    const definition: WorkflowDefinitionJSON = JSON.parse(defRow.definition)

    let graph = this.graphs.get(instanceId)
    if (!graph) {
      graph = buildGraph(definition)
      this.graphs.set(instanceId, graph)
    }

    const workflowProgressPath = this.deps.progress.initWorkflow(
      instanceId, definition.name, definition.steps.map(s => s.id)
    )

    return { definition, graph, workflowProgressPath, workflowStartedAt: instance.created_at }
  }

  invalidateGraph(instanceId: string): void {
    // 定义切换成功后必须清缓存；否则 loadInstance 会把新定义与旧 graph 错配。
    this.graphs.delete(instanceId)
  }

  assertPausedSettled(instanceId: string): void {
    // 只拒绝尚在收尾的升级请求，不阻塞等待，也不主动取消已经发送给 Agent 的任务。
    if (this.executions.has(instanceId)) throw new Error('暂停中的旧调度仍在收尾，请稍后重试升级')
  }

  isUpgrading(instanceId: string): boolean {
    return this.upgradesInProgress.has(instanceId)
  }

  beginUpgrade(instanceId: string): void {
    // 同步检查并占位，调用方必须在第一个 await 前调用，且用 finally 配对释放。
    if (this.isUpgrading(instanceId)) throw new Error('该实例正在升级，请稍后重试')
    this.upgradesInProgress.add(instanceId)
  }

  endUpgrade(instanceId: string): void {
    this.upgradesInProgress.delete(instanceId)
  }

  private assertUpgradeSynced(instanceId: string): void {
    // 先检查持久化同步结果，再检查必要文件；两者均满足才能恢复，重启后规则不变。
    const upgrade = this.deps.repo.getWorkflowRuntime(instanceId)?.upgrades.at(-1)
    if (upgrade && !upgrade.synced) throw new Error('升级同步未完成，请重试 workflow_upgrade 后再恢复')
    if (upgrade && this.deps.progress.isUpgradeReady) {
      const row = this.deps.repo.getDefinition(upgrade.to)
      if (!row || !this.deps.progress.isUpgradeReady(instanceId, JSON.parse(row.definition), upgrade.id)) throw new Error('升级进度文件未就绪，请重试 workflow_upgrade 后再恢复')
    }
  }

  private isUpgradeFrontier(instanceId: string, stepId: string): boolean {
    // 同时匹配节点和轮次，且只接受未结束状态；未来循环新轮次不能继承本次豁免资格。
    const runtime = this.deps.repo.getWorkflowRuntime(instanceId)
    if (!runtime?.upgrades.length) return false
    const state = this.deps.repo.getStepState(instanceId, stepId)
    return !!state && ['pending', 'paused', 'dispatched', 'running'].includes(state.status)
      && runtime.frontier.some(point => point.stepId === stepId && point.executeSeq === state.execute_seq)
  }
}

// ── 默认实例（生产用） ─────────────────────────────────────────

export const scheduler = new Scheduler(defaultDeps)
