/**
 * WorkflowDag — 工作流 DAG 可视化组件（React + SVG + dagre + d3-zoom）
 * 模板、定义和执行详情共用布局；执行状态仅影响展示，不参与布局计算
 */
import { useEffect, useRef, useMemo, useCallback } from 'react'
import dagre from 'dagre'
import { select } from 'd3-selection'
import { zoom as d3Zoom, zoomIdentity } from 'd3-zoom'
import type { ZoomBehavior, D3ZoomEvent } from 'd3-zoom'
import type { WfeStep } from '../data/sampleDefinition'
import { stepStatusLabels, type EdgeState, type StepState } from '../services/instanceApi'

// ── 常量 ──────────────────────────────────────────────────────

const NODE_W    = 120
const NODE_H    = 38
const DIAMOND_H = NODE_H * 1.5
const DIAMOND_W = NODE_W * 1.1

const STEP_TYPE_ICON: Record<string, string> = {
  start: '▶', task: '📋', review: '👁', validate: '✔', condition: '◇', join: '⊕', end: '⏹',
}
const NODE_TYPE_COLOR: Record<string, string> = {
  start:     '#6366f1',
  end:       '#6366f1',
  task:      '#3b82f6',
  review:    '#8b5cf6',
  validate:  '#06b6d4',
  condition: '#f59e0b',
  join:      '#14b8a6',
}
const STEP_STATUS_BORDER_COLOR: Partial<Record<StepState['status'], string>> = {
  running: '#fbbf24', dispatched: '#fbbf24', paused: '#38bdf8', completed: '#22c55e', failed: '#ef4444',
}

// ── 类型 ──────────────────────────────────────────────────────

interface DagNode {
  id: string; name: string; type: string; x: number; y: number
}
interface DagEdge {
  id: string; path: string; color: string; marker: string
  source: string; target: string
  points: { x: number; y: number }[]
  label?: string; labelX: number; labelY: number
}
interface GraphBounds { cx: number; cy: number; w: number; h: number }

// ── 工具函数 ──────────────────────────────────────────────────

function diamondPoints(w: number, h: number) {
  const hw = w / 2, hh = h / 2
  return `0,${-hh} ${hw},0 0,${hh} ${-hw},0`
}
function truncate(s: string, n: number) { return s.length > n ? s.slice(0, n) + '…' : s }

// ── 布局计算（纯函数，与渲染分离）────────────────────────────

