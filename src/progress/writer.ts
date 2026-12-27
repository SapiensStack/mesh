import fs from 'fs'
import path from 'path'
import type { TaskOutput, ReviewOutput, WorkflowDefinitionJSON, WorkflowRuntime } from '../db/schema.js'
import { Config } from '../config.js'
import { formatStepOutput } from './output.js'
import { initInstanceDirectory, initStepDirectory } from './paths.js'

/** 同目录写临时文件再替换，避免直接覆盖留下截断内容；失败时清理本次临时文件。 */
function replaceProgressFile(filePath: string, content: string): void {
  const temporaryPath = `${filePath}.upgrade-${process.pid}`
  try {
    fs.writeFileSync(temporaryPath, content, { encoding: 'utf-8', mode: 0o644 })
    fs.renameSync(temporaryPath, filePath)
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath)
  }
}

/** 恢复前核对升级标记和节点章节；数据库 synced=true 不能证明文件之后未丢失。 */
export function isUpgradeProgressReady(instanceId: string, target: WorkflowDefinitionJSON, upgradeId: string): boolean {
  const progressPath = path.join(Config.taskLibraryPath, instanceId, 'progress.md')
  if (!fs.existsSync(progressPath)) return false
  const content = fs.readFileSync(progressPath, 'utf-8')
  return content.includes(`<!-- wfe-upgrade:${upgradeId} -->`) && target.steps.every(step => content.includes(`<!-- wfe-step-end:${step.id} -->`))
}

