/**
 * 工作流有向图
 *
 * 边类型：
 *   - 'normal'    : dependsOn 声明的普通依赖边
 *   - 'condition' : condition 节点 branch.goto 声明的条件跳转边
 *   - 'error'     : onError 声明的异常跳转边
 *
 * 边状态：
 *   - 'unreach' : 尚未到达
 *   - 'passed'  : 已通过（上游节点正常完成）
 *   - 'skipped' : 已跳过（条件未命中 或 上游被跳过）
 */

import type { WorkflowDefinitionJSON, WorkflowStep } from '../db/schema.js'

// ── 类型定义 ──────────────────────────────────────────────────

export type EdgeKind   = 'normal' | 'condition' | 'error'
export type EdgeStatus = 'unreach' | 'passed' | 'skipped'

export type Edge = {
  from:   string
  to:     string
  kind:   EdgeKind
  status: EdgeStatus
  /** condition 边专用：标记是 gotoOnYes 还是 gotoOnNo */
  branch?: 'yes' | 'no'
}

export type Graph = {
  /** 所有节点（step id 集合） */
  nodes: Set<string>
  /** 所有边 */
  edges: Edge[]
  /** 快速查询：某节点的所有入边 */
  inEdges:  (nodeId: string) => Edge[]
  /** 快速查询：某节点的所有出边 */
  outEdges: (nodeId: string) => Edge[]
}

// ── 构图 ──────────────────────────────────────────────────────

export function buildGraph(definition: WorkflowDefinitionJSON): Graph {
  const nodes = new Set<string>(definition.steps.map(s => s.id))
  const edges: Edge[] = []

  // 先收集所有 condition/error 显式边（from->to），dependsOn 与之重复时跳过，
  // 避免同一对节点存在两条边导致 canExecute 读到错误的边状态。
  const explicitEdgeKeys = new Set<string>()
  for (const step of definition.steps) {
    if (step.type === 'condition') {
      const cond = step as Extract<WorkflowStep, { type: 'condition' }>
      for (const t of cond.gotoOnYes) explicitEdgeKeys.add(`${cond.id}->${t}`)
      for (const t of cond.gotoOnNo)  explicitEdgeKeys.add(`${cond.id}->${t}`)
    }
    if (step.onError) {
      explicitEdgeKeys.add(`${step.id}->${step.onError}`)
    }
  }

  for (const step of definition.steps) {
    // 普通依赖边（dependsOn）：跳过已被 condition/error 边覆盖的重复边
    for (const depId of step.dependsOn ?? []) {
      if (!explicitEdgeKeys.has(`${depId}->${step.id}`)) {
        edges.push({ from: depId, to: step.id, kind: 'normal', status: 'unreach' })
      }
    }

    // 条件跳转边（condition gotoOnYes / gotoOnNo）
    if (step.type === 'condition') {
      const cond = step as Extract<WorkflowStep, { type: 'condition' }>
      for (const t of cond.gotoOnYes) edges.push({ from: cond.id, to: t, kind: 'condition', branch: 'yes', status: 'unreach' })
      for (const t of cond.gotoOnNo)  edges.push({ from: cond.id, to: t, kind: 'condition', branch: 'no',  status: 'unreach' })
    }

    // 异常跳转边（onError）
    if (step.onError) {
      edges.push({ from: step.id, to: step.onError, kind: 'error', status: 'unreach' })
    }
  }

  return {
    nodes,
    edges,
    inEdges:  (id) => edges.filter(e => e.to   === id),
    outEdges: (id) => edges.filter(e => e.from === id),
  }
}

// ── Tarjan SCC（强连通分量） ──────────────────────────────────

/**
 * Tarjan 强连通分量算法（迭代版，避免深递归栈溢出）。
 *
 * 只考虑 normal + condition 边（error 边允许回指，排除在外）。
 *
 * 返回所有 SCC 列表；size > 1 的 SCC 表示存在真正的环路。
 * （self-loop 即 from === to 的边，size=1 但有自环，调用方按需判断）
 */
