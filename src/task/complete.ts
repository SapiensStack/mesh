import { executionDirectory } from '../progress/paths.js'
import { resolveArtifacts } from '../progress/artifacts.js'
import { getDefinition, getInstance, getStepState, updateWaitingStepStatus } from '../db/repository.js'
import type { ExtraReplyField, TaskOutput, TaskStep, WorkflowDefinitionJSON } from '../db/schema.js'
import { DetailLinkResolveError, resolveDetailLinks } from '../messages/detail-utils.js'
import { hasRevisionInput, REVISION_RESPONSE_FIELD_NAME } from './revision.js'

export type TaskSubmitErrorCode =
  | 'instance_not_found'
  | 'definition_not_found'
  | 'definition_invalid'
  | 'step_not_found'
  | 'not_task_step'
  | 'step_not_started'
  | 'not_waiting'
  | 'missing_fields'
  | 'invalid_status'
  | 'failure_not_allowed'
  | 'invalid_detail'
  | 'detail_too_long'
  | 'missing_extra_field'
  | 'invalid_extra_field'
  | 'already_processed'

export class TaskSubmitError extends Error {
  constructor(
    public readonly code: TaskSubmitErrorCode,
    message: string,
    public readonly statusCode: 400 | 403 | 404 = 400,
  ) {
    super(message)
    this.name = 'TaskSubmitError'
  }
}

export type TaskStepInfo = {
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
  extraReplyFields:    ExtraReplyField[]
  revisionRequired:    boolean
  output:              TaskOutput | null
}

/** 解析当前轮次持久化的输入，损坏数据按无注入处理。 */
function parseInjectInput(raw: string | null): Record<string, string> | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as Record<string, string>
  } catch {
    return null
  }
}

function loadTask(instanceId: string, stepId: string): {
  definition: WorkflowDefinitionJSON
  step:       TaskStep
  status:     NonNullable<ReturnType<typeof getStepState>>
} {
  const inst = getInstance(instanceId)
  if (!inst) throw new TaskSubmitError('instance_not_found', `实例 ${instanceId} 不存在`, 404)

  const defRow = getDefinition(inst.workflow_id)
  if (!defRow) throw new TaskSubmitError('definition_not_found', `工作流 ${inst.workflow_id} 不存在`, 404)

  let definition: WorkflowDefinitionJSON
  try {
    definition = JSON.parse(defRow.definition)
  } catch {
    throw new TaskSubmitError('definition_invalid', '工作流定义数据损坏', 400)
  }

  const step = definition.steps.find(s => s.id === stepId)
  if (!step) throw new TaskSubmitError('step_not_found', `节点 ${stepId} 不存在`, 404)
  if (step.type !== 'task') throw new TaskSubmitError('not_task_step', `节点 ${stepId} 不是 task 节点`, 400)

  const status = getStepState(instanceId, stepId)
  if (!status) throw new TaskSubmitError('step_not_started', `节点 ${stepId} 尚未开始`, 400)

  return { definition, step, status }
}

export function getTaskStepInfo(instanceId: string, stepId: string): TaskStepInfo {
  const { definition, step, status } = loadTask(instanceId, stepId)
  const output = status.output ? JSON.parse(status.output) as TaskOutput : null
  const revisionRequired = hasRevisionInput(parseInjectInput(status.inject_input))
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
    extraReplyFields:    step.extraReplyFields ?? [],
    revisionRequired,
    output,
  }
}

