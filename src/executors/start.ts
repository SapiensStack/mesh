import type { StartStep } from '../db/schema.js'
import type { ExecutorContext, ExecuteResult } from './base.js'
import { StepExecutor } from './base.js'

export class StartExecutor extends StepExecutor<StartStep> {
  async execute(step: StartStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    ctx.repo.updateStepStatus(ctx.instanceId, step.id, 'completed')
    ctx.progress.updateWorkflow(ctx.workflowProgressPath, step.id, '完成')
    return { kind: 'completed' }
  }

  async resume(step: StartStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, repo } = ctx
    const state = repo.getStepState(instanceId, step.id)!
    // start 只会处于 pending，直接执行
    if (state.status !== 'pending') {
      throw new Error(`StartExecutor.resume: unexpected state '${state.status}' for ${instanceId}/${step.id}`)
    }
    return this.execute(step, ctx)
  }
}
