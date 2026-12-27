/**
 * 进展查询
 *
 * 提供两种输出：
 *   - buildProgressData：结构化数据（供 HTTP / MCP handler 使用）
 *   - buildProgressText：格式化文本（供 teamchat 定时提醒使用）
 */

import * as defaultRepo from '../db/repository.js'
import type { WorkflowDefinitionJSON, TaskStep, ReviewStep, TaskOutput, ReviewOutput } from '../db/schema.js'

type QueryRepo = Pick<typeof defaultRepo, 'getInstance' | 'getDefinition' | 'getAllStepStates' | 'getLatestRunningInstance'>

// ── 结构化数据类型 ────────────────────────────────────────────

export type StepProgress = {
  stepId:     string
  name:       string
  type:       string
  owner?:     string
  status:     string
  executeSeq: number | null
  output:     unknown
}

export type ProgressData = {
  instanceId:   string
  workflowName: string
  status:       string
  steps:        StepProgress[]
}

// ── 核心：结构化数据 ──────────────────────────────────────────

/**
 * 通过 instanceId 或 workflowId 查询进展，返回结构化数据。
 * 返回 null 表示实例不存在或定义缺失。
 */
export function buildProgressData(
  params: { instanceId: string; workflowId?: never } | { workflowId: string; instanceId?: never },
  repo: QueryRepo = defaultRepo,
): ProgressData | null {
  let instanceId: string

  if ('workflowId' in params && params.workflowId && !params.instanceId) {
    const inst = repo.getLatestRunningInstance(params.workflowId)
    if (!inst) return null
    instanceId = inst.instance_id
  } else {
    instanceId = params.instanceId!
  }

  const instance = repo.getInstance(instanceId)
  if (!instance) return null

  const defRow = repo.getDefinition(instance.workflow_id)
  if (!defRow) return null

  const definition: WorkflowDefinitionJSON = JSON.parse(defRow.definition)
  const stepStates = repo.getAllStepStates(instanceId)
  const stateMap   = new Map(stepStates.map(s => [s.step_id, s]))

  const steps: StepProgress[] = []
  for (const step of definition.steps) {
    if (step.type === 'start' || step.type === 'end' || step.type === 'condition') continue

    const state = stateMap.get(step.id)
    let output: unknown = null
    if (state?.output) {
      try { output = JSON.parse(state.output) } catch { /* ignore */ }
    }

    steps.push({
      stepId:     step.id,
      name:       step.name,
      type:       step.type,
      owner:      (step as TaskStep | ReviewStep).owner,
      status:     state?.status ?? 'pending',
      executeSeq: state?.execute_seq ?? null,
      output,
    })
  }

  return {
    instanceId,
    workflowName: definition.name,
    status:       instance.status,
    steps,
  }
}

// ── 格式化文本（基于结构化数据） ──────────────────────────────

const STATUS_ICON: Record<string, string> = {
  pending:    '⬜',
  dispatched: '⏳',
  running:    '🔄',
  completed:  '✅',
  failed:     '❌',
}

const STATUS_LABEL: Record<string, string> = {
  pending:    '待执行',
  dispatched: '执行中',
  running:    '执行中',
  completed:  '已完成',
  failed:     '失败',
}

/**
 * 通过 instanceId 或 workflowId 查询进展，返回格式化文本。
 * 返回 null 表示实例不存在或定义缺失。
 */
export function buildProgressText(
  params: { instanceId: string; workflowId?: never } | { workflowId: string; instanceId?: never },
  repo: QueryRepo = defaultRepo,
): string | null {
  const data = buildProgressData(params, repo)
  if (!data) return null

  const lines: string[] = [
    `[wfe] 📊 工作流进展：${data.workflowName}`,
    `实例ID：${data.instanceId}`,
    '',
  ]

  for (const step of data.steps) {
    const icon  = STATUS_ICON[step.status]  ?? '⬜'
    const label = STATUS_LABEL[step.status] ?? step.status
    const seq   = step.executeSeq != null ? `执行#${step.executeSeq + 1}` : ''

    lines.push(`${icon} ${step.stepId}（${step.name}）— ${label}`)
    if (step.owner || seq) {
      lines.push(`   负责人：${step.owner ?? ''}${seq ? ` | ${seq}` : ''}`)
    }

    if (step.output) {
      const detail = (step.output as TaskOutput).detail ?? (step.output as ReviewOutput).detail
      if (detail) {
        const excerpt = String(detail).slice(0, 80).replace(/\n/g, ' ')
        lines.push(`   > ${excerpt}${String(detail).length > 80 ? '…' : ''}`)
      }
    }

    lines.push('')
  }

  return lines.join('\n').trimEnd()
}
