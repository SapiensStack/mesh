/**
 * 工作流操作业务函数
 *
 * 供 HTTP routes 和 MCP tools 共用，不包含任何协议细节。
 */

import { createWorkflowId, scheduler, validateDefinition } from '../../engine/scheduler.js'
import { upgradeWorkflow, type UpgradeParams } from '../../engine/upgrade.js'
import { getWorkflowRuntime } from '../../db/repository.js'
import { buildGraph } from '../../engine/graph.js'
import { buildProgressData, type ProgressData } from '../../report/query.js'
import { appendWorkflowReport, appendStepReport } from '../../report/writer.js'
import { getInstance, getDefinition, insertDefinition, deleteDefinition, getLatestRunningInstance, terminateInstance, listInstances, getAllStepStates, getStepHistory, getLatestEdgeStates, upsertTemplate, getTemplate, deleteTemplate, listTemplates, getAutoGroup } from '../../db/repository.js'
import type { ListInstancesParams, ListInstancesResult, InstanceWithName, ListTemplatesParams, ListTemplatesResult } from '../../db/repository.js'
import { Config } from '../../config.js'
import { unregisterReportSchedule, sendWorkflowEndReport } from '../../report/service.js'
import { unregisterAllStepReminders } from '../../monitor/step-reminder.js'
import { sendDirect, sendGroup, getSelfName } from '../../teamchat/client.js'
import { bindAgentLeasesToWorkflow, releaseAgentLeasesByWorkflow } from '../../teamchat/client.js'
import { getUserKind } from '../../teamchat/client.js'
import { buildStepTeamchatContext, getWorkflowAutoGroupId, type StepTeamchatContext } from '../../teamchat/auto-group.js'
import { handleWorkflowEndedAutoGroups } from '../../teamchat/auto-group-cleanup.js'
import { notifyWorkflowEndedOwners } from '../../teamchat/workflow-ended.js'
import type { WorkflowDefinitionInput, WorkflowDefinitionJSON, WorkflowTemplateJSON, WorkflowTemplate, TaskStep, ReviewStep } from '../../db/schema.js'
import type { StepFeedback } from '../../report/writer.js'
import { buildWorkflowTerminatedNotice } from '../../messages/index.js'
import { completeReviewStep, getReviewStepInfo, ReviewSubmitError, type ReviewStepInfo } from '../../review/complete.js'
import { verifyReviewFormToken } from '../../review/form-token.js'
import { completeTaskStep, getTaskStepInfo, TaskSubmitError, type TaskStepInfo } from '../../task/complete.js'
import { verifyTaskFormToken } from '../../forms/form-token.js'

// ── 结果类型 ──────────────────────────────────────────────────

export type SaveResult = {
  workflowId: string
  previewUrl: string
  message:    string
}
export type DeleteResult = {
  workflowId: string
  message:    string
}

export type StartResult = {
  instanceId: string
  message:    string
}

export type StartParams = {
  workflowId: string
  leaseIds?: string[]
  callerAgentId: string
}

export type { ProgressData }

type InstanceReadAccess = {
  callerAgentId: string
  isAdmin?: boolean
  readScope?: 'creator' | 'all'
}

function canReadAllInstances(access: InstanceReadAccess): boolean {
  return access.isAdmin === true || (access.readScope === 'all' && !!access.callerAgentId)
}

export type ReportResult = {
  reportNo: number
  message:  string
}

export type TerminateResult = {
  instanceId: string
  message:    string
}

export type RevertResult = {
  instanceId:    string
  targetStepId:  string
  revertedBy?:   string
  reason?:       string
  message:       string
}

export type PauseWorkflowResult = Awaited<ReturnType<typeof scheduler.pause>>
export type ResumeWorkflowResult = Awaited<ReturnType<typeof scheduler.resumePaused>>

export type InstanceDetailResult = {
  instance:   ReturnType<typeof getInstance>
  definition: unknown
  stepStates: unknown[]
  edgeStates: unknown[]
  runtime?: ReturnType<typeof getWorkflowRuntime>
}

export type StepHistoryResult = {
  instanceId: string
  stepId:     string
  history:    unknown[]
}

export type ReviewInfoResult = ReviewStepInfo
export type TaskInfoResult = TaskStepInfo
export type StepTeamchatContextResult = StepTeamchatContext & {
  instanceId: string
  stepId: string
}

export type ReviewSubmitResult = {
  instanceId:  string
  stepId:      string
  asExpected:  '是' | '否'
  detail:      string
  message:     string
}

export type TaskSubmitResult = {
  instanceId: string
  stepId:     string
  status:     '进行中' | '成功' | '失败'
  detail:     string
  message:    string
}

export type SaveTemplateResult = {
  templateId: string
  message:    string
}

export type GetTemplateResult = {
  templateId:  string
  name:        string
  description: string
  template:    WorkflowTemplateJSON
  createdBy:   string
  createdAt:   number
  updatedAt:   number
}

export type GetDefinitionResult = {
  workflowId: string
  definition: WorkflowDefinitionJSON
}

