/**
 * 节点级定时提醒服务
 *
 * 职责：按节点的 reminder.intervalMinutes 注册定时任务，到点向 owner 发送进展提醒。
 * 提醒消息内容和发送渠道与初次派发保持一致（携带完整上下文，走群聊或私聊）。
 */

import type { WorkflowDefinitionJSON, TaskStep, ReviewStep } from '../db/schema.js'
import { DEFAULT_REMINDER_INTERVAL_MINUTES } from '../db/schema.js'
import { buildTaskMessage, buildReviewMessage } from '../messages/index.js'
import type { ExecutorContext } from '../executors/base.js'
import { formatUpstreamOutputs, getUpstreamOutputs } from '../engine/utils.js'
import { buildReviewFormUrl } from '../review/form-token.js'
import { buildTaskFormUrl } from '../forms/form-token.js'
import { hasRevisionInput } from '../task/revision.js'
import { resolveIntervalMinutes, scheduleAlignedInterval, type IntervalScheduleHandle } from './interval-schedule.js'

// ── 内部状态 ─────────────────────────────────────────────────

/** key: `${instanceId}:${stepId}` → interval task */
const stepTasks = new Map<string, IntervalScheduleHandle>()

// ── 注册 ─────────────────────────────────────────────────────

export type StepReminderContext = {
  instanceId:           string
  stepId:               string
  executeSeq:           number
  step:                 TaskStep | ReviewStep
  definition:           WorkflowDefinitionJSON
  graph:                ExecutorContext['graph']
  repo:                 ExecutorContext['repo']
  taskProgressPath:     string   // 节点自身的进度文件
  workflowProgressPath: string   // 工作流整体进度文件
  workflowReportPath:   string
  stepReportPath:       string
  selfName:             string
  /** 发送消息（与 executor 的 send 一致，有 groupId 时发群，否则私聊） */
  send: (to: string, content: string) => Promise<void>
  /** 本节点实际使用的群 ID，与 ExecutorContext.resolvedGroupId 对齐 */
  resolvedGroupId?: string
  /** 查询用户类型。查不到时按非 person 处理。 */
  getUserKind?: (userId: string) => Promise<'agent' | 'person' | 'system' | 'unknown'>
}

/**
 * 为节点注册定时提醒。
 * reminder 未指定 intervalMinutes 时使用默认 30 分钟。
 * 幂等：同一节点重复注册只保留最新的。
 */
export function registerStepReminder(ctx: StepReminderContext): void {
  const { instanceId, stepId, step } = ctx
  const key = `${instanceId}:${stepId}`

  // 已注册则先停掉
  const existing = stepTasks.get(key)
  if (existing) {
    existing.stop()
    stepTasks.delete(key)
  }

  const intervalMinutes = resolveIntervalMinutes(
    step.reminder,
    DEFAULT_REMINDER_INTERVAL_MINUTES,
  )
  // 节点提醒从注册时刻开始计算完整间隔，避免沿用工作流起点导致首次提醒提前触发。
  const registeredAt = Date.now()
  const task = scheduleAlignedInterval(registeredAt, intervalMinutes, async () => {
    try {
      await sendReminderMessage(ctx)
      console.log(`[step-reminder] nudge sent to ${step.owner} for: ${instanceId}/${stepId}`)
    } catch (err) {
      console.error(`[step-reminder] failed to send nudge for ${instanceId}/${stepId}:`, err)
    }
  })

  stepTasks.set(key, task)
  console.log(`[step-reminder] registered: ${instanceId}/${stepId} (interval: ${intervalMinutes}m → owner: ${step.owner})`)
}

/**
 * 注销某节点的定时提醒（节点完成时调用）。
 */
export function unregisterStepReminder(instanceId: string, stepId: string): void {
  const key = `${instanceId}:${stepId}`
  const task = stepTasks.get(key)
  if (task) {
    task.stop()
    stepTasks.delete(key)
    console.log(`[step-reminder] unregistered: ${instanceId}/${stepId}`)
  }
}

/**
 * 注销某实例的所有节点定时提醒（实例完成/失败/终止时调用）。
 */
