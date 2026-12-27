/**
 * ConditionExecutor
 *
 * 对 when 表达式求值（true/false），根据结果选择 gotoOnYes 或 gotoOnNo。
 * 边状态设置、回跳重置、后续调度均由 Scheduler 负责。
 *
 * when 表达式格式：stepId.output.field == 值
 * injectInput 引用格式：stepId.output.field
 */
import type { ConditionStep, StepOutput } from '../db/schema.js'
import type { ExecutorContext, ExecuteResult } from './base.js'
import { StepExecutor } from './base.js'

export class ConditionExecutor extends StepExecutor<ConditionStep> {
  async execute(step: ConditionStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    return this.evalCondition(step, ctx, false)
  }

  /** 内部求值实现， skipLock=true 用于 resume 恢复（当前已是 running 状态，跳过义务锁） */
  private async evalCondition(
    step: ConditionStep,
    ctx: ExecutorContext,
    skipLock: boolean,
  ): Promise<ExecuteResult> {
    const { instanceId, repo, graph, workflowProgressPath, progress } = ctx

    if (!skipLock) {
      // 乐观锁：防止并行链重复执行
      const acquired = repo.updateStepStatus(instanceId, step.id, 'running')
      if (!acquired) return { kind: 'dispatched_by_other' }
    }

    // 收集所有节点当前输出
    const outputs: Record<string, StepOutput | null> = {}
    for (const nodeId of graph.nodes) {
      outputs[nodeId] = repo.getStepOutput(instanceId, nodeId)
    }

    const yes      = evalWhen(step.when, outputs)
    const gotoIds  = yes ? step.gotoOnYes : step.gotoOnNo
    const label    = gotoIds.join(', ')

    repo.updateStepStatus(instanceId, step.id, 'completed')
    progress.updateWorkflow(workflowProgressPath, step.id, yes ? `条件成立(跳转 ${label})` : `条件不成立(跳转 ${label})`)

    // 解析 injectInput 字段引用（stepId.output.field 格式）
    const resolved: Record<string, string> = {}
    for (const [targetField, ref] of Object.entries(step.injectInput ?? {})) {
      const [refStepId, , refField] = ref.split('.')
      const refOutput = repo.getStepOutput(instanceId, refStepId) as Record<string, unknown>
      resolved[targetField] = String(refOutput?.[refField] ?? '')
    }

    // 判断是否存在回跳目标（多目标中任意一个是上游即为 loop）
    const loopTargets = gotoIds.filter(id => this.isUpstream(id, step.id, graph))
    if (loopTargets.length > 0) {
      return { kind: 'condition_loop', gotoStepIds: loopTargets, injectInput: resolved }
    }

    return { kind: 'condition_forward', gotoStepIds: gotoIds, injectInput: resolved }
  }

  async resume(step: ConditionStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, repo } = ctx
    const state = repo.getStepState(instanceId, step.id)!
    if (state.status === 'pending') {
      // 尚未开始，直接正常执行（需要义务锁）
      return this.evalCondition(step, ctx, false)
    }
    if (state.status === 'running') {
      // 崩溃前正在求值，跳过义务锁直接重新求值
      return this.evalCondition(step, ctx, true)
    }
    throw new Error(`ConditionExecutor.resume: unexpected state '${state.status}' for ${instanceId}/${step.id}`)
  }

  /** 判断 targetId 是否是 currentId 的上游（入边方向递归） */
  private isUpstream(targetId: string, currentId: string, graph: { inEdges: (id: string) => { from: string }[] }): boolean {
    const visited = new Set<string>()
    const queue   = [currentId]
    while (queue.length > 0) {
      const node = queue.shift()!
      for (const e of graph.inEdges(node)) {
        if (e.from === targetId) return true
        if (!visited.has(e.from)) {
          visited.add(e.from)
          queue.push(e.from)
        }
      }
    }
    return false
  }
}

// ── 表达式求值 ────────────────────────────────────────────────

function evalWhen(expr: string, outputs: Record<string, StepOutput | null>): boolean {
  // 将表达式中所有 stepId.output.field 占位符替换为对应的实际值（JSON 序列化，保证 JS 字面量合法）
  // 支持 stepId 含连字符，如 code-review.output.asExpected
  const replaced = expr.replace(/([\w-]+)\.output\.([\w]+)/g, (_match, stepId, field) => {
    const output = outputs[stepId]
    if (!output) {
      console.warn(`[condition] 上游节点 ${stepId} 无输出，将其视为 null`)
      return 'null'
    }
    const val = (output as Record<string, unknown>)[field] ?? null
    return JSON.stringify(val)
  })

  try {
    // eslint-disable-next-line no-eval
    const result = eval(replaced)  // when 由管理员配置，非用户输入，风险可控
    return Boolean(result)
  } catch (err) {
    console.warn(`[condition] 表达式求值失败: ${replaced}`, err)
    return false
  }
}
