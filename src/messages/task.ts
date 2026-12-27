/**
 * task 节点消息构建
 *
 * 四个场景（dispatch / resume / continue / reminder）除标题和回复引导语外内容完全一致。
 */
import type { ExtraReplyField, ReplyMode } from '../db/schema.js'
import { buildExecutionBlock, buildPathBlock, buildTaskFormatBlock } from './format-templates.js'
import { appendWfeMeta } from './wfe-meta.js'

export type MessageScene = 'dispatch' | 'resume' | 'continue' | 'reminder'
export type ContinueScene = 'workflow_resume' | 'revert'

export type TaskMessageParams = {
  scene:                MessageScene
  instanceId:           string
  stepId:               string
  executeSeq:           number
  stepName:             string
  stepDescription?:     string
  injectInput?:         Record<string, string>
  extraReplyFields?:    ExtraReplyField[]
  revisionRequired?:    boolean
  taskProgressPath:     string
  workflowProgressPath: string
  workflowReportPath:   string
  stepReportPath:       string
  selfName:             string
  groupId?:             string   // 有值则提示群聊 @，否则私聊
  workflowName?:        string
  workflowDescription?: string
  requirementFrom:      string
  createdBy:            string
  pendingContent?:      string
  taskFormUrl?:         string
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
    case 'dispatch': return `\n\n请${inChannel}回复（消息体以 **@{selfName}** 开头）：`
    case 'resume':   return `\n\n如已完成请${inChannel}重新汇报（消息体以 **@{selfName}** 开头）：`
    case 'continue': return `\n\n请${inChannel}继续处理，完成后回复（消息体以 **@{selfName}** 开头）：`
    case 'reminder': return `\n\n如有进展，请${inChannel}回复（消息体以 **@{selfName}** 开头）：`
  }
}

/** 向 Agent 明确当前节点提交结果前是否需要用户确认。 */
function replyModeHint(replyMode: ReplyMode): string {
  return replyMode === 'auto'
    ? `\n\n**回复模式：自动。** 需要回复工作流时，无需向用户确认，直接按以下格式回复。`
    : `\n\n**回复模式：手动。** 回复工作流前，必须先向用户确认是否提交；确认后再按以下格式回复。`
}

