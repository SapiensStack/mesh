/**
 * 工作流级别消息构建
 *
 * 覆盖：
 *   - buildWorkflowCompleteMessage  工作流成功完成通知（#5a）
 *   - buildWorkflowTerminateMessage 工作流终止通知（#5b，发给 createdBy）
 *   - buildWorkflowErrorMessage     节点执行异常导致流程终止（#8）
 *   - buildWorkflowTerminatedNotice 主动终止时通知各执行中 owner（#9）
 */
import { appendWfeMeta } from './wfe-meta.js'

export type WorkflowEndParams = {
  /** 工作流显示名称 */
  name:       string
  instanceId: string
  /** 'success' → 完成，其他 → 终止 */
  status:     'success' | 'failed'
  /** 终止原因（status=failed 时可选） */
  reason?:    string
  /** 引擎自身显示名（写入 meta） */
  selfName:   string
}

/** [wfe] ✅/❌ 工作流「xxx」已成功完成/终止 */
export function buildWorkflowCompleteMessage(p: WorkflowEndParams): string {
  const emoji = p.status === 'success' ? '✅' : '❌'
  const verb  = p.status === 'success' ? '成功完成' : '终止'
  let msg = `[wfe] ${emoji} 工作流「${p.name}」（${p.instanceId}）已${verb}。`
  if (p.reason) msg += `\n\n原因：${p.reason}`
  return appendWfeMeta(msg, {
    type: 'workflow',
    event: p.status === 'success' ? 'completed' : 'failed',
    instanceId: p.instanceId,
    stepId: '',
    selfName: p.selfName,
  })
}

export type WorkflowErrorParams = {
  name:       string
  instanceId: string
  stepId:     string
  stepName:   string
  error:      unknown
  /** 引擎自身显示名（写入 meta） */
  selfName:   string
}

/** [wfe] ❌ 步骤执行异常，流程终止 */
export function buildWorkflowErrorMessage(p: WorkflowErrorParams): string {
  const msg = (
    `[wfe] ❌ 工作流「${p.name}」（${p.instanceId}）在步骤「${p.stepName}」发生异常，流程终止。\n\n` +
    `错误：${String(p.error)}`
  )
  return appendWfeMeta(msg, {
    type: 'workflow',
    event: 'error',
    instanceId: p.instanceId,
    stepId: p.stepId,
    selfName: p.selfName,
  })
}

export type WorkflowTerminatedNoticeParams = {
  name:       string
  instanceId: string
  stepId:     string
  stepType:   'task' | 'review'
  stepName:   string
  reason?:    string
  /** 引擎自身显示名（写入 meta） */
  selfName:   string
}

/** [wfe] ⛔ 通知 owner：工作流已被主动终止，停止当前任务 */
export function buildWorkflowTerminatedNotice(p: WorkflowTerminatedNoticeParams): string {
  const reasonMsg = p.reason ? `，原因：${p.reason}` : ''
  const msg = (
    `[wfe] ⛔ 工作流已被终止\n\n` +
    `工作流「${p.name}」（${p.instanceId}）已终止${reasonMsg}。\n\n` +
    `请停止当前正在执行的任务「${p.stepName}」，无需再回复结果。`
  )
  return appendWfeMeta(msg, {
    type: p.stepType,
    event: 'failed',
    instanceId: p.instanceId,
    stepId: p.stepId,
    selfName: p.selfName,
  })
}
