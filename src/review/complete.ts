import { executionDirectory } from '../progress/paths.js'
import { resolveArtifacts } from '../progress/artifacts.js'
import { getDefinition, getInstance, getStepState, updateWaitingStepStatus } from '../db/repository.js'
import type { ReviewOutput, ReviewStep, WorkflowDefinitionJSON } from '../db/schema.js'
import { DetailLinkResolveError, resolveDetailLinks } from '../messages/detail-utils.js'

export type ReviewSubmitErrorCode =
  | 'instance_not_found'
  | 'definition_not_found'
  | 'definition_invalid'
  | 'step_not_found'
  | 'not_review_step'
  | 'step_not_started'
  | 'not_waiting'
  | 'missing_fields'
  | 'invalid_as_expected'
  | 'invalid_detail'
  | 'detail_too_long'
  | 'already_processed'

export class ReviewSubmitError extends Error {
  constructor(
    public readonly code: ReviewSubmitErrorCode,
    message: string,
    public readonly statusCode: 400 | 403 | 404 = 400,
  ) {
    super(message)
    this.name = 'ReviewSubmitError'
  }
}

export type ReviewStepInfo = {
  instanceId:          string
  stepId:              string
  workflowId:          string
  workflowName:        string
  workflowDescription: string
  stepName:            string
  stepDescription:     string
  owner:               string
  status:              string
  executionRound:      number
  artifactDirectory:   string
  submitted:           boolean
  output:              ReviewOutput | null
}

/**
 * 加载并校验指定节点确实是当前实例里的 review 节点。
 *
 * 调用场景：
 * - 表单详情查询；
 * - 表单提交；
 * - 聊天 JSON review 回调复用完成逻辑前。
 *
 * 注意：
 * - 这里只校验节点存在且类型正确，不判断是否允许提交；
 * - 是否处于 dispatched/running 等待状态由 completeReviewStep 负责。
 */
function loadReview(instanceId: string, stepId: string): {
  definition: WorkflowDefinitionJSON
  step:       ReviewStep
  status:     NonNullable<ReturnType<typeof getStepState>>
} {
  // 表单页和聊天回调都先走同一套节点定位，保证错误语义一致。
  const inst = getInstance(instanceId)
  if (!inst) throw new ReviewSubmitError('instance_not_found', `实例 ${instanceId} 不存在`, 404)

  const defRow = getDefinition(inst.workflow_id)
  if (!defRow) throw new ReviewSubmitError('definition_not_found', `工作流 ${inst.workflow_id} 不存在`, 404)

  let definition: WorkflowDefinitionJSON
  try {
    definition = JSON.parse(defRow.definition)
  } catch {
    throw new ReviewSubmitError('definition_invalid', '工作流定义数据损坏', 400)
  }

  const step = definition.steps.find(s => s.id === stepId)
  if (!step) throw new ReviewSubmitError('step_not_found', `节点 ${stepId} 不存在`, 404)
  if (step.type !== 'review') throw new ReviewSubmitError('not_review_step', `节点 ${stepId} 不是 review 节点`, 400)

  const status = getStepState(instanceId, stepId)
  if (!status) throw new ReviewSubmitError('step_not_started', `节点 ${stepId} 尚未开始`, 400)

  return { definition, step, status }
}

/**
 * 获取 review 表单渲染所需的节点信息。
 *
 * 调用场景：
 * - GET /api/workflow/reviews/:instanceId/:stepId。
 *
 * 注意：
 * - completed 节点会返回 output 用于回显；
 * - 返回 submitted 只用于前端展示，是否允许再次提交仍以后端 completeReviewStep 为准。
 */
export function getReviewStepInfo(instanceId: string, stepId: string): ReviewStepInfo {
  const { definition, step, status } = loadReview(instanceId, stepId)
  // 已完成节点可用于表单回显，但再次提交会被 completeReviewStep 拦截。
  const output = status.output ? JSON.parse(status.output) as ReviewOutput : null
  return {
    instanceId,
    stepId,
    workflowId:          definition.workflowId,
    workflowName:        definition.name,
    workflowDescription: definition.description,
    stepName:            step.name,
    stepDescription:     step.description,
    owner:               step.owner,
    status:              status.status,
    executionRound:      status.execute_seq + 1,
    artifactDirectory:   executionDirectory(instanceId, stepId, status.execute_seq),
    submitted:           status.status === 'completed',
    output,
  }
}

/**
 * 完成 review 节点并保存 ReviewOutput。
 *
 * 调用场景：
 * - 真人表单 POST 提交；
 * - 原聊天 JSON review 回调。
 *
 * 注意：
 * - 仅允许 dispatched/running 状态提交，避免重复提交覆盖已完成输出；
 * - 本函数只更新节点状态，不唤醒 scheduler，调用方提交成功后需要自行 resolveCallback。
 */
export function completeReviewStep(params: {
  instanceId:  string
  stepId:      string
  asExpected:  unknown
  detail:      unknown
  artifacts?:  unknown
}): ReviewOutput {
  const { instanceId, stepId, asExpected, detail } = params
  loadReview(instanceId, stepId)

  // 只允许等待回复中的 review 被完成，防止重复提交覆盖历史结果。
  const state = getStepState(instanceId, stepId)
  if (!state || !['dispatched', 'running'].includes(state.status)) {
    const statusDesc = state ? `当前状态：${state.status}` : '节点不存在'
    throw new ReviewSubmitError('not_waiting', `节点 ${stepId} 不在等待回复状态（${statusDesc}）`, 400)
  }

  if (!asExpected || !detail) {
    throw new ReviewSubmitError('missing_fields', '缺少必填字段：asExpected/detail', 400)
  }
  if (!['是', '否'].includes(asExpected as string)) {
    throw new ReviewSubmitError('invalid_as_expected', 'asExpected 只能是「是」或「否」', 400)
  }
  if (typeof detail !== 'string') {
    throw new ReviewSubmitError('invalid_detail', 'detail 必须是字符串', 400)
  }
  if (detail.length > 1000) {
    throw new ReviewSubmitError('detail_too_long', `detail 超过 1000 字符（当前 ${detail.length} 字符）`, 400)
  }

  const directory = executionDirectory(instanceId, stepId, state.execute_seq)
  let output: ReviewOutput
  try {
    const artifacts = resolveArtifacts(params.artifacts, directory)
    output = {
      asExpected: asExpected as '是' | '否',
      detail: resolveDetailLinks(detail, directory),
      ...(artifacts !== undefined ? { artifacts } : {}),
    }
  } catch (err) {
    if (err instanceof DetailLinkResolveError) {
      throw new ReviewSubmitError('invalid_detail', err.message, 400)
    }
    throw err
  }

  const ok = updateWaitingStepStatus(instanceId, stepId, 'completed', { output })
  if (!ok) {
    const latest = getStepState(instanceId, stepId)
    if (!latest || !['dispatched', 'running'].includes(latest.status)) {
      const statusDesc = latest ? `当前状态：${latest.status}` : '节点不存在'
      throw new ReviewSubmitError('not_waiting', `节点 ${stepId} 不在等待回复状态（${statusDesc}）`, 400)
    }
    throw new ReviewSubmitError('already_processed', `节点 ${stepId} 已被其他请求处理，请刷新查看最新状态`, 400)
  }
  return output
}
