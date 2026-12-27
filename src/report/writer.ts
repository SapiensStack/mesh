/**
 * report.md 写入工具
 *
 * 写两个地方：
 *   - {instanceId}/report.md        实例级汇报记录
 *   - {instanceId}/{stepId}/report.md  节点级上级指导意见（有 stepFeedbacks 时）
 */

import fs from 'fs'
import path from 'path'
import { Config } from '../config.js'
import { initInstanceDirectory, initStepDirectory } from '../progress/paths.js'

export type StepFeedback = {
  stepId:  string
  content: string
}

/**
 * 追加一次汇报到实例级 report.md，返回本次汇报序号。
 */
export function appendWorkflowReport(params: {
  instanceId:    string
  workflowName:  string
  submittedBy:   string
  summary:       string
  stepFeedbacks: StepFeedback[]
}): number {
  const { instanceId, workflowName, submittedBy, summary, stepFeedbacks } = params

  const dir = initInstanceDirectory(instanceId)

  const filePath = path.join(dir, 'report.md')

  // 计算当前是第几次汇报
  let reportNo = 1
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, 'utf-8')
    const matches  = existing.match(/^## 第(\d+)次汇报/gm)
    if (matches) reportNo = matches.length + 1
  } else {
    // 初始化文件头
    fs.writeFileSync(filePath, `# 汇报记录 - ${workflowName}\n\n`, { encoding: 'utf-8', mode: 0o644 })
  }

  const now     = formatDateTime(new Date())
  const stepIds = stepFeedbacks.map(f => f.stepId)

  let block = `## 第${reportNo}次汇报\n\n`
  block += `**汇报时间：** ${now}\n`
  block += `**汇报人：** ${submittedBy}\n\n`
  block += `${summary}\n`
  if (stepIds.length > 0) {
    block += `\n**涉及节点意见：** ${stepIds.join(', ')}\n`
  }
  block += `\n---\n\n`

  fs.appendFileSync(filePath, block, 'utf-8')

  return reportNo
}

/**
 * 追加节点级指导意见到 {instanceId}/{stepId}/report.md。
 */
export function appendStepReport(params: {
  instanceId:  string
  stepId:      string
  stepName:    string
  reportNo:    number
  reportedAt:  string   // 已格式化的时间字符串
  content:     string
}): void {
  const { instanceId, stepId, stepName, reportNo, reportedAt, content } = params

  const dir = initStepDirectory(instanceId, stepId)

  const filePath = path.join(dir, 'report.md')

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `# 上级指导意见 - ${stepName}\n\n`, { encoding: 'utf-8', mode: 0o644 })
  }

  const block = `## 来自第${reportNo}次汇报（${reportedAt}）\n\n${content}\n\n---\n\n`
  fs.appendFileSync(filePath, block, 'utf-8')
}

/**
 * 返回实例级 report.md 路径（不论文件是否存在）。
 */
export function workflowReportPath(instanceId: string): string {
  return path.join(Config.taskLibraryPath, instanceId, 'report.md')
}

/**
 * 返回节点级 report.md 路径（不论文件是否存在）。
 */
export function stepReportPath(instanceId: string, stepId: string): string {
  return path.join(Config.taskLibraryPath, instanceId, stepId, 'report.md')
}

// ── 工具函数 ─────────────────────────────────────────────────

function formatDateTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
