import type { EndStep } from '../db/schema.js'
import type { ExecutorContext, ExecuteResult } from './base.js'
import { StepExecutor } from './base.js'
import { buildWorkflowCompleteMessage } from '../messages/index.js'

export class EndExecutor extends StepExecutor<EndStep> {
  async execute(step: EndStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, definition, repo, send, progress, workflowProgressPath } = ctx

    repo.updateStepStatus(instanceId, step.id, 'completed')
    progress.updateWorkflow(workflowProgressPath, step.id, step.status === 'success' ? '完成' : '终止')

    const finalStatus = step.status === 'success' ? 'completed' : 'failed'
    repo.updateInstanceStatus(instanceId, finalStatus)

    await send(
      definition.createdBy,
      buildWorkflowCompleteMessage({ name: definition.name, instanceId, status: step.status, reason: step.reason, selfName: ctx.selfName })
    )

    console.log(`[scheduler] instance ${finalStatus}: ${instanceId}`)
    return { kind: 'end' }
  }

  async resume(step: EndStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, repo } = ctx
    const state = repo.getStepState(instanceId, step.id)!
    // end 只会处于 pending，直接执行
    if (state.status !== 'pending') {
      throw new Error(`EndExecutor.resume: unexpected state '${state.status}' for ${instanceId}/${step.id}`)
    }
    return this.execute(step, ctx)
  }
}
