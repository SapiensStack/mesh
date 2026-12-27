/**
 * 消息格式模版片段
 *
 * 供 task.ts / review.ts / callback-error.ts 复用，避免重复字符串。
 */
import path from 'path'
import { existsSync } from 'fs'
import type { ExtraReplyField } from '../db/schema.js'
import { executionDirectory } from '../progress/paths.js'

export function buildExecutionBlock(instanceId: string, stepId: string, executeSeq: number): string {
  return `\n\n**当前执行轮次：** ${executeSeq + 1}\n**本轮交付目录：** \`${executionDirectory(instanceId, stepId, executeSeq)}\`\n报告须写入本轮目录，并通过可选字段 \`artifacts: [{"name":"交接报告","path":"./handoff-report.md"}]\` 登记；无文件交付可省略。相对路径基于本轮目录解析；交付物不得复用其他轮次文件，detail 可引用历史参考资料。progress.md 仅作进度参考，不是交付目录。`
}

// ── 路径信息块 ────────────────────────────────────────────────────

export function buildPathBlock(
  taskProgressPath: string,
  workflowProgressPath: string,
  workflowReportPath: string,
  stepReportPath: string,
): string {
  const link = (p: string) => `[${path.basename(p)}](${p})`
  let s = `\n**进度文件（只读参考，勿修改）：** ${link(taskProgressPath)}\n**工作流进度（只读参考，勿修改）：** ${link(workflowProgressPath)}`
  if (existsSync(workflowReportPath)) s += `\n**工作流汇报：** ${link(workflowReportPath)}`
  if (existsSync(stepReportPath))     s += `\n**节点指导意见：** ${link(stepReportPath)}`
  s += `\n\n> 消息仅附上一环节的交接输出，更早环节的输出请查询工作流进度文件。progress.md 由 WFE 自动维护，agent 只读取参考，不要编辑、覆盖或追加内容。`
  return s
}

// ── task 回复格式块 ───────────────────────────────────────────────

/** task JSON 示例行（不含字段说明） */
function taskJsonLine(
  instanceId: string,
  stepId: string,
  selfName: string,
  type: string = 'task',
  extraReplyFields?: ExtraReplyField[],
  revisionRequired = false,
): string {
  const base = `{"instanceId":"${instanceId}","stepId":"${stepId}","type":"${type}","status":"成功","detail":"你的输出内容"`
  const extra = (extraReplyFields ?? []).map(field => `,${JSON.stringify(field.name)}:${field.type === 'number' ? '0' : JSON.stringify(field.description)}`).join('')
  const revision = revisionRequired ? `,"revisionResponse":"逐项说明打回意见的处理动作与验证证据"` : ''
  return `> 请将下方内容作为一条独立消息回复：@ 必须位于消息开头，JSON 前后不要添加说明文字。\n\n\`\`\`json\n@${selfName} ${base}${extra}${revision}}\n\`\`\``
}

/** task status 字段说明 */
const TASK_STATUS_HINT =
  `\n\n**status 说明：**\n- \`进行中\`：任务仍在执行或遇到阻塞，可多次汇报阶段进展；阻塞时须向需求发起人求助\n- \`成功\`：任务已全部完成\n- 引擎禁止提交 \`失败\` 终态，拒绝后不保存该次输出、不完成节点、不调度后续；应改用进行中汇报阻塞并求助\n- **artifacts**（选填）：\`[{"name":"报告","path":"./report.md"}]\`，文件须存在且位于派发消息指定的本轮交付目录内`

/**
 * 生成 task 回复 JSON 示例 + status/detail 字段说明（含进度文件外链提示）。
 *
 * @param instanceId      工作流实例 ID
 * @param stepId          节点 ID
 * @param selfName        引擎名称（用于 @ 前缀）
 * @param taskProgressPath 进度文件路径（用于 detail 外链示例）
 */
