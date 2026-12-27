/**
 * 超时催报消息构建（#13）
 */
import { appendWfeMeta } from './wfe-meta.js'

export type TimeoutNudgeParams = {
  workflowName: string
  instanceId:   string
  stepName:     string
  stepId:       string
  stepType:     'task' | 'review'
  /** 引擎自身显示名（写入 meta） */
  selfName:     string
}

/** [wfe] ⏰ 超时催报 */
export function buildTimeoutNudgeMessage(p: TimeoutNudgeParams): string {
  const msg = (
    `[wfe] ⏰ 超时催报\n\n` +
    `工作流「${p.workflowName}」（${p.instanceId}）中的步骤「${p.stepName}」已超过 3 天未完成。\n\n` +
    `步骤ID：${p.stepId}\n\n` +
    `如已完成请重新汇报结果。`
  )
  return appendWfeMeta(msg, {
    type: p.stepType,
    event: 'timeout',
    instanceId: p.instanceId,
    stepId: p.stepId,
    selfName: p.selfName,
  })
}