const SYSTEM_CREATOR_ID = 'system'

/** system 内置或无创建人的模版均属于公共模版。 */
function isPublicTemplateCreator(createdBy: string | null | undefined): boolean {
  return createdBy === SYSTEM_CREATOR_ID || !createdBy
}

export { type ListInstancesResult, type InstanceWithName }
export { type ListTemplatesResult }

// ── 错误类型 ──────────────────────────────────────────────────

export class HandlerError extends Error {
  constructor(message: string, public readonly statusCode: 400 | 403 | 404 = 400) {
    super(message)
    this.name = 'HandlerError'
  }
}

// ── 业务函数 ──────────────────────────────────────────────────

/**
 * 保存工作流定义（不覆盖已有的）
 * @param templateId 可选，记录该定义来源的模版 ID
 */
export async function handleSave(
  input: WorkflowDefinitionInput,
  templateId?: string,
): Promise<SaveResult> {
  // 前置基础字段检查（不依赖 validateDefinition，保证在各环境中均可拦截）
  if (!input || typeof input !== 'object')
    throw new HandlerError('工作流定义校验失败：definition 必须为对象', 400)
  if (input.workflowId !== undefined && (typeof input.workflowId !== 'string' || !input.workflowId))
    throw new HandlerError('工作流定义校验失败：workflowId 须为非空字符串', 400)
  if (!input.requirementFrom || typeof input.requirementFrom !== 'string')
    throw new HandlerError('工作流定义校验失败：requirementFrom 必填且须为字符串', 400)

  // workflowId 是创建接口的可选字段，缺省时根据名称生成；持久化后的标准定义始终包含 ID。
  const definition: WorkflowDefinitionJSON = {
    ...input,
    workflowId: input.workflowId ?? createWorkflowId(input.name),
  }
  // 完整 schema + DAG 校验（提前在保存时拦截，避免到 start 时才报错）
  try {
    const graph = buildGraph(definition)
    validateDefinition(definition, graph)
  } catch (err) {
    throw new HandlerError(
      `工作流定义校验失败：${err instanceof Error ? err.message : String(err)}`,
      400
    )
  }

  const now = Date.now()
  const result = insertDefinition({
    workflow_id: definition.workflowId,
    name:        definition.name,
    definition:  JSON.stringify(definition),
    created_by:  definition.createdBy,
    template_id: templateId ?? null,
    created_at:  now,
    updated_at:  now,
  })

  if (!result.ok) {
    throw new HandlerError(
      `工作流 ${definition.workflowId} 已存在，workflow_save 不允许覆盖。如需更新请使用新的 workflowId。`,
      400
    )
  }

  const previewUrl = `${Config.publicUrl}/web/workflows/${encodeURIComponent(definition.workflowId)}`
  return {
    workflowId: definition.workflowId,
    previewUrl,
    message: `工作流「${definition.name}」已保存，workflowId: ${definition.workflowId}`,
  }
}

/**
 * 删除工作流定义。
 *
 * 限制：有 running/paused 实例时不允许删除。
 */
export function handleDelete(params: { workflowId: string; callerAgentId: string }): DeleteResult {
  const { workflowId, callerAgentId } = params
  if (!workflowId || typeof workflowId !== 'string')
    throw new HandlerError('缺少 workflowId 字段', 400)

  const defRow = getDefinition(workflowId)
  if (!defRow) throw new HandlerError(`工作流 ${workflowId} 不存在`, 404)

  if (defRow.created_by !== callerAgentId)
    throw new HandlerError(`无权删除工作流 ${workflowId}，只有创建者可以删除`, 403)

  const runningInstance = getLatestRunningInstance(workflowId)
  if (runningInstance)
    throw new HandlerError(`工作流 ${workflowId} 存在未结束的实例 ${runningInstance.instance_id}，请先终止后再删除`, 400)

  const ok = deleteDefinition(workflowId)
  if (!ok) throw new HandlerError(`删除工作流 ${workflowId} 失败，请重试`, 400)

  return {
    workflowId,
    message: `工作流 ${workflowId} 已删除`,
  }
}

/**
 * 启动工作流实例。
 *
 * 按 workflowId 读取已保存定义；传入 leaseIds 时会在调度前完成租约绑定。
 */
export async function handleStart(params: StartParams): Promise<StartResult> {
  const { workflowId } = params
  const defRow = getDefinition(workflowId)
  if (!defRow) {
    throw new HandlerError(
      `工作流 ${workflowId} 未找到，请先调用 workflow_save 保存工作流定义`,
      404
    )
  }

  let definition: WorkflowDefinitionJSON
  try {
    definition = JSON.parse(defRow.definition)
  } catch {
    throw new HandlerError(`工作流 ${workflowId} 的定义数据损坏，无法解析`, 400)
  }
  assertCreator(definition, params.callerAgentId)

  const leaseIds = normalizeLeaseIds(params.leaseIds)
  const ownerUserIds = collectTaskOwnerUserIds(definition)

  // lease 绑定必须发生在 instance 创建之后、任何节点调度之前；失败时 scheduler 会把实例标记为 failed。
  const instanceId = await scheduler.start(definition, {
    beforeDispatch: leaseIds.length > 0
      ? async (workflowInstanceId) => {
          await bindAgentLeasesToWorkflow({
            leaseIds,
            workflowInstanceId,
            workflowCreatedBy: definition.createdBy,
            ownerUserIds,
          })
        }
      : undefined,
  })
  return { instanceId, message: `工作流「${definition.name}」已启动` }
}