export function buildTaskFormatBlock(
  instanceId: string,
  stepId: string,
  selfName: string,
  taskProgressPath: string,
  extraReplyFields?: ExtraReplyField[],
  revisionRequired = false,
): string {
  let s = (
    taskJsonLine(instanceId, stepId, selfName, 'task', extraReplyFields, revisionRequired) +
    TASK_STATUS_HINT +
    `\n\n**detail 说明：**\n- 推荐使用 markdown 格式，内容请控制在 1000 字符以内。较长报告写入本轮交付目录，通过 artifacts 登记；detail 可引用历史和其他节点的参考资料。进度文件（\`${taskProgressPath}\`）只读。`
  )
  if (extraReplyFields && extraReplyFields.length > 0) {
    s += `\n\n**额外字段说明：**\n- 示例中的额外字段值仅为说明占位，提交时按实际类型填写：数字和布尔值不要加引号，例如 \`"bugCount":0\`、\`"passed":true\`。`
    for (const f of extraReplyFields) {
      const req = f.required ? '（必填）' : '（选填）'
      s += `\n- **${f.name}**${req}${f.type === 'number' ? '（数字，示例 0 仅为占位，请填写真实值）' : ''}：${f.description}`
    }
  }
  if (revisionRequired) {
    s += `\n\n**整改结果说明：**\n- **revisionResponse**（status=成功时必填）：逐项说明打回意见的处理动作与验证证据`
  }
  return s
}

/**
 * 生成 task 回复 JSON 示例 + status 字段说明（无进度文件路径的简化版）。
 */
export function buildTaskFormatBlockSimple(
  instanceId: string,
  stepId: string,
  selfName: string,
): string {
  return taskJsonLine(instanceId, stepId, selfName) + TASK_STATUS_HINT
}

// ── review 回复格式块 ─────────────────────────────────────────────

/** review JSON 示例行（不含字段说明） */
function reviewJsonLine(instanceId: string, stepId: string, selfName: string, type: string = 'review'): string {
  return `> 请将下方内容作为一条独立消息回复：@ 必须位于消息开头，JSON 前后不要添加说明文字。\n\n\`\`\`json\n@${selfName} {"instanceId":"${instanceId}","stepId":"${stepId}","type":"${type}","asExpected":"是","detail":"你的审批意见"}\n\`\`\``
}

/** review asExpected 字段说明（单行） */
const REVIEW_AS_EXPECTED_HINT =
  `\n\n**字段说明：**\n- **asExpected**：\`是\`（通过）/ \`否\`（打回）\n- **artifacts**（选填）：\`[{"name":"报告","path":"./report.md"}]\`，文件须存在且位于派发消息指定的本轮交付目录内`

/**
 * 生成 review 回复 JSON 示例 + asExpected/detail 字段说明（含进度文件外链提示）。
 *
 * @param instanceId      工作流实例 ID
 * @param stepId          节点 ID
 * @param selfName        引擎名称（用于 @ 前缀）
 * @param taskProgressPath 进度文件路径（用于 detail 外链示例）
 */
export function buildReviewFormatBlock(
  instanceId: string,
  stepId: string,
  selfName: string,
  taskProgressPath: string,
): string {
  return (
    reviewJsonLine(instanceId, stepId, selfName) +
    REVIEW_AS_EXPECTED_HINT +
    `\n- **detail**：审批意见，推荐使用 markdown 格式，内容请控制在 1000 字符以内；详细报告写入本轮交付目录并通过 artifacts 登记。进度文件（\`${taskProgressPath}\`）只读。`
  )
}

/**
 * 生成 review 回复 JSON 示例 + asExpected 字段说明（无进度文件路径的简化版）。
 */
export function buildReviewFormatBlockSimple(
  instanceId: string,
  stepId: string,
  selfName: string,
): string {
  return reviewJsonLine(instanceId, stepId, selfName) + REVIEW_AS_EXPECTED_HINT
}

// ── unknown type 格式块（instanceId/stepId 已知，但 type 未知） ────

/**
 * 生成 unknown type 格式提示（task + review 两段，用真实 instanceId/stepId，type 用占位符）。
 * 适用于 JSON 解析失败但已知 instanceId/stepId、stepType 仍为 unknown 的场景。
 */
export function buildUnknownTypeFormatBlock(
  instanceId: string,
  stepId: string,
  selfName: string,
): string {
  return (
    buildTaskFormatBlockSimple(instanceId, stepId, selfName) +
    `\n\n或\n\n` +
    buildReviewFormatBlockSimple(instanceId, stepId, selfName)
  )
}

// ── 通用格式块（instanceId/stepId 未知时） ────────────────────────

/**
 * 生成通用格式提示（task + review 两段，用占位符代替真实 ID）。
 */
export function buildGenericFormatBlock(selfName: string): string {
  const iid = '实例 ID'
  const sid = '节点 ID'
  return (
    buildTaskFormatBlockSimple(iid, sid, selfName) +
    `\n\n或\n\n` +
    buildReviewFormatBlockSimple(iid, sid, selfName)
  )
}
