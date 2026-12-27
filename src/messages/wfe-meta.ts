import { appendSabioMeta } from '@sanguinius/sabio-client-sdk'

export type WfeMetaType = 'task' | 'review' | 'workflow' | 'other'
export type WfeMetaEvent =
  | 'dispatch'
  | 'resume'
  | 'continue'
  | 'reminder'
  | 'completed'
  | 'failed'
  | 'paused'
  | 'timeout'
  | 'error'

/**
 * 每条 WFE 消息都必须携带完整上下文字段。
 * 没有天然对应值的字段（如工作流级消息的 stepId）填空字符串。
 */
export type WfeMetaFields = {
  type: WfeMetaType
  event: WfeMetaEvent
  instanceId: string
  stepId: string
  selfName: string
  workflowName?: string
  stepName?: string
}

export function appendWfeMeta(content: string, fields: WfeMetaFields): string {
  return appendSabioMeta(content, { namespace: 'wfe', version: 1, fields })
}
