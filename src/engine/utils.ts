/**
 * 工作流引擎层共用工具函数
 */

import type { TaskOutput, ReviewOutput, WorkflowDefinitionJSON } from '../db/schema.js'
import type { Graph } from './graph.js'
import type * as defaultRepo from '../db/repository.js'
import { formatStepOutput } from '../progress/output.js'
import { executionDirectory } from '../progress/paths.js'

type UpstreamOutput = {
  depId: string
  name: string
  output: TaskOutput | ReviewOutput
  execute_seq: number
}

/**
 * 沿当前轮已生效的 normal/condition 入边收集最近的 task/review 输出。
 *
 * 并行场景下不能用全局 created_at 最新记录（会错取其他并行链的输出），
 * 必须沿图入边精确定位本链路最近的 task/review 节点。
 */
export function getUpstreamOutputs(
  stepId: string,
  instanceId: string,
  graph: Graph,
  definition: WorkflowDefinitionJSON,
  repo: Pick<typeof defaultRepo, 'getStepState'>,
): UpstreamOutput[] {
  const stepMap = new Map(definition.steps.map(s => [s.id, s]))
  const results: UpstreamOutput[] = []
  const visited = new Set<string>()
  const stack = [stepId]

  while (stack.length > 0) {
    const currentId = stack.pop()!
    if (visited.has(currentId)) continue
    visited.add(currentId)
    const step = stepMap.get(currentId)
    if (!step) continue

    if (step.id !== stepId && (step.type === 'task' || step.type === 'review')) {
      const state = repo.getStepState(instanceId, step.id)
      if (!state?.output) continue
      try {
        const output = JSON.parse(state.output) as TaskOutput | ReviewOutput
        if ('detail' in output) {
          results.push({ depId: step.id, name: step.name, output, execute_seq: state.execute_seq })
        }
      } catch { /* skip */ }
      continue
    }

    const inputs = graph.inEdges(step.id)
      .filter(edge => (edge.kind === 'normal' || edge.kind === 'condition')
        && edge.status === 'passed'
        && repo.getStepState(instanceId, edge.from)?.status === 'completed')
      .sort((first, second) => second.from.localeCompare(first.from))
    for (const edge of inputs) {
      if (!visited.has(edge.from)) {
        stack.push(edge.from)
      }
    }
  }

  return results
}

export function formatUpstreamOutputs(outputs: UpstreamOutput[], instanceId: string): string | undefined {
  return outputs.length ? outputs.map(item => {
    const result = 'status' in item.output ? `**status：** ${item.output.status}` : `**asExpected：** ${item.output.asExpected}`
    const directory = executionDirectory(instanceId, item.depId, item.execute_seq)
    return `### ${item.name}（${item.depId}，执行#${item.execute_seq + 1}）\n**上游交付目录（只读参考）：** \`${directory}\`\n${result}\n\n${formatStepOutput(item.output)}`
  }).join('\n\n') : undefined
}