export function findSCCs(graph: Graph): Array<Set<string>> {
  // 只取 normal + condition 边
  const relevantEdges = graph.edges.filter(e => e.kind === 'normal' || e.kind === 'condition')

  // 邻接表
  const adj = new Map<string, string[]>()
  for (const id of graph.nodes) adj.set(id, [])
  for (const e of relevantEdges) adj.get(e.from)!.push(e.to)

  let index = 0
  const indices   = new Map<string, number>()
  const lowlinks  = new Map<string, number>()
  const onStack   = new Map<string, boolean>()
  const stack: string[] = []
  const sccs: Array<Set<string>> = []

  // 迭代版 Tarjan，用显式调用栈代替递归
  for (const startId of graph.nodes) {
    if (indices.has(startId)) continue

    // frame: { nodeId, neighborIdx, parentIndex }
    const callStack: Array<{ nodeId: string; neighborIdx: number }> = []
    callStack.push({ nodeId: startId, neighborIdx: 0 })
    indices.set(startId, index)
    lowlinks.set(startId, index)
    index++
    stack.push(startId)
    onStack.set(startId, true)

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]
      const { nodeId } = frame
      const neighbors = adj.get(nodeId)!

      if (frame.neighborIdx < neighbors.length) {
        const w = neighbors[frame.neighborIdx++]

        if (!indices.has(w)) {
          // 未访问过的邻居：入栈，相当于递归调用
          callStack.push({ nodeId: w, neighborIdx: 0 })
          indices.set(w, index)
          lowlinks.set(w, index)
          index++
          stack.push(w)
          onStack.set(w, true)
        } else if (onStack.get(w)) {
          // 已在栈上：更新 lowlink
          lowlinks.set(nodeId, Math.min(lowlinks.get(nodeId)!, indices.get(w)!))
        }
      } else {
        // 当前节点的所有邻居都处理完了（相当于递归返回）
        callStack.pop()

        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].nodeId
          lowlinks.set(parent, Math.min(lowlinks.get(parent)!, lowlinks.get(nodeId)!))
        }

        // 如果是 SCC 的根节点，弹出这个 SCC
        if (lowlinks.get(nodeId) === indices.get(nodeId)) {
          const scc = new Set<string>()
          while (true) {
            const w = stack.pop()!
            onStack.set(w, false)
            scc.add(w)
            if (w === nodeId) break
          }
          sccs.push(scc)
        }
      }
    }
  }

  return sccs
}

// ── 边状态查询工具 ────────────────────────────────────────────

/**
 * 某节点是否可以执行（基于入边状态）
 *
 * join 节点（all 模式）：
 *   - 忽略 fromStepId，扫描所有入边（不区分类型）
 *   - 所有入边均 'passed' → 'yes'
 *   - 任意一条入边为 'skipped' → 'skipped'（短路）
 *   - 否则 → 'no'（继续等待）
 *
 * 普通节点（any 模式，保持原有逻辑不变）：
 *   - 只看从 fromStepId 出发的那条入边：passed → yes，skipped → skipped，其他 → no
 *   - start 节点无入边，直接可执行
 *
 * 只有 error 入边（不构成执行依赖）→ 'yes'（由调度器负责仅在 error 发生时触发）
 */
export function canExecute(
  graph: Graph,
  step: WorkflowStep,
  fromStepId?: string,
): 'yes' | 'no' | 'skipped' {
  const inEdges = graph.inEdges(step.id)

  // 没有入边（start 节点），直接可执行
  if (inEdges.length === 0) return 'yes'

  // join 节点：all 模式，忽略 fromStepId，扫描所有入边
  if (step.type === 'join') {
    for (const e of inEdges) {
      if (e.status === 'skipped') return 'skipped'  // 任意一条 skipped → 短路
    }
    if (inEdges.every(e => e.status === 'passed')) return 'yes'
    return 'no'  // 还有 unreach → 继续等待
  }

  // 普通节点：any 模式，只看 fromStepId 对应的入边
  // 有入边时 fromStepId 必填，缺少说明调用方错误
  if (!fromStepId) throw new Error(`canExecute: fromStepId is required for step '${step.id}' which has in-edges`)

  const triggerEdge = inEdges.find(e => e.from === fromStepId)
  if (!triggerEdge) return 'no'
  if (triggerEdge.status === 'passed')  return 'yes'
  if (triggerEdge.status === 'skipped') return 'skipped'
  return 'no'
}


