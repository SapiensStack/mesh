/**
 * 回调格式错误消息构建（#10 #11 #12）
 *
 * 覆盖四种错误场景：
 *   - buildStrictCallbackConfirmationHint strict 模式下疑似回调需二次确认
 *   - buildJsonParseErrorHint    JSON 解析失败
 *   - buildTaskFormatErrorHint   task 汇报字段校验失败
 *   - buildReviewFormatErrorHint review 汇报字段校验失败
 */

import {
  buildTaskFormatBlock,
  buildTaskFormatBlockSimple,
  buildReviewFormatBlock,
  buildReviewFormatBlockSimple,
  buildUnknownTypeFormatBlock,
  buildGenericFormatBlock,
} from './format-templates.js'

// ── strict 模式疑似回调确认 ──────────────────────────────────────

export type StrictCallbackConfirmationParams = {
  selfName: string
  json: string
}

/** strict 模式发现正文内嵌合法回调 JSON 时，要求发送者用独立协议消息确认。 */
export function buildStrictCallbackConfirmationHint(p: StrictCallbackConfirmationParams): string {
  return (
    `[wfe] 检测到疑似工作流回复，但消息未严格遵守回调格式，因此本次未处理，也未推进工作流。\n\n` +
    `如果你确认要提交，请将以下内容作为一条独立消息原样回复：消息必须以 @${p.selfName} 开头，JSON 前后不要添加任何说明文字。\n\n` +
    `\`\`\`json\n@${p.selfName} ${p.json}\n\`\`\`\n\n` +
    `如果这只是示例、计划或引用，无需回复。`
  )
}

// ── JSON 解析错误（#10）──────────────────────────────────────────

export type JsonParseErrorParams = {
  selfName:   string
  selfId:     string
  /** 精确场景：已知 instanceId + stepId + 节点类型 */
  precise?: {
    instanceId:       string
    stepId:           string
    stepType:         'task' | 'review' | 'unknown'
    /** stepType 为 task/review 时可传入，用于 detail 外链提示 */
    taskProgressPath?: string
  }
}

/** JSON 解析失败时的格式提示 */
export function buildJsonParseErrorHint(p: JsonParseErrorParams): string {
  const { selfName, selfId, precise } = p

  let formatHint: string

  if (precise) {
    const { instanceId, stepId, stepType, taskProgressPath } = precise
    if (stepType === 'task' && taskProgressPath) {
      formatHint = buildTaskFormatBlock(instanceId, stepId, selfName, taskProgressPath)
    } else if (stepType === 'task') {
      formatHint = buildTaskFormatBlockSimple(instanceId, stepId, selfName)
    } else if (stepType === 'review' && taskProgressPath) {
      formatHint = buildReviewFormatBlock(instanceId, stepId, selfName, taskProgressPath)
    } else if (stepType === 'review') {
      formatHint = buildReviewFormatBlockSimple(instanceId, stepId, selfName)
    } else {
      formatHint = buildUnknownTypeFormatBlock(instanceId, stepId, selfName)
    }
  } else {
    // 拿不到 instanceId/stepId，给通用格式（用占位符代替真实 ID）
    formatHint = buildGenericFormatBlock(selfName)
  }

  return `[wfe] 格式错误：消息不是合法 JSON，请按以下格式重新回复（@${selfName} 或 @${selfId} 均可）：\n\n${formatHint}`
}

// ── task 字段校验错误（#11）──────────────────────────────────────

export type TaskFormatErrorKind =
  | 'missing_fields'
  | 'invalid_status'
  | 'detail_too_long'

export type TaskFormatErrorParams = {
  kind:             TaskFormatErrorKind
  taskProgressPath: string  // 进度文件路径（用于 detail_too_long 外链提示）
  detailLength?:    number  // kind=detail_too_long 时必填
}

/** task 汇报格式校验失败提示 */
export function buildTaskFormatErrorHint(p: TaskFormatErrorParams): string {
  switch (p.kind) {
    case 'missing_fields':
      return `[wfe] 格式错误：task 汇报缺少必填字段（status、detail），请重新汇报。`
    case 'invalid_status':
      return `[wfe] 格式错误：status 只能是「进行中 / 成功」。任务失败或阻塞时请汇报进行中并向需求发起人求助，禁止提交失败终态。`
    case 'detail_too_long':
      return (
        `[wfe] 格式错误：detail 内容超过 1000 字符限制（当前 ${p.detailLength} 字符）。` +
        `请将详细报告写入派发消息指定的本轮交付目录，通过 \`artifacts: [{"name":"详细报告","path":"./report.md"}]\` 登记，detail 只保留摘要。进度文件（\`${p.taskProgressPath}\`）只读，不是交付目录。`
      )
  }
}

// ── review 字段校验错误（#12）────────────────────────────────────

export type ReviewFormatErrorKind =
  | 'missing_fields'
  | 'invalid_as_expected'
  | 'detail_too_long'

export type ReviewFormatErrorParams = {
  kind:             ReviewFormatErrorKind
  taskProgressPath: string  // 进度文件路径（用于 detail_too_long 外链提示）
  detailLength?:    number  // kind=detail_too_long 时必填
}

/** review 汇报格式校验失败提示 */
export function buildReviewFormatErrorHint(p: ReviewFormatErrorParams): string {
  switch (p.kind) {
    case 'missing_fields':
      return `[wfe] 格式错误：review 汇报缺少必填字段（asExpected、detail），请重新汇报。`
    case 'invalid_as_expected':
      return `[wfe] 格式错误：asExpected 必须是「是 / 否」之一。`
    case 'detail_too_long':
      return (
        `[wfe] 格式错误：detail 内容超过 1000 字符限制（当前 ${p.detailLength} 字符）。` +
        `请将审批报告写入派发消息指定的本轮交付目录，通过 \`artifacts: [{"name":"审批说明","path":"./review-notes.md"}]\` 登记，detail 只保留摘要。进度文件（\`${p.taskProgressPath}\`）只读，不是交付目录。`
      )
  }
}