/**
 * 查询工作流进展
 * instanceId 和 workflowId 二选一
 */
export function handleProgress(
  params: ({ instanceId: string; workflowId?: never } | { workflowId: string; instanceId?: never }) & InstanceReadAccess
): ProgressData {
  const instance = 'workflowId' in params && params.workflowId
    ? getLatestRunningInstance(params.workflowId)
    : getInstance(params.instanceId!)
  if (!instance) {
    if ('workflowId' in params && params.workflowId) {
      throw new HandlerError(`工作流 ${params.workflowId} 没有正在运行中的实例`, 404)
    }
    throw new HandlerError(`实例 ${params.instanceId} 不存在`, 404)
  }
  assertInstanceCreator(instance, params.callerAgentId, canReadAllInstances(params))

  const data = buildProgressData({ instanceId: instance.instance_id })
  if (!data) {
    throw new HandlerError(`实例 ${instance.instance_id} 的定义不存在`, 404)
  }
  return data
}

/**
 * 查询真人 review 表单详情。
 *
 * 调用场景：
 * - GET /api/workflow/reviews/:instanceId/:stepId。
 *
 * 注意：
 * - 必须校验 token 与 owner 类型，避免非 person review 被表单入口处理；
 * - completed 节点允许查询，供用户刷新页面看到已提交结果。
 */
export async function handleGetReview(params: { instanceId: string; stepId: string; token?: string }): Promise<ReviewInfoResult> {
  try {
    const info = getReviewStepInfo(params.instanceId, params.stepId)
    // token 绑定 instanceId/stepId/owner，防止复制链接后改 URL 审批其他节点。
    const tokenCheck = verifyReviewFormToken(params.token, {
      instanceId: params.instanceId,
      stepId:     params.stepId,
      owner:      info.owner,
    })
    if (!tokenCheck.ok) throw new HandlerError(tokenCheck.reason, 403)

    const kind = await getUserKind(info.owner)
    // 表单入口只开放给 person owner，非真人仍走原聊天 JSON 回调。
    if (kind !== 'person') throw new HandlerError('该 review 节点 owner 不是 person，不能使用表单审批', 403)

    return info
  } catch (err) {
    if (err instanceof HandlerError) throw err
    if (err instanceof ReviewSubmitError) throw new HandlerError(err.message, err.statusCode)
    throw err
  }
}

/**
 * 提交真人 review 表单并唤醒调度器。
 *
 * 调用场景：
 * - POST /api/workflow/reviews/:instanceId/:stepId/submit。
 *
 * 注意：
 * - instanceId、stepId 和 owner 均来自 URL/DB/token；
 * - 提交成功后必须调用 scheduler.resolveCallback，让 workflow 继续流转；
 * - 非 waiting 状态会被 completeReviewStep 拒绝，防止重复提交。
 */
export async function handleSubmitReview(params: {
  instanceId: string
  stepId:     string
  token?:     string
  asExpected: unknown
  detail:     unknown
  artifacts?: unknown
}): Promise<ReviewSubmitResult> {
  try {
    const info = getReviewStepInfo(params.instanceId, params.stepId)
    // 提交接口重新校验 token，不信任前端 GET 阶段的校验结果。
    const tokenCheck = verifyReviewFormToken(params.token, {
      instanceId: params.instanceId,
      stepId:     params.stepId,
      owner:      info.owner,
    })
    if (!tokenCheck.ok) throw new HandlerError(tokenCheck.reason, 403)

    const kind = await getUserKind(info.owner)
    if (kind !== 'person') throw new HandlerError('该 review 节点 owner 不是 person，不能使用表单审批', 403)

    const output = completeReviewStep({
      instanceId: params.instanceId,
      stepId:     params.stepId,
      asExpected: params.asExpected,
      detail:     params.detail,
      artifacts:  params.artifacts,
    })
    // 表单提交成功后唤醒 scheduler，后续流转与聊天回调保持一致。
    scheduler.resolveCallback(params.instanceId, params.stepId)
    return {
      instanceId: params.instanceId,
      stepId:     params.stepId,
      asExpected: output.asExpected,
      detail:     output.detail,
      message:    '审批意见已提交',
    }
  } catch (err) {
    if (err instanceof HandlerError) throw err
    if (err instanceof ReviewSubmitError) throw new HandlerError(err.message, err.statusCode)
    throw err
  }
}

/**
 * 查询真人 task 反馈表单详情。
 *
 * 调用场景：
 * - GET /api/workflow/tasks/:instanceId/:stepId。
 */
