/**
 * 定时汇报提醒消息构建（#7）
 */
import { appendWfeMeta } from './wfe-meta.js'

export type ReportReminderParams = {
  workflowName:    string
  instanceId:      string
  reporter:        string
  requirementFrom?: string
  /** 引擎自身显示名（写入 meta） */
  selfName:        string
}

/** [wfe] ⏰ 定时汇报提醒 */
export function buildReportReminderMessage(p: ReportReminderParams): string {
  const { workflowName, instanceId, reporter, requirementFrom } = p
  const targetText = requirementFrom
    ? `需求提出人 \`${requirementFrom}\``
    : '你的上级'
  const msg = (
    `[wfe] ⏰ 定时汇报提醒\n\n` +
    `工作流「${workflowName}」（${instanceId}）到了汇报时间。\n\n` +
    `⚠️ 此条提醒是一次独立的汇报任务。**无论之前是否已向需求提出人或上级汇报、是否正在等待回复，收到此消息后必须重新发起一次完整的汇报流程，不得跳过或延迟。**\n\n` +
    `请按以下步骤执行：\n\n` +
    `**步骤一：** 调用 MCP 工具 \`workflow_progress\` 查询当前进展\n` +
    `\`\`\`json\n{ "instanceId": "${instanceId}" }\n\`\`\`\n\n` +
    `**步骤二：** 整理进展后，使用 \`teamchat_send\` 工具发给${targetText}，征求指导意见，等待回复。若需求提出人不可用，再发给你的上级。\n\n` +
    `**步骤三：** 收到需求提出人或上级意见后，调用 MCP 工具 \`workflow_report\` 提交汇报记录\n` +
    `\`\`\`json\n{ "instanceId": "${instanceId}", "submittedBy": "${reporter}", "summary": "整体进展 + 需求提出人/上级意见", "stepFeedbacks": [{ "stepId": "节点ID", "content": "节点级指导意见" }] }\n\`\`\`\n\n` +
    `⚠️ 严禁跳过步骤二，不得自行伪造或省略需求提出人/上级意见直接提交。`
  )
  return appendWfeMeta(msg, {
    type: 'workflow',
    event: 'reminder',
    instanceId,
    stepId: '',
    selfName: p.selfName,
  })
}
