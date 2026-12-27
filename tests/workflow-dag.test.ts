import { describe, expect, it } from 'vitest'
import { buildDag } from '../packages/web/src/components/WorkflowDag.js'
import type { WfeStep } from '../packages/web/src/data/sampleDefinition.js'

describe('WorkflowDag', () => {
  it('包含回跳环时仍能完成布局', () => {
    const steps: WfeStep[] = [
      { id: 'start', type: 'start', name: '开始', description: '' },
      { id: 'task', type: 'task', name: '执行', description: '', owner: 'agent', reminder: {}, dependsOn: ['start', 'condition'] },
      { id: 'condition', type: 'condition', name: '检查', description: '', when: 'true', gotoOnYes: ['end'], gotoOnNo: ['task'], dependsOn: ['task'] },
      { id: 'end', type: 'end', name: '结束', description: '', status: 'success', dependsOn: ['condition'] },
    ]

    const dag = buildDag(steps)

    expect(dag.nodes).toHaveLength(steps.length)
    expect(dag.edges.length).toBeGreaterThan(0)
    expect(Object.values(dag.bounds).every(Number.isFinite)).toBe(true)
    const taskNode = dag.nodes.find(node => node.id === 'task')!
    const conditionNode = dag.nodes.find(node => node.id === 'condition')!
    expect(conditionNode.y).toBeGreaterThan(taskNode.y)
  })

  const task = (id: string, dependsOn: string[], onError?: string): WfeStep => ({
    id, name: id, description: '', type: 'task', owner: 'agent', reminder: {}, dependsOn, onError,
  })
  const scenarios: { name: string; steps: WfeStep[] }[] = [
    {
      name: '并行汇聚、跨层依赖和多个结束节点',
      steps: [
        { id: 'start', name: '开始', description: '', type: 'start' },
        task('left', ['start'], 'failure'), task('middle', ['start'], 'failure'),
        task('right', ['start'], 'failure'), task('deep', ['left']),
        task('join', ['deep', 'middle', 'right']),
        { id: 'end', name: '完成', description: '', type: 'end', status: 'success', dependsOn: ['join', 'start'] },
        { id: 'failure', name: '失败', description: '', type: 'end', status: 'failed' },
      ],
    },
    {
      name: '条件回跳、自环与同目标多分支',
      steps: [
        task('work', ['gate']), task('self', ['self']),
        { id: 'gate', name: '检查', description: '', type: 'condition', when: 'true', dependsOn: ['work'], gotoOnYes: ['end'], gotoOnNo: ['work', 'end'], onError: 'end' },
        { id: 'end', name: '完成', description: '', type: 'end', status: 'success', dependsOn: ['gate'] },
      ],
    },
  ]

  it.each(scenarios)('$name：节点互不重叠且走线不穿过无关节点', ({ steps }) => {
    const { nodes, edges, bounds } = buildDag(steps)
    const rectangles = nodes.map(node => ({
      ...node,
      halfWidth: node.type === 'condition' ? 66 : 60,
      halfHeight: node.type === 'condition' ? 28.5 : 19,
    }))
    for (const [index, node] of rectangles.entries()) {
      for (const other of rectangles.slice(index + 1)) {
        expect(Math.abs(node.x - other.x) >= node.halfWidth + other.halfWidth
          || Math.abs(node.y - other.y) >= node.halfHeight + other.halfHeight).toBe(true)
      }
    }
    for (const edge of edges) {
      expect(edge.path).not.toMatch(/NaN|Infinity/)
      for (const point of edge.points) {
        expect(Math.abs(point.x - bounds.cx)).toBeLessThanOrEqual(bounds.w / 2 + 0.001)
        expect(Math.abs(point.y - bounds.cy)).toBeLessThanOrEqual(bounds.h / 2 + 0.001)
      }
      for (let index = 1; index < edge.points.length; index++) {
        const start = edge.points[index - 1]
        const end = edge.points[index]
        for (const node of rectangles) {
          let enter = 0
          let exit = 1
          const axes = node.type === 'condition'
            ? [{ x: 1 / node.halfWidth, y: 1 / node.halfHeight, limit: 1 },
              { x: 1 / node.halfWidth, y: -1 / node.halfHeight, limit: 1 }]
            : [{ x: 1, y: 0, limit: node.halfWidth }, { x: 0, y: 1, limit: node.halfHeight }]
          for (const axis of axes) {
            const startProjection = (start.x - node.x) * axis.x + (start.y - node.y) * axis.y
            const delta = (end.x - start.x) * axis.x + (end.y - start.y) * axis.y
            const minimum = -axis.limit + 0.001
            const maximum = axis.limit - 0.001
            if (Math.abs(delta) < 0.0001) {
              if (startProjection < minimum || startProjection > maximum) exit = -1
            } else {
              const first = (minimum - startProjection) / delta
              const second = (maximum - startProjection) / delta
              enter = Math.max(enter, Math.min(first, second))
              exit = Math.min(exit, Math.max(first, second))
            }
          }
          expect(enter < exit, `${edge.id} intersects ${node.id}`).toBe(false)
        }
      }
    }
  })

  it('保留同一对节点上的 Yes、No 和 Error，去重依赖并忽略缺失引用', () => {
    const steps: WfeStep[] = [
      { id: 'gate', name: '检查', description: '', type: 'condition', when: 'true', gotoOnYes: ['end', 'end'], gotoOnNo: ['end'], onError: 'end' },
      { id: 'end', name: '完成', description: '', type: 'end', status: 'success', dependsOn: ['gate', 'missing'] },
    ]
    const { edges, nodes } = buildDag(steps)
    expect(nodes).toHaveLength(2)
    expect(edges.map(edge => edge.label)).toEqual(['Yes', 'No', 'Error'])
    expect(new Set(edges.map(edge => edge.path)).size).toBe(3)
    expect(new Set(edges.map(edge => `${edge.labelX},${edge.labelY}`)).size).toBe(3)
    const gate = nodes.find(node => node.id === 'gate')!
    for (const edge of edges) {
      const source = edge.points[0]
      expect(Math.abs(source.x - gate.x) / 66 + Math.abs(source.y - gate.y) / 28.5).toBeCloseTo(1)
      for (const node of nodes) {
        expect(Math.abs(edge.labelX - node.x) >= 60 + 18
          || Math.abs(edge.labelY - node.y) >= (node.type === 'condition' ? 28.5 : 19) + 9).toBe(true)
      }
    }
  })

  it('处理空图和孤立节点', () => {
    expect(buildDag([])).toEqual({ nodes: [], edges: [], bounds: { cx: 0, cy: 0, w: 0, h: 0 } })
    const dag = buildDag([task('alone', [])])
    expect(dag.nodes).toHaveLength(1)
    expect(dag.edges).toHaveLength(0)
    expect(Object.values(dag.bounds).every(Number.isFinite)).toBe(true)
  })
})