export async function handleGetTask(params: { instanceId: string; stepId: string; token?: string }): Promise<TaskInfoResult> {
  try {
    const info = getTaskStepInfo(params.instanceId, params.stepId)
    const tokenCheck = verifyTaskFormToken(params.token, {
      instanceId: params.instanceId,
      stepId:     params.stepId,
      owner:      info.owner,
    })
    if (!tokenCheck.ok) throw new HandlerError(tokenCheck.reason, 403)

    const kind = await getUserKind(info.owner)
    if (kind !== 'person') throw new HandlerError('该 task 节点 owner 不是 person，不能使用表单反馈', 403)

    return info
  } catch (err) {
    if (err instanceof HandlerError) throw err
    if (err instanceof TaskSubmitError) throw new HandlerError(err.message, err.statusCode)
    throw err
  }
}

/**
 * 提交真人 task 反馈表单。
 *
 * status=进行中 只保存阶段进展，不唤醒调度器；成功会完成节点并继续流转，失败提交被拒绝。
 */
export async function handleSubmitTask(params: {
  instanceId: string
  stepId:     string
  token?:     string
  body:       Record<string, unknown> | undefined
}): Promise<TaskSubmitResult> {
  try {
    const info = getTaskStepInfo(params.instanceId, params.stepId)
    const tokenCheck = verifyTaskFormToken(params.token, {
      instanceId: params.instanceId,
      stepId:     params.stepId,
      owner:      info.owner,
    })
    if (!tokenCheck.ok) throw new HandlerError(tokenCheck.reason, 403)

    const kind = await getUserKind(info.owner)
    if (kind !== 'person') throw new HandlerError('该 task 节点 owner 不是 person，不能使用表单反馈', 403)

    const body = params.body ?? {}
    const output = completeTaskStep({
      instanceId: params.instanceId,
      stepId:     params.stepId,
      status:     body.status,
      detail:     body.detail,
      fields:     body,
      artifacts:  body.artifacts,
    })

    if (output.status !== '进行中') {
      scheduler.resolveCallback(params.instanceId, params.stepId)
    }

    return {
      instanceId: params.instanceId,
      stepId:     params.stepId,
      status:     output.status,
      detail:     output.detail,
      message:    output.status === '进行中' ? '阶段进展已提交' : '任务反馈已提交',
    }
  } catch (err) {
    if (err instanceof HandlerError) throw err
    if (err instanceof TaskSubmitError) throw new HandlerError(err.message, err.statusCode)
    throw err
  }
}

/**
 * 终止工作流实例
 */
export async function handleTerminate(params: { instanceId: string; reason?: string }): Promise<TerminateResult> {
  const { instanceId, reason } = params
  // 升级包含外部 await，期间终止会与绑定、加人等副作用交错，必须等待本次操作结束。
  if (scheduler.isUpgrading(instanceId)) throw new HandlerError('实例正在升级同步，请等待本次操作结束后再终止', 400)

  const instance = getInstance(instanceId)
  if (!instance) throw new HandlerError(`实例 ${instanceId} 不存在`, 404)
  if (instance.status !== 'running' && instance.status !== 'paused') {
    throw new HandlerError(`实例 ${instanceId} 当前状态为 ${instance.status}，仅可终止 running/paused 状态的实例`, 400)
  }

  const ok = terminateInstance(instanceId)
  if (!ok) throw new HandlerError(`终止实例 ${instanceId} 失败，请重试`, 400)

  // 停止定时汇报和节点提醒
  const defRow = getDefinition(instance.workflow_id)
  let definition: WorkflowDefinitionJSON | null = null
  if (defRow) {
    try {
      definition = JSON.parse(defRow.definition)
    } catch (err) {
      console.warn(`[terminate] failed to parse definition for ${instanceId}:`, err)
    }
    if (definition) {
      try { unregisterReportSchedule(instanceId, definition) } catch (err) {
        console.warn(`[terminate] failed to unregister report schedule:`, err)
      }
      await sendWorkflowEndReport(instanceId, definition)
    }
  }
  unregisterAllStepReminders(instanceId)

  if (definition) {
    await notifyWorkflowEndedOwners({ instanceId, definition, status: 'failed', selfName: getSelfName(), sendDirect })
  }

  // 通知正在执行中的节点 owner
  if (definition) {
    const activeStates = getAllStepStates(instanceId)
      .filter(s => s.status === 'paused' || s.status === 'dispatched' || s.status === 'running')

    for (const state of activeStates) {
      const step = definition.steps.find(s => s.id === state.step_id) as TaskStep | ReviewStep | undefined
      if (!step || !('owner' in step)) continue

      try {
        const msg = buildWorkflowTerminatedNotice({
          name:       definition.name,
          instanceId,
          stepId:     state.step_id,
          stepType:   step.type,
          stepName:   step.name,
          reason,
          selfName:   getSelfName(),
        })

        const workflowAutoGroupId = definition.groupId === true ? getWorkflowAutoGroupId(instanceId) : undefined
        if (typeof definition.groupId === 'string') {
          await sendGroup(definition.groupId, `@${step.owner} ${msg}`)
        } else if (workflowAutoGroupId) {
          await sendGroup(workflowAutoGroupId, `@${step.owner} ${msg}`)
        } else {
          // 优先用该节点的 autoGroup（如有），否则私聊
          const autoGroupRec = getAutoGroup(instanceId, state.step_id)
          if (autoGroupRec) {
            await sendGroup(autoGroupRec.group_id, `@${step.owner} ${msg}`)
          } else {
            await sendDirect(step.owner, msg)
          }
        }
      } catch (err) {
        console.error(`[terminate] failed to notify owner ${step.owner}:`, err)
      }
    }
  }

  await handleWorkflowEndedAutoGroups(instanceId)

  // terminate 也是工作流终态，需要走同一条回收路径；失败只通知创建人，不回滚终止状态。
  try {
    await releaseAgentLeasesByWorkflow({
      workflowInstanceId: instanceId,
      reason: 'workflow_terminated',
    })
  } catch (err) {
    console.error(`[terminate] failed to release temporary agents for ${instanceId}:`, err)
    if (definition) {
      try {
        await sendDirect(
          definition.createdBy,
          `工作流实例 ${instanceId} 已终止，但临时 agent 自动回收失败，请管理员手动处理。错误：${err instanceof Error ? err.message : String(err)}`
        )
      } catch (notifyErr) {
        console.error(`[terminate] failed to notify cleanup failure:`, notifyErr)
      }
    }
  }

  const reasonSuffix = reason ? `，原因：${reason}` : ''
  return {
    instanceId,
    message: `工作流实例 ${instanceId} 已终止${reasonSuffix}`,
  }
}

