/**
 * review 节点消息构建
 *
 * 四个场景（dispatch / resume / continue / reminder）除标题和回复引导语外内容完全一致。
 */
import type { ContinueScene, MessageScene } from './task.js'
import type { ReplyMode } from '../db/schema.js'
import { buildExecutionBlock, buildPathBlock, buildReviewFormatBlock } from './format-templates.js'
import { appendWfeMeta } from './wfe-meta.js'

export type ReviewMessageParams = {
  scene:                MessageScene
  instanceId:           string
  stepId:               string
  executeSeq:           number
  stepName:             string
  stepDescription?:     string
  /** 待审批内容（上一环节 task/review 的完整输出） */
  pendingContent?:      string
  taskProgressPath:     string
  workflowProgressPath: string
  workflowReportPath:   string
  stepReportPath:       string
  selfName:             string
  groupId?:             string
  workflowName?:        string
  workflowDescription?: string
  reviewFormUrl?:       string
  continueScene?:       ContinueScene
  replyMode?:           ReplyMode
  /** 回滚目标节点收到的回滚原因原文。 */
  revertReason?:        string
  /** 发起回滚的操作人。 */
  revertedBy?:          string
}

function replyPrefix(scene: MessageScene, groupId?: string): string {
  const inChannel = groupId ? '在群里' : '私聊'
  switch (scene) {
    case 'dispatch': return `\n\n完成后请${inChannel}回复（消息体以 **@{selfName}** 开头）：`
    case 'resume':   return `\n\n如已完成请${inChannel}重新汇报（消息体以 **@{selfName}** 开头）：`
    case 'continue': return `\n\n请${inChannel}继续处理审批，完成后回复（消息体以 **@{selfName}** 开头）：`
    case 'reminder': return `\n\n如有意见，请${inChannel}回复（消息体以 **@{selfName}** 开头）：`
  }
}

/** 向 Agent 明确当前节点提交审批结果前是否需要用户确认。 */
function replyModeHint(replyMode: ReplyMode): string {
  return replyMode === 'auto'
    ? `\n\n**回复模式：自动。** 需要回复工作流时，无需向用户确认，直接按以下格式回复。`
    : `\n\n**回复模式：手动。** 回复工作流前，必须先向用户确认是否提交；确认后再按以下格式回复。`
}

export function buildReviewMessage(p: ReviewMessageParams): string {
  const {
    scene, instanceId, stepId, stepName, stepDescription,
    pendingContent, taskProgressPath, workflowProgressPath,
    workflowReportPath, stepReportPath, selfName, groupId,
    workflowName, workflowDescription, reviewFormUrl,
    continueScene = 'revert', replyMode = 'manual', revertReason, revertedBy,
  } = p

  const titles: Record<MessageScene, string> = {
    dispatch: `[wfe] 🔍 审批请求`,
    resume:   `[wfe] 🔄 引擎重启恢复，请继续处理审批`,
    continue: `[wfe] ▶️ 工作流已恢复，请继续处理审批`,
    reminder: `[wfe] ⏰ 审批进展提醒`,
  }

  let msg: string
  if (scene === 'resume' || scene === 'continue') {
    msg = `${titles[scene]}「${stepName}」（${instanceId}/${stepId}）\n\n`
  } else {
    msg = `${titles[scene]}\n\n`
  }

  // 背景需求块（标题之后、审批项目之前）
  if (workflowName || workflowDescription) {
    msg += `**背景需求**\n`
    if (workflowName)        msg += `**工作流：** ${workflowName}\n`
    if (workflowDescription) msg += `${workflowDescription}\n`
    msg += `\n---\n\n`
  }

  if (scene === 'continue') {
    msg += continueScene === 'workflow_resume'
      ? `工作流此前已暂停，现已恢复。\n请检查暂停前的审批上下文、待审批内容和相关报告，继续处理当前审批。\n\n`
      : `请先检查上游回退节点的最新变更内容，包括产出的文档、任务需求描述、工作流报告和节点报告中的更新，再继续处理当前审批。\n\n`
  }

  if (revertReason || revertedBy) {
    msg += `**回滚信息**\n`
    if (revertReason) msg += `**回滚原因（原文）：**\n${revertReason}\n`
    if (revertedBy) msg += `**操作人：** ${revertedBy}\n`
    msg += `\n---\n\n`
  }

  msg += `**审批项目：** ${stepName}\n`

  if (stepDescription) msg += `**任务描述：** ${stepDescription}\n`

  if (pendingContent) {
    msg += `\n**待审批内容：**\n${pendingContent}\n`
  }

  msg += buildPathBlock(taskProgressPath, workflowProgressPath, workflowReportPath, stepReportPath)
  msg += buildExecutionBlock(instanceId, stepId, p.executeSeq)

  if (reviewFormUrl) {
    const actionText: Record<MessageScene, string> = {
      dispatch: '请点击审批表单填写审批意见',
      resume:   '如已完成请点击审批表单重新查看或提交审批意见',
      continue: '请继续处理审批，完成后点击审批表单填写审批意见',
      reminder: '如有意见，请点击审批表单填写审批意见',
    }
    msg += `\n\n${actionText[scene]}：${reviewFormUrl}`
    msg += `\n\n表单只需填写 **asExpected**（是/否）和 **detail**（审批意见）。`
  } else {
    msg += replyModeHint(replyMode)
    const hint = replyPrefix(scene, groupId).replace(/{selfName}/g, selfName)
    msg += hint
    msg += `\n` + buildReviewFormatBlock(instanceId, stepId, selfName, taskProgressPath)
  }

  return appendWfeMeta(msg, {
    type: 'review',
    event: scene,
    ...(workflowName ? { workflowName } : {}),
    stepName,
    instanceId,
    stepId,
    selfName,
  })
}
