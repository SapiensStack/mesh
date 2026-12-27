import { appendWfeMeta } from './wfe-meta.js'

/** 节点回复成功回执所需的上下文。 */
export interface CallbackSuccessParams {
  instanceId: string
  stepId: string
  stepType: 'task' | 'review'
  selfName: string
}

/** 构建节点 owner 回复被成功处理后的回执消息。 */
export function buildCallbackSuccessMessage(params: CallbackSuccessParams): string {
  return appendWfeMeta('[wfe] 回复已成功处理，流程将继续执行。', {
    type: params.stepType,
    event: 'completed',
    instanceId: params.instanceId,
    stepId: params.stepId,
    selfName: params.selfName,
  })
}