export function buildDag(steps: WfeStep[]): { nodes: DagNode[]; edges: DagEdge[]; bounds: GraphBounds } {
  if (steps.length === 0) return { nodes: [], edges: [], bounds: { cx: 0, cy: 0, w: 0, h: 0 } }

  const stepMap = new Map(steps.map(step => [step.id, step]))
  type EdgeRaw = { from: string; to: string; label?: string }
  const edgeMap = new Map<string, EdgeRaw>()
  const addEdge = (from: string, to: string, label?: string) => {
    if (!stepMap.has(from) || !stepMap.has(to)) return
    const key = JSON.stringify([from, to, label ?? ''])
    edgeMap.set(key, { from, to, label })
  }
  const branchPairs = new Set<string>()
  for (const step of steps) {
    if (step.type === 'condition') {
      for (const target of step.gotoOnYes ?? []) addEdge(step.id, target, 'Yes')
      for (const target of step.gotoOnNo ?? []) addEdge(step.id, target, 'No')
    }
    if (step.onError) addEdge(step.id, step.onError, 'Error')
  }
  for (const edge of edgeMap.values()) branchPairs.add(JSON.stringify([edge.from, edge.to]))
  for (const step of steps) {
    for (const dependency of step.dependsOn ?? []) {
      if (!branchPairs.has(JSON.stringify([dependency, step.id]))) addEdge(dependency, step.id)
    }
  }
  const edgeList = [...edgeMap.values()]
  const graph = new dagre.graphlib.Graph({ multigraph: true })
  graph.setGraph({
    rankdir: 'TB', ranker: 'network-simplex', acyclicer: 'greedy',
    ranksep: 64, nodesep: 48, edgesep: 24, marginx: 32, marginy: 32,
  })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const step of steps) {
    graph.setNode(step.id, {
      width: step.type === 'condition' ? DIAMOND_W : NODE_W,
      height: step.type === 'condition' ? DIAMOND_H : NODE_H,
    })
  }
  edgeList.forEach((edge, index) => {
    graph.setEdge(edge.from, edge.to, {
      weight: edge.label === 'No' || edge.label === 'Error' ? 1 : 8,
      width: edge.label ? 36 : 0,
      height: edge.label ? 18 : 0,
      labelpos: 'c',
    }, String(index))
  })
  dagre.layout(graph)

  const nodes: DagNode[] = steps.map(step => ({
    id: step.id, name: step.name ?? step.id, type: step.type,
    x: graph.node(step.id).x, y: graph.node(step.id).y,
  }))
  const edges: DagEdge[] = edgeList.map((edge, index) => {
    const routed = graph.edge(edge.from, edge.to, String(index))
    const points = routed.points.map(point => ({ ...point }))
    const attachToShape = (pointIndex: number, nextIndex: number, stepId: string) => {
      if (stepMap.get(stepId)?.type !== 'condition') return
      const node = graph.node(stepId)
      const next = points[nextIndex]
      const deltaX = next.x - node.x
      const deltaY = next.y - node.y
      const scale = 1 / (Math.abs(deltaX) / (DIAMOND_W / 2) + Math.abs(deltaY) / (DIAMOND_H / 2))
      points[pointIndex] = { x: node.x + deltaX * scale, y: node.y + deltaY * scale }
    }
    attachToShape(0, 1, edge.from)
    attachToShape(points.length - 1, points.length - 2, edge.to)
    const color = edge.label === 'Yes' ? '#22c55e' : edge.label === 'No' ? '#ef4444' : edge.label === 'Error' ? '#f97316' : '#94a3b8'
    const marker = edge.label === 'Yes' ? 'wf-arrow-yes' : edge.label === 'No' ? 'wf-arrow-no' : edge.label === 'Error' ? 'wf-arrow-err' : 'wf-arrow'
    return {
      id: String(index),
      source: edge.from, target: edge.to,
      path: points.map((point, pointIndex) => `${pointIndex === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' '),
      points, color, marker, label: edge.label,
      labelX: routed.x ?? 0, labelY: routed.y ?? 0,
    }
  })
  const horizontalExtents = nodes.flatMap(node => {
    const halfWidth = node.type === 'condition' ? DIAMOND_W / 2 : NODE_W / 2
    return [node.x - halfWidth, node.x + halfWidth]
  })
  const verticalExtents = nodes.flatMap(node => {
    const halfHeight = node.type === 'condition' ? DIAMOND_H / 2 : NODE_H / 2
    return [node.y - halfHeight, node.y + halfHeight]
  })
  for (const edge of edges) {
    horizontalExtents.push(...edge.points.map(point => point.x))
    verticalExtents.push(...edge.points.map(point => point.y))
    if (edge.label) {
      horizontalExtents.push(edge.labelX - 18, edge.labelX + 18)
      verticalExtents.push(edge.labelY - 9, edge.labelY + 9)
    }
  }
  const minX = Math.min(...horizontalExtents), maxX = Math.max(...horizontalExtents)
  const minY = Math.min(...verticalExtents), maxY = Math.max(...verticalExtents)
  const bounds: GraphBounds = { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w: maxX - minX, h: maxY - minY }
  return { nodes, edges, bounds }
}

// ── 组件 ──────────────────────────────────────────────────────

interface Props {
  steps: WfeStep[]
  selectedStepId?: string | null
  onSelectStep?: (id: string | null) => void
  stepStates?: Record<string, StepState>
  edgeStates?: EdgeState[]
}

export default function WorkflowDag({ steps, selectedStepId, onSelectStep, stepStates, edgeStates }: Props) {
  const svgRef = useRef<SVGSVGElement>(null)
  const gRef   = useRef<SVGGElement>(null)
  const zoomRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null)

  const { nodes, edges, bounds } = useMemo(() => buildDag(steps), [steps])

  const applyFitView = useCallback(() => {
    if (!svgRef.current || !zoomRef.current) return
    const svgW = svgRef.current.clientWidth  || 600
    const svgH = svgRef.current.clientHeight || 400
    const b = bounds, pad = 60
    const s = Math.max(0.08, Math.min((svgW - pad * 2) / (b.w || 1), (svgH - pad * 2) / (b.h || 1), 1.2))
    select<SVGSVGElement, unknown>(svgRef.current)
      .call(zoomRef.current.transform,
        zoomIdentity.translate(svgW / 2 - b.cx * s, svgH / 2 - b.cy * s).scale(s))
  }, [bounds])

  useEffect(() => {
    if (!svgRef.current || !gRef.current) return
    const svgSel = select<SVGSVGElement, unknown>(svgRef.current)
    const gSel   = select<SVGGElement, unknown>(gRef.current)

    const zb = d3Zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.08, 4])
      .on('zoom', (event: D3ZoomEvent<SVGSVGElement, unknown>) => {
        gSel.attr('transform', event.transform.toString())
      })
    zoomRef.current = zb
    svgSel.call(zb)
    applyFitView()
    const observer = new ResizeObserver(applyFitView)
    observer.observe(svgRef.current)
    return () => {
      observer.disconnect()
      svgSel.on('.zoom', null)
    }
  }, [applyFitView])

  const zoomBy = (factor: number) => {
    if (!svgRef.current || !zoomRef.current) return
    select<SVGSVGElement, unknown>(svgRef.current)
      .call(zoomRef.current.scaleBy, factor)
  }

  return (
    <div className="relative w-full h-full overflow-hidden">
      <svg ref={svgRef} className="w-full h-full" style={{ display: 'block', touchAction: 'none' }}
           onClick={(e) => { if (e.target === svgRef.current || (e.target as SVGElement).tagName === 'svg') onSelectStep?.(null) }}>
        <defs>
          {[
            { id: 'wf-arrow',     fill: '#94a3b8' },
            { id: 'wf-arrow-yes', fill: '#22c55e' },
            { id: 'wf-arrow-no',  fill: '#ef4444' },
            { id: 'wf-arrow-err', fill: '#f97316' },
          ].map(m => (
            <marker key={m.id} id={m.id} markerWidth="8" markerHeight="8" refX="8" refY="3" orient="auto">
              <path d="M0,0 L0,6 L8,3 z" fill={m.fill} />
            </marker>
          ))}
        </defs>

        <g ref={gRef}>
          {/* 背景点击区：取消选中 */}
          <rect x="-9999" y="-9999" width="19998" height="19998" fill="transparent"
                onClick={() => onSelectStep?.(null)} />
          {/* 边 */}
          {edges.map(edge => {
            const kind = edge.label === 'Yes' || edge.label === 'No' ? 'condition' : edge.label === 'Error' ? 'error' : 'normal'
            const branch = edge.label === 'Yes' ? 'yes' : edge.label === 'No' ? 'no' : null
            const state = edgeStates?.find(state => state.from_step_id === edge.source && state.to_step_id === edge.target
              && state.kind === kind && state.branch === branch)
            return (
              <g key={edge.id}>
                <path d={edge.path} fill="none" stroke={edge.color}
                      strokeWidth={state?.status === 'passed' ? 2.5 : 1.5} markerEnd={`url(#${edge.marker})`}
                      strokeDasharray={state && state.status !== 'passed' ? '5,4' : undefined}
                      opacity={state && state.status !== 'passed' ? 0.3 : 0.75} />
                {edge.label && (
                  <text x={edge.labelX} y={edge.labelY} textAnchor="middle"
                        dominantBaseline="central" fontSize="10" fill={edge.color} fontWeight="500"
                        stroke="var(--color-base-100)" strokeWidth="4" paintOrder="stroke">
                    {edge.label}
                  </text>
                )}
              </g>
            )
          })}

          {/* 节点 */}
          {nodes.map(node => {
            const isSelected = selectedStepId === node.id
            const state = stepStates?.[node.id]
            const color = NODE_TYPE_COLOR[node.type] ?? '#94a3b8'
            const strokeColor = isSelected ? '#fff' : STEP_STATUS_BORDER_COLOR[state?.status ?? 'pending'] ?? 'rgba(0,0,0,0.18)'
            const strokeW = isSelected ? 2.5 : 1.5

            return (
              <g key={node.id}
                 data-step-id={node.id}
                 role="button"
                 tabIndex={0}
                 aria-label={node.name}
                 aria-pressed={isSelected}
                 transform={`translate(${node.x},${node.y})`}
                 style={{ cursor: 'pointer' }}
                 onKeyDown={event => {
                   if (event.key === 'Enter' || event.key === ' ') {
                     event.preventDefault()
                     onSelectStep?.(isSelected ? null : node.id)
                   }
                 }}
                 onClick={() => onSelectStep?.(isSelected ? null : node.id)}>
                <title>{node.name}{stepStates ? ` · ${stepStatusLabels[state?.status ?? 'pending']}` : ''}</title>

                {/* 选中光晕 */}
                {isSelected && node.type !== 'condition' && (
                  <rect x={-NODE_W / 2 - 4} y={-NODE_H / 2 - 4}
                        width={NODE_W + 8} height={NODE_H + 8}
                        rx={node.type === 'start' || node.type === 'end' ? (NODE_H + 8) / 2 : 8}
                        fill="none" stroke="#fff" strokeWidth="1.5" opacity={0.35} />
                )}

                {node.type === 'start' || node.type === 'end' ? (
                  <rect x={-NODE_W / 2} y={-NODE_H / 2} width={NODE_W} height={NODE_H}
                        rx={NODE_H / 2} fill={color} stroke={strokeColor} strokeWidth={strokeW} />
                ) : node.type === 'condition' ? (
                  <polygon points={diamondPoints(DIAMOND_W, DIAMOND_H)}
                           fill={color} stroke={strokeColor} strokeWidth={strokeW} />
                ) : (
                  <rect x={-NODE_W / 2} y={-NODE_H / 2} width={NODE_W} height={NODE_H}
                        rx="6" fill={color} stroke={strokeColor} strokeWidth={strokeW} />
                )}

                <text x="0" y="-3" textAnchor="middle" fontSize="11" fill="white"
                      style={{ userSelect: 'none', pointerEvents: 'none' }}>
                  {STEP_TYPE_ICON[node.type] ?? '▶'}
                </text>
                <text x="0" y="11" textAnchor="middle" fontSize="10" fill="rgba(255,255,255,0.9)"
                      style={{ userSelect: 'none', pointerEvents: 'none' }}>
                  {truncate(node.name, 12)}
                </text>
              </g>
            )
          })}
        </g>
      </svg>

      {/* 缩放控件 */}
      <div className="absolute bottom-4 right-4 flex flex-col gap-1 z-10">
        <button aria-label="放大" onClick={() => zoomBy(1.25)} className="btn btn-xs btn-ghost bg-base-200 shadow">+</button>
        <button aria-label="适应画布" onClick={applyFitView}       className="btn btn-xs btn-ghost bg-base-200 shadow">⌂</button>
        <button aria-label="缩小" onClick={() => zoomBy(1 / 1.25)} className="btn btn-xs btn-ghost bg-base-200 shadow">−</button>
      </div>

      {/* 操作提示 */}
      <div className="absolute top-3 right-3 text-xs text-base-content/30 select-none">
        <span className="hidden md:inline">滚轮缩放 · 拖拽平移</span>
        <span className="md:hidden">双指缩放 · 拖拽平移</span>
      </div>
    </div>
  )
}
