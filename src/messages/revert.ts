import type { TaskStep, ReviewStep } from '../db/schema.js'
import { appendWfeMeta } from './wfe-meta.js'

export type StepPausedNoticeParams = {
  scene?: 'workflow_pause' | 'revert'
  instanceId: string
  targetStepId?: string
  step: TaskStep | ReviewStep
  reason?: string
  revertedBy?: string
  /** 引擎自身显示名（写入 meta） */
  selfName: string
}

export function buildStepPausedNotice(p: StepPausedNoticeParams): string {
  const scene = p.scene ?? 'revert'
  const kind = p.step.type === 'review' ? '审批' : '任务'
  let msg = scene === 'workflow_pause'
    ? `[wfe] ⏸️ 工作流已暂停，当前${kind}暂停执行\n\n`
    : `[wfe] ⏸️ ${kind}已暂停\n\n`
  msg += `**${kind}名称：** ${p.step.name}\n`
  msg += `**节点：** ${p.instanceId}/${p.step.id}\n`
  if (scene === 'workflow_pause') {
    msg += `\n请暂停处理当前${kind}，暂时不要提交进展或结果。\n工作流恢复后，我会重新发送继续处理通知。`
  } else {
    msg += `**回退目标：** ${p.targetStepId}\n`
    if (p.reason) msg += `**原因：** ${p.reason}\n`
    if (p.revertedBy) msg += `**操作人：** ${p.revertedBy}\n`
    msg += `\n工作流已回退，当前${kind}暂不需要继续提交。等流程再次运行到该节点时，我会通知你继续处理。`
  }
  return appendWfeMeta(msg, {
    type: p.step.type === 'review' ? 'review' : 'task',
    event: 'paused',
    instanceId: p.instanceId,
    stepId: p.step.id,
    selfName: p.selfName,
  })
}