/** 暂停工作流实例，仅创建者或管理员可操作。 */
export async function handlePause(params: {
  instanceId: string
  callerAgentId: string
  isAdmin?: boolean
}): Promise<PauseWorkflowResult> {
  const instance = getInstance(params.instanceId)
  if (!instance) throw new HandlerError(`实例 ${params.instanceId} 不存在`, 404)
  assertInstanceCreator(instance, params.callerAgentId, params.isAdmin)
  try {
    return await scheduler.pause(params.instanceId)
  } catch (err) {
    throw new HandlerError(err instanceof Error ? err.message : String(err), 400)
  }
}

/** 先校验资源归属再进入引擎；HTTP/MCP 共用此入口，不分别实现切换与同步。 */
export async function handleUpgrade(params: UpgradeParams) {
  const instance = getInstance(params.instanceId)
  if (!instance) throw new HandlerError(`实例 ${params.instanceId} 不存在`, 404)
  assertInstanceCreator(instance, params.callerAgentId, params.isAdmin)
  try {
    return await upgradeWorkflow(params)
  } catch (error) {
    throw new HandlerError(error instanceof Error ? error.message : String(error), 400)
  }
}

/** 恢复工作流实例，仅创建者或管理员可操作。 */
export async function handleResume(params: {
  instanceId: string
  callerAgentId: string
  isAdmin?: boolean
}): Promise<ResumeWorkflowResult> {
  const instance = getInstance(params.instanceId)
  if (!instance) throw new HandlerError(`实例 ${params.instanceId} 不存在`, 404)
  assertInstanceCreator(instance, params.callerAgentId, params.isAdmin)
  try {
    return await scheduler.resumePaused(params.instanceId)
  } catch (err) {
    throw new HandlerError(err instanceof Error ? err.message : String(err), 400)
  }
}

/**
 * 规整 workflow_start 传入的 leaseIds。
 *
 * 非数组输入按空列表处理，字符串会 trim 并去重，避免重复绑定同一个 lease。
 */
function normalizeLeaseIds(leaseIds: unknown): string[] {
  if (!Array.isArray(leaseIds)) return []
  return [...new Set(leaseIds.filter((id): id is string => typeof id === 'string').map(id => id.trim()).filter(Boolean))]
}

/**
 * 收集 workflow definition 中 task/review 节点的 owner。
 *
 * Sabio Server 用该列表校验 lease.user_id 确实被本次工作流作为节点负责人使用。
 */
function collectTaskOwnerUserIds(definition: WorkflowDefinitionJSON): string[] {
  const owners = definition.steps
    .filter((step): step is TaskStep | ReviewStep => step.type === 'task' || step.type === 'review')
    .map(step => step.owner)
  return [...new Set(owners)]
}

/**
 * Revert 工作流实例到已到达过的节点。
 */