export function completeTaskStep(params: {
  instanceId: string
  stepId:     string
  status:     unknown
  detail:     unknown
  fields?:    Record<string, unknown>
  artifacts?: unknown
}): TaskOutput {
  const { instanceId, stepId, status, detail, fields = {} } = params
  const { definition, step } = loadTask(instanceId, stepId)

  const state = getStepState(instanceId, stepId)
  if (!state || !['dispatched', 'running'].includes(state.status)) {
    const statusDesc = state ? `当前状态：${state.status}` : '节点不存在'
    throw new TaskSubmitError('not_waiting', `节点 ${stepId} 不在等待回复状态（${statusDesc}）`, 400)
  }

  if (!status || !detail) {
    throw new TaskSubmitError('missing_fields', '缺少必填字段：status/detail', 400)
  }
  if (status === '失败') {
    throw new TaskSubmitError(
      'failure_not_allowed',
      `禁止提交 task 失败终态：本次提交未保存，节点保持等待回复，不会调度后续节点。` +
      `请改用 status=进行中，在 detail 中如实说明阻塞，并通过 teamchat 向需求发起人 ${definition.requirementFrom} 求助、知会流程创建者 ${definition.createdBy}；` +
      `实际满足完成条件后才能提交成功，取消、终止或调整流程须由有权限的创建者或管理员处理。`,
      400,
    )
  }
  if (!['进行中', '成功'].includes(status as string)) {
    throw new TaskSubmitError('invalid_status', 'status 只能是「进行中 / 成功」，任务阻塞时请汇报进行中并向需求发起人求助', 400)
  }
  if (typeof detail !== 'string') {
    throw new TaskSubmitError('invalid_detail', 'detail 必须是字符串', 400)
  }
  if (detail.length > 1000) {
    throw new TaskSubmitError('detail_too_long', `detail 超过 1000 字符（当前 ${detail.length} 字符）`, 400)
  }

  const extraFields: Record<string, unknown> = {}
  const revisionRequired = hasRevisionInput(parseInjectInput(state.inject_input))
  const revisionResponse = fields[REVISION_RESPONSE_FIELD_NAME]
  if (revisionRequired && status === '成功' && (
    typeof revisionResponse !== 'string' || revisionResponse.trim().length === 0
  )) {
    throw new TaskSubmitError(
      'missing_extra_field',
      `回复格式错误：缺少必填字段 ${REVISION_RESPONSE_FIELD_NAME}（逐项说明打回意见的处理动作与验证证据）`,
      400,
    )
  }
  if (revisionRequired && revisionResponse !== undefined) {
    extraFields[REVISION_RESPONSE_FIELD_NAME] = revisionResponse
  }

  for (const field of step.extraReplyFields ?? []) {
    let val = fields[field.name]
    if (field.required && status !== '进行中' && val === undefined) {
      throw new TaskSubmitError('missing_extra_field', `回复格式错误：缺少必填字段 ${field.name}（${field.description}）`, 400)
    }
    if (val !== undefined && field.type === 'number') {
      if (typeof val === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(val)) val = Number(val)
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new TaskSubmitError('invalid_extra_field', `回复格式错误：字段 ${field.name} 必须为有限数字`, 400)
      }
    }
    if (val !== undefined) extraFields[field.name] = val
  }

  const directory = executionDirectory(instanceId, stepId, state.execute_seq)
  let output: TaskOutput
  try {
    for (const [key, value] of Object.entries(extraFields)) {
      if (typeof value === 'string') extraFields[key] = resolveDetailLinks(value, directory)
    }
    const artifacts = resolveArtifacts(params.artifacts, directory)
    output = {
      status: status as TaskOutput['status'],
      detail: resolveDetailLinks(detail, directory),
      ...extraFields,
      ...(artifacts !== undefined ? { artifacts } : {}),
    }
  } catch (err) {
    if (err instanceof DetailLinkResolveError) {
      throw new TaskSubmitError('invalid_detail', err.message, 400)
    }
    throw err
  }

  const nextState = status === '进行中' ? 'running' : 'completed'
  const ok = updateWaitingStepStatus(instanceId, stepId, nextState, { output })
  if (!ok) {
    const latest = getStepState(instanceId, stepId)
    if (!latest || !['dispatched', 'running'].includes(latest.status)) {
      const statusDesc = latest ? `当前状态：${latest.status}` : '节点不存在'
      throw new TaskSubmitError('not_waiting', `节点 ${stepId} 不在等待回复状态（${statusDesc}）`, 400)
    }
    throw new TaskSubmitError('already_processed', `节点 ${stepId} 已被其他请求处理，请刷新查看最新状态`, 400)
  }
  return output
}