export function unregisterAllStepReminders(instanceId: string): void {
  for (const [key, task] of stepTasks.entries()) {
    if (key.startsWith(`${instanceId}:`)) {
      task.stop()
      stepTasks.delete(key)
    }
  }
  console.log(`[step-reminder] all unregistered for instance: ${instanceId}`)
}

// ── 消息构建 ─────────────────────────────────────────────────

async function sendReminderMessage(ctx: StepReminderContext): Promise<void> {
  const {
    instanceId, stepId, step, definition,
    workflowProgressPath, workflowReportPath, stepReportPath,
    selfName, send,
  } = ctx

  let msg: string

  if (step.type === 'task') {
    const upstreamOutputs = ctx.graph
      ? getUpstreamOutputs(stepId, instanceId, ctx.graph, definition, ctx.repo)
      : []
    const pendingContent = formatUpstreamOutputs(upstreamOutputs, instanceId)

    const injectInput = ctx.repo?.getInjectInput(instanceId, stepId)
    const taskStep = step as TaskStep

    msg = buildTaskMessage({
      scene:                'reminder',
      instanceId,
      stepId,
      executeSeq: ctx.executeSeq,
      stepName:             step.name,
      stepDescription:      step.description,
      injectInput:          injectInput ?? undefined,
      extraReplyFields:     taskStep.extraReplyFields,
      revisionRequired:     hasRevisionInput(injectInput),
      taskProgressPath:     ctx.taskProgressPath,
      workflowProgressPath,
      workflowReportPath,
      stepReportPath,
      selfName,
      groupId:              ctx.resolvedGroupId,
      workflowName:         definition.name,
      workflowDescription:  definition.description,
      requirementFrom:      definition.requirementFrom,
      createdBy:            definition.createdBy,
      pendingContent,
      taskFormUrl:          await taskFormUrlIfPerson(step as TaskStep, ctx),
      replyMode:            taskStep.replyMode,
    })
  } else if (step.type === 'review') {
    const upstreamOutputs = getUpstreamOutputs(stepId, instanceId, ctx.graph, definition, ctx.repo)
    const pendingContent = formatUpstreamOutputs(upstreamOutputs, instanceId)

    msg = buildReviewMessage({
      scene:                'reminder',
      instanceId,
      stepId,
      executeSeq: ctx.executeSeq,
      stepName:             step.name,
      stepDescription:      step.description,
      pendingContent,
      taskProgressPath:     ctx.taskProgressPath,
      workflowProgressPath,
      workflowReportPath,
      stepReportPath,
      selfName,
      groupId:              ctx.resolvedGroupId,
      workflowName:         definition.name,
      workflowDescription:  definition.description,
      reviewFormUrl:        await reviewFormUrlIfPerson(step, ctx),
      replyMode:            step.replyMode,
    })
  } else {
    // TODO: 其他节点类型（如 condition、start、end 等）的定时提醒，待实现
    return
  }

  await send(step.owner, msg)
}

/**
 * 定时提醒场景下为真人 review owner 生成表单链接。
 *
 * 调用场景：
 * - registerStepReminder 注册的 interval 触发后，构造 review reminder 消息时调用。
 *
 * 注意：
 * - ctx.getUserKind 可能不存在，例如部分测试或旧调用方；缺省按 unknown 处理并保留原 JSON 回复格式；
 * - 每次提醒会生成新的 token，旧链接在过期前仍可用，但提交时会被节点状态防重。
 */
async function reviewFormUrlIfPerson(step: ReviewStep, ctx: StepReminderContext): Promise<string | undefined> {
  const kind = await (ctx.getUserKind?.(step.owner) ?? Promise.resolve('unknown'))
  if (kind !== 'person') return undefined
  return buildReviewFormUrl({ instanceId: ctx.instanceId, stepId: step.id, owner: step.owner })
}

async function taskFormUrlIfPerson(step: TaskStep, ctx: StepReminderContext): Promise<string | undefined> {
  const kind = await (ctx.getUserKind?.(step.owner) ?? Promise.resolve('unknown'))
  if (kind !== 'person') return undefined
  return buildTaskFormUrl({ instanceId: ctx.instanceId, stepId: step.id, owner: step.owner })
}