export async function handleRevert(params: {
  instanceId:    string
  targetStepId:  string
  reason?:       string
  revertedBy?:   string
}): Promise<RevertResult> {
  const { instanceId, targetStepId, reason, revertedBy } = params
  if (!instanceId || typeof instanceId !== 'string') throw new HandlerError('缺少 instanceId 字段', 400)
  if (!targetStepId || typeof targetStepId !== 'string') throw new HandlerError('缺少 targetStepId 字段', 400)

  try {
    await scheduler.revert(instanceId, targetStepId, { reason, revertedBy })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const statusCode = msg.includes('not found') || msg.includes('不存在') ? 404 : 400
    throw new HandlerError(msg, statusCode)
  }

  const reasonSuffix = reason ? `，原因：${reason}` : ''
  const bySuffix = revertedBy ? `，操作人：${revertedBy}` : ''
  return {
    instanceId,
    targetStepId,
    revertedBy,
    reason,
    message: `工作流实例 ${instanceId} 已 revert 到节点 ${targetStepId}${reasonSuffix}${bySuffix}`,
  }
}

/**
 * 查询实例列表
 */
export function handleListInstances(params: ListInstancesParams & InstanceReadAccess): ListInstancesResult {
  const { callerAgentId, isAdmin, readScope, ...filters } = params
  return listInstances(canReadAllInstances({ callerAgentId, isAdmin, readScope })
    ? filters : { ...filters, createdBy: callerAgentId, createdByIn: undefined })
}

function publicWorkflowFields(input: WorkflowDefinitionJSON): WorkflowDefinitionJSON
function publicWorkflowFields(input: WorkflowTemplateJSON): WorkflowTemplateJSON
function publicWorkflowFields(input: WorkflowTemplateJSON): WorkflowTemplateJSON {
  const { workflowId, name, description, createdBy, requirementFrom, groupId, reportConfig, steps } = input
  return { workflowId, name, description, createdBy, requirementFrom, groupId, reportConfig, steps }
}

/**
 * 查询实例详情
 */
export function handleGetInstance(params: { instanceId: string } & InstanceReadAccess): InstanceDetailResult {
  const { instanceId, callerAgentId } = params
  const instance = getInstance(instanceId)
  if (!instance) throw new HandlerError(`实例 ${instanceId} 不存在`, 404)
  assertInstanceCreator(instance, callerAgentId, canReadAllInstances(params))

  const defRow = getDefinition(instance.workflow_id)
  if (!defRow) throw new HandlerError('找不到工作流定义', 404)

  let definition: unknown = null
  try {
    definition = publicWorkflowFields(JSON.parse(defRow.definition))
  } catch { /* ignore */ }

  const rawStates = getAllStepStates(instanceId)
  const stepStates = rawStates.map(s => ({
    ...s,
    output:       s.output       ? JSON.parse(s.output)       : null,
    inject_input: s.inject_input ? JSON.parse(s.inject_input) : null,
  }))

  const edgeStates = getLatestEdgeStates(instanceId)

  // 已授权的详情查询附带恢复位置及同步结果，调用者据此决定 resume 或原参数重试。
  const runtime = getWorkflowRuntime(instanceId)
  return { instance, definition, stepStates, edgeStates, ...(runtime ? { runtime } : {}) }
}

/**
 * 查询某 task/review 节点的小群成员上下文。
 *
 * 供 Sabio Server 在固定大群/自动大群模式下额外创建临时 agent 小群时复用 WFE 的成员规则。
 */
export async function handleGetStepTeamchatContext(params: {
  instanceId: string
  stepId: string
}): Promise<StepTeamchatContextResult> {
  const { instanceId, stepId } = params
  const instance = getInstance(instanceId)
  if (!instance) throw new HandlerError(`实例 ${instanceId} 不存在`, 404)

  const defRow = getDefinition(instance.workflow_id)
  if (!defRow) throw new HandlerError('找不到工作流定义', 404)

  let definition: WorkflowDefinitionJSON
  try {
    definition = JSON.parse(defRow.definition)
  } catch {
    throw new HandlerError('工作流定义数据损坏', 400)
  }

  const context = await buildStepTeamchatContext({ instanceId, definition, stepId })
  if (!context) throw new HandlerError(`节点 ${stepId} 不存在或不是 task/review 节点`, 404)

  return { instanceId, stepId, ...context }
}

/**
 * 查询节点执行历史
 */
export function handleGetStepHistory(params: { instanceId: string; stepId: string } & InstanceReadAccess): StepHistoryResult {
  const { instanceId, stepId, callerAgentId } = params
  const instance = getInstance(instanceId)
  if (!instance) throw new HandlerError(`实例 ${instanceId} 不存在`, 404)
  assertInstanceCreator(instance, callerAgentId, canReadAllInstances(params))

  const history = getStepHistory(instanceId, stepId).map(s => ({
    ...s,
    output:       s.output       ? JSON.parse(s.output)       : null,
    inject_input: s.inject_input ? JSON.parse(s.inject_input) : null,
  }))

  return { instanceId, stepId, history }
}

// ── 模版相关业务函数 ──────────────────────────────────────────

/**
 * 保存/更新工作流模版（upsert）
 */
