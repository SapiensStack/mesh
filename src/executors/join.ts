import type { JoinStep } from '../db/schema.js'
import type { ExecutorContext, ExecuteResult } from './base.js'
import { StepExecutor } from './base.js'

/**
 * join 节点执行器
 *
 * join 节点是纯汇合节点，无业务逻辑：
 *   - 所有入边均 passed 后，canExecute 返回 yes，调度器触发本 executor
 *   - 直接置为 completed，推进下游
 */
export class JoinExecutor extends StepExecutor<JoinStep> {
  async execute(step: JoinStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    ctx.repo.updateStepStatus(ctx.instanceId, step.id, 'completed')
    ctx.progress.updateWorkflow(ctx.workflowProgressPath, step.id, '完成')
    return { kind: 'completed' }
  }

  async resume(step: JoinStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, repo } = ctx
    const state = repo.getStepState(instanceId, step.id)!
    if (state.status !== 'pending') {
      throw new Error(`JoinExecutor.resume: unexpected state '${state.status}' for ${instanceId}/${step.id}`)
    }
    return this.execute(step, ctx)
  }
}