export function buildTaskMessage(p: TaskMessageParams): string {
  const {
    scene, instanceId, stepId, stepName, stepDescription,
    injectInput, extraReplyFields, revisionRequired = false, taskProgressPath, workflowProgressPath,
    workflowReportPath, stepReportPath, selfName, groupId,
    workflowName, workflowDescription, pendingContent, taskFormUrl,
    continueScene = 'revert', replyMode = 'manual', revertReason, revertedBy,
  } = p

  const titles: Record<MessageScene, string> = {
    dispatch: `[wfe] 📋 任务派发`,
    resume:   `[wfe] 🔄 引擎重启恢复，请继续执行任务`,
    continue: `[wfe] ▶️ 工作流已恢复，请继续执行任务`,
    reminder: `[wfe] ⏰ 任务进展提醒`,
  }

  let msg = `${titles[scene]}\n\n`
  if (scene === 'resume' || scene === 'continue') {
    msg = `${titles[scene]}「${stepName}」（${instanceId}/${stepId}）\n\n`
  }

  // 背景需求块（标题之后、任务名称之前）
  if (workflowName || workflowDescription) {
    msg += `**背景需求**\n`
    if (workflowName)        msg += `**工作流：** ${workflowName}\n`
    if (workflowDescription) msg += `${workflowDescription}\n`
    msg += `\n---\n\n`
  }

  if (scene === 'continue') {
    msg += continueScene === 'workflow_resume'
      ? `工作流此前已暂停，现已恢复。\n请检查暂停前的任务进度、工作区内容、相关文档和报告，继续处理当前任务。\n\n`
      : `请先检查上游回退节点的最新变更内容，包括产出的文档、任务需求描述、工作流报告和节点报告中的更新，再继续处理当前任务。\n\n`
  }

  if (revertReason || revertedBy) {
    msg += `**回滚信息**\n`
    if (revertReason) msg += `**回滚原因（原文）：**\n${revertReason}\n`
    if (revertedBy) msg += `**操作人：** ${revertedBy}\n`
    msg += `\n---\n\n`
  }

  if (injectInput && Object.keys(injectInput).length > 0) {
    msg += `**必须处理的打回意见（本轮最高优先级验收条件）**\n`
    msg += `开始执行前必须完整阅读并逐项处理以下意见；本轮要求与原任务描述冲突时，以本轮打回意见为准。\n`
    for (const [key, value] of Object.entries(injectInput)) msg += `\n### ${key}\n${value}\n`
    msg += `\n未逐项处理完成不得提交 \`status=成功\`；无法处理时按下方阻塞求助规则汇报。\n`
    msg += `提交成功时必须在 \`revisionResponse\` 中逐项说明处理动作与验证证据。\n\n---\n\n`
  }

  msg += `**任务名称：** ${stepName}\n`

  if (stepDescription) msg += `**任务描述：** ${stepDescription}\n`

  if (pendingContent) {
    msg += `\n**上游节点输出：**\n${pendingContent}\n`
  }

  msg += `\n**阻塞汇报与求助（适用于自动和手动回复模式）：**\n`
  msg += `任务遇到失败、权限不足、依赖缺失或需求未决时，不要提交 \`status=失败\` 的终态回复，也不要把未完成写成成功。按本节点回复模式向工作流提交 \`status=进行中\`，在 detail 中如实说明阻塞；进行中汇报可暂不填写尚未产出的必填额外交付字段。\n`
  msg += `通过 teamchat 向需求发起人 \`${p.requirementFrom}\` 反馈求助`
  if (p.createdBy !== p.requirementFrom) msg += `，同时知会流程创建者 \`${p.createdBy}\``
  msg += `。求助须包含实例 \`${instanceId}\`、节点 \`${stepId}\`、阻塞事实、已尝试处理及证据、交付影响，以及需要的决策、资源或权限；求助消息不是工作流终态回复。\n`
  msg += `等待指导期间节点保持进行中，不得为推进流程提交成功。收到指导后继续执行，满足完成条件才能回复成功；取消、终止或调整流程须交由有权限的创建者或管理员处理，需求发起人身份不自动授予流程操作权限。\n`

  msg += buildPathBlock(taskProgressPath, workflowProgressPath, workflowReportPath, stepReportPath)
  msg += buildExecutionBlock(instanceId, stepId, p.executeSeq)

  if (taskFormUrl) {
    const actionText: Record<MessageScene, string> = {
      dispatch: '请点击任务反馈表单填写节点输出',
      resume:   '如已完成请点击任务反馈表单重新查看或提交节点输出',
      continue: '请继续处理任务，完成后点击任务反馈表单填写节点输出',
      reminder: '如有进展，请点击任务反馈表单填写节点输出',
    }
    msg += `\n\n${actionText[scene]}：${taskFormUrl}`
    msg += `\n\n任务反馈表单可填写 **status**（进行中/成功）、**detail**（输出内容）`
    if (extraReplyFields && extraReplyFields.length > 0) {
      msg += `，以及本节点配置的额外字段。`
    } else {
      msg += `。`
    }
  } else {
    msg += replyModeHint(replyMode)
    const hint = replyPrefix(scene, groupId).replace(/{selfName}/g, selfName)
    msg += hint
    msg += `\n` + buildTaskFormatBlock(instanceId, stepId, selfName, taskProgressPath, extraReplyFields, revisionRequired)
  }

  return appendWfeMeta(msg, {
    type: 'task',
    event: scene,
    ...(workflowName ? { workflowName } : {}),
    stepName,
    instanceId,
    stepId,
    selfName,
  })
}