export function handleSaveTemplate(templateId: string, template: WorkflowTemplateJSON, callerAgentId: string): SaveTemplateResult {
  if (!templateId || typeof templateId !== 'string')
    throw new HandlerError('模版校验失败：templateId 必填且须为字符串', 400)
  if (!template || typeof template !== 'object')
    throw new HandlerError('模版校验失败：template 必须为对象', 400)

  const now = Date.now()
  const row: WorkflowTemplate = {
    template_id: templateId,
    name:        template.name ?? '',
    description: template.description ?? '',
    template:    JSON.stringify(publicWorkflowFields(template)),
    created_by:  callerAgentId,
    created_at:  now,
    updated_at:  now,
  }

  // upsert：若已存在则保留原 created_at
  const existing = getTemplate(templateId)
  if (existing) {
    // system 内置或无创建人的公共模版允许任意调用者修改，且保存后继续保持公共归属。
    if (!isPublicTemplateCreator(existing.created_by) && existing.created_by !== callerAgentId) {
      throw new HandlerError(`无权修改模版 ${templateId}，只有创建者可以修改`, 403)
    }
    row.created_by = existing.created_by
    row.created_at = existing.created_at
  }

  upsertTemplate(row)

  return {
    templateId,
    message: `模版「${row.name || templateId}」已保存`,
  }
}

export type DeleteTemplateResult = {
  templateId: string
  message: string
}

/** 删除指定工作流模板；调用方权限由协议层在调用前校验。 */
export function handleDeleteTemplate(templateId: string): DeleteTemplateResult {
  const existing = getTemplate(templateId)
  if (!existing) throw new HandlerError(`模版「${templateId}」不存在`, 404)

  deleteTemplate(templateId)
  return {
    templateId,
    message: `模版「${existing.name || templateId}」已删除`,
  }
}

/**
 * 查询单个模版
 */
export function handleGetTemplate(templateId: string, callerAgentId: string, isAdmin = false): GetTemplateResult {
  const row = getTemplate(templateId)
  if (!row) throw new HandlerError(`模版 ${templateId} 不存在`, 404)
  if (!isAdmin && row.created_by !== callerAgentId && !isPublicTemplateCreator(row.created_by)) {
    throw new HandlerError(`无权查看模版 ${templateId}`, 403)
  }

  let parsed: WorkflowTemplateJSON
  try {
    parsed = publicWorkflowFields(JSON.parse(row.template))
  } catch {
    throw new HandlerError(`模版 ${templateId} 数据损坏，无法解析`, 400)
  }

  return {
    templateId:  row.template_id,
    name:        row.name,
    description: row.description,
    template:    parsed,
    createdBy:   row.created_by,
    createdAt:   row.created_at,
    updatedAt:   row.updated_at,
  }
}

/**
 * 列出模版
 */
export function handleListTemplates(params: ListTemplatesParams & { callerAgentId: string; isAdmin?: boolean }): ListTemplatesResult {
  const { callerAgentId, isAdmin, ...filters } = params
  return listTemplates(isAdmin
    ? { ...filters, createdBy: undefined, createdByIn: undefined, includeCreatorless: undefined }
    : { ...filters, createdBy: undefined, createdByIn: [callerAgentId, SYSTEM_CREATOR_ID], includeCreatorless: true })
}

/** 查询工作流定义，并校验调用者是创建者。 */
export function handleGetDefinition(workflowId: string, callerAgentId: string, isAdmin = false): GetDefinitionResult {
  const row = getDefinition(workflowId)
  if (!row) throw new HandlerError(`工作流 ${workflowId} 不存在`, 404)
  if (!isAdmin && row.created_by !== callerAgentId) throw new HandlerError(`无权查看工作流 ${workflowId}，只有创建者可以查看`, 403)
  try {
    return { workflowId, definition: publicWorkflowFields(JSON.parse(row.definition)) }
  } catch {
    throw new HandlerError('工作流定义数据损坏', 400)
  }
}

/**
 * 基于模版 + 补全字段，生成完整 WorkflowDefinitionJSON，然后走 handleSave 逻辑
 *
 * merge 策略：
 * - 顶层字段：overrides 中有的字段直接覆盖模版中对应字段
 * - steps 数组：以 step.id 为 key 做逐节点 merge（override 某节点时仅覆盖该节点中提供的字段）
 *              overrides.steps 中没有对应 id 的节点，直接使用模版中的节点
 *              overrides.steps 中新增的节点（模版中不存在），追加到结尾
 */
export async function handleCreateFromTemplateSave(
  templateId: string,
  overrides: Partial<Omit<WorkflowDefinitionJSON, 'steps'>> & { steps?: Record<string, unknown>[] },
): Promise<SaveResult> {
  const merged = mergeTemplateWithOverrides(templateId, overrides)
  return handleSave(merged, templateId)
}

export async function handleCreateFromTemplateStart(
  templateId: string,
  overrides: Partial<Omit<WorkflowDefinitionJSON, 'steps'>> & { steps?: Record<string, unknown>[] },
  leaseIds?: string[],
): Promise<StartResult> {
  const merged = mergeTemplateWithOverrides(templateId, overrides)
  // 先保存，再启动；重复启动同一个 workflowId 时沿用已有定义。
  try {
    await handleSave(merged, templateId)
  } catch (err) {
    if (!(err instanceof HandlerError) || !err.message.includes('已存在')) throw err
  }
  return handleStart({ workflowId: merged.workflowId, leaseIds, callerAgentId: merged.createdBy })
}