export function syncUpgradeProgress(instanceId: string, oldDefinition: WorkflowDefinitionJSON, target: WorkflowDefinitionJSON, upgrade: WorkflowRuntime['upgrades'][number]): void {
  // 1. 原文件必须存在，不能用新建空进度掩盖历史丢失；升级 ID 用于识别本次幂等写入。
  const progressPath = path.join(Config.taskLibraryPath, instanceId, 'progress.md')
  if (!fs.existsSync(progressPath)) throw new Error('原实例进度文件缺失，请恢复原文件后重试，不以空进度覆盖历史')
  const marker = `<!-- wfe-upgrade:${upgrade.id} -->`
  let content = fs.readFileSync(progressPath, 'utf-8')
  content = content.replace(/^# .* - 进度跟踪$/m, () => `# ${target.name} - 进度跟踪`)
  for (const step of target.steps) {
    // 2. 新节点补章节；已有章节若仅缺结束标记则原地补标记，不覆盖内容或产生重复章节。
    if (!content.includes(`<!-- wfe-step-end:${step.id} -->`)) {
      const sectionStart = content.indexOf(`\n## ${step.id}\n`)
      if (sectionStart === -1) {
        content += `\n## ${step.id}\n\n- 状态：待执行\n\n<!-- wfe-step-end:${step.id} -->\n`
      } else {
        const nextSection = content.indexOf('\n## ', sectionStart + 1)
        const insertAt = nextSection === -1 ? content.length : nextSection
        content = `${content.slice(0, insertAt)}\n<!-- wfe-step-end:${step.id} -->\n${content.slice(insertAt)}`
      }
    }
    // 3. 仅同步已存在的任务文件中的当前说明；原执行记录不动，新节点目录留到首次派发创建。
    // 已执行节点内容不可变由升级入口保证，本函数不重复承担历史约束校验。
    const previous = oldDefinition.steps.find(item => item.id === step.id)
    if (!previous || (previous.name === step.name && ('owner' in previous ? previous.owner : '') === ('owner' in step ? step.owner : '') && previous.description === step.description)) continue
    const taskPath = path.join(Config.taskLibraryPath, instanceId, step.id, 'progress.md')
    if (!fs.existsSync(taskPath)) continue
    let task = fs.readFileSync(taskPath, 'utf-8')
    task = task.replace(/^# .*$/m, () => `# ${step.name}`)
    if ('owner' in step) task = task.replace(/^负责人: .*$/m, () => `负责人: ${step.owner}`)
    if (!task.includes(marker)) task += `\n${marker}\n升级后当前说明：${step.description}\n`
    replaceProgressFile(taskPath, task)
  }
  for (const step of oldDefinition.steps) {
    // 4. 移除的未执行工作只更新展示状态，已有附加资料和历史路径继续保留。
    if (target.steps.some(item => item.id === step.id)) continue
    const escapedId = step.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    content = content.replace(new RegExp(`(## ${escapedId}\\n[\\s\\S]*?- 状态：)[^\\n]*`), '$1升级后移除／不再执行')
  }
  if (!content.includes(marker)) content += `\n${marker}\n流程升级：${upgrade.from} → ${upgrade.to}\n原因：${upgrade.reason}\n本轮恢复位置：${upgrade.frontier.map(point => `${point.stepId}（第 ${point.executeSeq + 1} 轮）`).join('、')}；后续转移使用新图。\n`
  // 5. 升级摘要以 marker 去重，再替换整体文件；中途失败可按相同升级 ID 重试。
  replaceProgressFile(progressPath, content)
}

/**
 * 将节点执行记录追加到工作流 progress.md 对应节点章节。
 * 同步读写在单 WFE 进程内串行执行；若未来支持多副本共享存储，需要增加跨进程文件锁。
 */
function appendWorkflowStepProgress(workflowProgressPath: string, stepId: string, block: string): void {
  const content = fs.readFileSync(workflowProgressPath, 'utf-8')
  const sectionEndMarker = `<!-- wfe-step-end:${stepId} -->`
  const insertAt = content.lastIndexOf(sectionEndMarker)
  if (insertAt === -1) {
    throw new Error(`工作流进度文件中不存在节点章节：${stepId}`)
  }

  const updated = content.slice(0, insertAt) + block + content.slice(insertAt)
  fs.writeFileSync(workflowProgressPath, updated, 'utf-8')
}

/** 初始化工作流目录和 progress.md */
export function initWorkflowProgress(instanceId: string, workflowName: string, stepIds: string[]): string {
  const dir = initInstanceDirectory(instanceId)

  const progressPath = path.join(dir, 'progress.md')
  if (!fs.existsSync(progressPath)) {
    const content = `# ${workflowName} - 进度跟踪\n\n实例ID: ${instanceId}\n\n${stepIds.map(id => `## ${id}\n\n- 状态：待执行\n\n<!-- wfe-step-end:${id} -->\n`).join('\n')}`
    fs.writeFileSync(progressPath, content, { encoding: 'utf-8', mode: 0o644 })
  }

  return progressPath
}

/** 初始化子任务目录和 progress.md */
export function initTaskProgress(instanceId: string, stepId: string, stepName: string, owner: string): string {
  const dir = initStepDirectory(instanceId, stepId)

  const progressPath = path.join(dir, 'progress.md')
  if (!fs.existsSync(progressPath)) {
    const content = `# ${stepName}\n\n负责人: ${owner}\n`
    fs.writeFileSync(progressPath, content, { encoding: 'utf-8', mode: 0o644 })
  }

  return progressPath
}

/** 追加 task 执行记录到 progress.md */
export function appendTaskProgress(
  taskProgressPath: string,
  workflowProgressPath: string,
  stepId: string,
  output: TaskOutput,
  executeSeq: number,
): void {
  const content = `\n---\n\n\`\`\`yaml\nexecuteSeq: ${executeSeq}\nstatus: ${output.status}\nasExpected: ~\n\`\`\`\n\n${formatStepOutput(output)}\n`
  fs.appendFileSync(taskProgressPath, content, 'utf-8')
  appendWorkflowStepProgress(workflowProgressPath, stepId, content)
}

/** 追加 review 结果到 progress.md */
export function appendReviewProgress(
  taskProgressPath: string,
  workflowProgressPath: string,
  stepId: string,
  output: ReviewOutput,
  executeSeq: number,
): void {
  const content = `\n> 审批（执行#${executeSeq}）：asExpected=${output.asExpected}\n>\n> ${formatStepOutput(output)}\n`
  fs.appendFileSync(taskProgressPath, content, 'utf-8')
  appendWorkflowStepProgress(workflowProgressPath, stepId, content)
}

/** 更新工作流 progress.md 中某步骤状态 */
export function updateWorkflowProgress(workflowProgressPath: string, stepId: string, status: string): void {
  let content = fs.readFileSync(workflowProgressPath, 'utf-8')
  const regex = new RegExp(`(## ${stepId}[\\s\\S]*?- 状态：)[^\\n]+`)
  content = content.replace(regex, `$1${status}`)
  fs.writeFileSync(workflowProgressPath, content, 'utf-8')
}