/** 校验启动者就是 definition 创建者。 */
function assertCreator(definition: WorkflowDefinitionJSON, callerAgentId: string): void {
  if (!callerAgentId || callerAgentId !== definition.createdBy) {
    throw new HandlerError(`无权启动工作流 ${definition.workflowId}，只有创建者可以启动`, 403)
  }
}

/** 校验实例查看者就是实例创建者。 */
function assertInstanceCreator(instance: NonNullable<ReturnType<typeof getInstance>>, callerAgentId: string, isAdmin = false): void {
  if (!isAdmin && (!callerAgentId || instance.created_by !== callerAgentId)) {
    throw new HandlerError(`无权查看工作流实例 ${instance.instance_id}，只有创建者可以查看`, 403)
  }
}

/**
 * 内部：把模版内容与补全字段 merge 成完整 WorkflowDefinitionJSON
 */
function mergeTemplateWithOverrides(
  templateId: string,
  overrides: Partial<Omit<WorkflowDefinitionJSON, 'steps'>> & { steps?: Record<string, unknown>[] }
): WorkflowDefinitionJSON {
  const row = getTemplate(templateId)
  if (!row) throw new HandlerError(`模版 ${templateId} 不存在`, 404)
  if (!isPublicTemplateCreator(row.created_by) && row.created_by !== overrides.createdBy) {
    throw new HandlerError(`无权使用模版 ${templateId}`, 403)
  }

  let tpl: WorkflowTemplateJSON
  try {
    tpl = JSON.parse(row.template)
  } catch {
    throw new HandlerError(`模版 ${templateId} 数据损坏，无法解析`, 400)
  }

  // ── 顶层字段合并（overrides 优先）──
  const topLevel = {
    workflowId:       overrides.workflowId       ?? tpl.workflowId
                      ?? createWorkflowId(overrides.name ?? tpl.name ?? ''),
    name:             overrides.name             ?? tpl.name,
    description:      overrides.description      ?? tpl.description,
    createdBy:        overrides.createdBy         ?? tpl.createdBy,
    requirementFrom:  overrides.requirementFrom  ?? tpl.requirementFrom,
    groupId:          overrides.groupId          ?? tpl.groupId,
    reportConfig:     overrides.reportConfig     ?? tpl.reportConfig,
  }

  // ── steps merge（以 step.id 为 key）──
  const templateSteps: Record<string, unknown>[] = (tpl.steps as Record<string, unknown>[] | undefined) ?? []
  const overrideSteps: Record<string, unknown>[] = overrides.steps ?? []

  // 以 templateStep 为基，按 id 覆盖
  const overrideByIdMap = new Map<string, Record<string, unknown>>()
  for (const s of overrideSteps) {
    if (s.id && typeof s.id === 'string') overrideByIdMap.set(s.id, s)
  }

  const mergedSteps = templateSteps.map(tplStep => {
    const id = typeof tplStep.id === 'string' ? tplStep.id : undefined
    if (id && overrideByIdMap.has(id)) {
      const merged = { ...tplStep, ...overrideByIdMap.get(id)! }
      overrideByIdMap.delete(id)
      return merged
    }
    return tplStep
  })

  // overrides 里有而 template 里没有的 step，追加到末尾
  for (const [, s] of overrideByIdMap) {
    mergedSteps.push(s)
  }

  const result = { ...topLevel, steps: mergedSteps } as WorkflowDefinitionJSON

  return result
}

/**
 * 提交汇报
 */
export function handleReport(params: {
  instanceId:     string
  submittedBy:    string
  summary:        string
  stepFeedbacks?: StepFeedback[]
}): ReportResult {
  const { instanceId, submittedBy, summary, stepFeedbacks = [] } = params

  const instance = getInstance(instanceId)
  if (!instance) throw new HandlerError(`实例 ${instanceId} 不存在`, 404)

  const defRow = getDefinition(instance.workflow_id)
  if (!defRow)  throw new HandlerError('内部错误：找不到工作流定义', 404)

  const definition: WorkflowDefinitionJSON = JSON.parse(defRow.definition)

  const reportNo = appendWorkflowReport({
    instanceId,
    workflowName:  definition.name,
    submittedBy,
    summary,
    stepFeedbacks,
  })

  const now        = new Date()
  const pad        = (n: number) => String(n).padStart(2, '0')
  const reportedAt = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`

  for (const fb of stepFeedbacks) {
    const step = definition.steps.find(s => s.id === fb.stepId)
    appendStepReport({
      instanceId,
      stepId:     fb.stepId,
      stepName:   step?.name ?? fb.stepId,
      reportNo,
      reportedAt,
      content:    fb.content,
    })
  }

  return {
    reportNo,
    message: `已记录第 ${reportNo} 次汇报`,
  }
}
