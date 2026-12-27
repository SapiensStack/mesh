import { initExecutionDirectory } from '../progress/paths.js'
import type { TaskStep, TaskOutput } from '../db/schema.js'
import type { ExecutorContext, ExecuteResult } from './base.js'
import { StepExecutor } from './base.js'
import { registerStepReminder, unregisterStepReminder } from '../monitor/step-reminder.js'
import { buildTaskMessage } from '../messages/index.js'
import { formatUpstreamOutputs, getUpstreamOutputs } from '../engine/utils.js'
import { buildTaskFormUrl } from '../forms/form-token.js'
import { hasRevisionInput } from '../task/revision.js'

export class TaskExecutor extends StepExecutor<TaskStep> {
  async execute(step: TaskStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, workflowProgressPath, repo, progress, send, waitForCallback } = ctx

    const state       = repo.getStepState(instanceId, step.id)!
    const injectInput = repo.getInjectInput(instanceId, step.id)
    const executeSeq  = state.execute_seq + 1

    const taskProgressPath = progress.initTask(instanceId, step.id, step.name, step.owner)

    const upstreamOutputs = getUpstreamOutputs(step.id, instanceId, ctx.graph, ctx.definition, repo)
    const pendingContent = formatUpstreamOutputs(upstreamOutputs, instanceId)

    // 先原子领取节点再发送消息；领取条件同时保证实例仍为 running。
    initExecutionDirectory(instanceId, step.id, state.execute_seq)
    const dispatched = repo.dispatchStep(instanceId, step.id, Date.now())
    if (!dispatched) return { kind: 'dispatched_by_other' }

    const taskFormUrl = await this.taskFormUrlIfPerson(step, ctx)
    const msg = buildTaskMessage({
      scene:                state.status === 'paused' ? 'continue' : 'dispatch',
      instanceId,
      stepId:               step.id,
      executeSeq:           state.execute_seq,
      stepName:             step.name,
      stepDescription:      step.description,
      injectInput:          injectInput ?? undefined,
      extraReplyFields:     step.extraReplyFields,
      revisionRequired:     hasRevisionInput(injectInput),
      taskProgressPath,
      workflowProgressPath,
      workflowReportPath:   ctx.workflowReportPath,
      stepReportPath:       ctx.stepReportPath(step.id),
      selfName:             ctx.selfName,
      groupId:              ctx.resolvedGroupId,
      workflowName:         ctx.definition.name,
      workflowDescription:  ctx.definition.description,
      requirementFrom:      ctx.definition.requirementFrom,
      createdBy:            ctx.definition.createdBy,
      pendingContent,
      taskFormUrl,
      continueScene:        ctx.continueScene,
      replyMode:            step.replyMode,
      revertReason:         ctx.revertOptions?.reason,
      revertedBy:           ctx.revertOptions?.revertedBy,
    })

    if (repo.getInstance(instanceId)?.status !== 'running' || repo.getStepState(instanceId, step.id)?.status !== 'dispatched') {
      return { kind: 'dispatched_by_other' }
    }

    try {
      await send(step.owner, msg)
    } catch (err) {
      repo.rollbackStepDispatch(instanceId, step.id, state.status === 'paused' ? 'paused' : 'pending')
      if (repo.getStepState(instanceId, step.id)?.status === 'paused' && state.status !== 'paused') {
        return { kind: 'dispatched_by_other' }
      }
      throw err
    }
    if (repo.getInstance(instanceId)?.status !== 'running' || repo.getStepState(instanceId, step.id)?.status !== 'dispatched') {
      return { kind: 'dispatched_by_other' }
    }
    console.log(`[task] dispatched: ${instanceId}/${step.id} → owner=${step.owner} seq=${executeSeq}`)

    progress.updateWorkflow(workflowProgressPath, step.id, '执行中')

    // 注册节点级定时提醒
    registerStepReminder({
      executeSeq: state.execute_seq,
      instanceId, stepId: step.id, step,
      definition: ctx.definition,
      graph: ctx.graph,
      repo: ctx.repo,
      taskProgressPath,
      workflowProgressPath,
      workflowReportPath: ctx.workflowReportPath,
      stepReportPath: ctx.stepReportPath(step.id),
      selfName: ctx.selfName,
      send: ctx.send,
      resolvedGroupId: ctx.resolvedGroupId,
      getUserKind: ctx.getUserKind,
    })

    // 挂起等待回调
    const reason = await waitForCallback(step.id, state.execute_seq)

    // 回调完成，注销提醒
    unregisterStepReminder(instanceId, step.id)
    if (reason === 'paused') return { kind: 'dispatched_by_other' }
    if (this.isStaleCallbackWake(step.id, state.execute_seq, ctx)) return { kind: 'dispatched_by_other' }

    const output = repo.getStepOutput(instanceId, step.id) as TaskOutput
    if (output) {
      progress.appendTask(taskProgressPath, workflowProgressPath, step.id, output, executeSeq)
      progress.updateWorkflow(workflowProgressPath, step.id, output.status)
    }

    return { kind: 'completed' }
  }

  /** 重启恢复：dispatched/running 状态下不重新派发，直接催报并挂起等待 Agent 回调 */
  override async resume(step: TaskStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, workflowProgressPath, repo, progress, send, waitForCallback } = ctx
    const state = repo.getStepState(instanceId, step.id)!
    const injectInput = repo.getInjectInput(instanceId, step.id)

    if (state.status === 'dispatched' || state.status === 'running') {
      initExecutionDirectory(instanceId, step.id, state.execute_seq)
      const statusLabel = state.status === 'running' ? '执行中' : '已派发'
      console.log(`[task] resume nudge (${statusLabel}): ${instanceId}/${step.id} → owner=${step.owner}`)
      const taskProgressPath = progress.initTask(instanceId, step.id, step.name, step.owner)

      const upstreamOutputs = getUpstreamOutputs(step.id, instanceId, ctx.graph, ctx.definition, repo)
      const pendingContent = formatUpstreamOutputs(upstreamOutputs, instanceId)

      const taskFormUrl = await this.taskFormUrlIfPerson(step, ctx)
      const nudgeMsg = buildTaskMessage({
        scene:                'resume',
        instanceId,
        stepId:               step.id,
        executeSeq:           state.execute_seq,
        stepName:             step.name,
        stepDescription:      step.description,
        injectInput:          injectInput ?? undefined,
        extraReplyFields:     step.extraReplyFields,
        revisionRequired:     hasRevisionInput(injectInput),
        taskProgressPath,
        workflowProgressPath,
        workflowReportPath:   ctx.workflowReportPath,
        stepReportPath:       ctx.stepReportPath(step.id),
        selfName:             ctx.selfName,
        groupId:              ctx.resolvedGroupId,
        workflowName:         ctx.definition.name,
        workflowDescription:  ctx.definition.description,
        requirementFrom:      ctx.definition.requirementFrom,
        createdBy:            ctx.definition.createdBy,
        pendingContent,
        taskFormUrl,
        replyMode:            step.replyMode,
      })

      await send(step.owner, nudgeMsg)

      // 重启后重新注册提醒
      registerStepReminder({
        executeSeq: state.execute_seq,
        instanceId, stepId: step.id, step,
        definition: ctx.definition,
        graph: ctx.graph,
        repo: ctx.repo,
        taskProgressPath,
        workflowProgressPath,
        workflowReportPath: ctx.workflowReportPath,
        stepReportPath: ctx.stepReportPath(step.id),
        selfName: ctx.selfName,
        send: ctx.send,
        resolvedGroupId: ctx.resolvedGroupId,
        getUserKind: ctx.getUserKind,
      })

      const reason = await waitForCallback(step.id, state.execute_seq)
      unregisterStepReminder(instanceId, step.id)
      if (reason === 'paused') return { kind: 'dispatched_by_other' }
      if (this.isStaleCallbackWake(step.id, state.execute_seq, ctx)) return { kind: 'dispatched_by_other' }

      const output = repo.getStepOutput(instanceId, step.id) as TaskOutput
      if (output) {
        const executeSeq = state.execute_seq + 1
        progress.appendTask(taskProgressPath, workflowProgressPath, step.id, output, executeSeq)
        progress.updateWorkflow(workflowProgressPath, step.id, output.status)
      }
      return { kind: 'completed' }
    }

    if (state.status === 'pending') {
      return this.execute(step, ctx)
    }
    throw new Error(`TaskExecutor.resume: unexpected state '${state.status}' for ${instanceId}/${step.id}`)
  }

  private async taskFormUrlIfPerson(step: TaskStep, ctx: ExecutorContext): Promise<string | undefined> {
    const kind = await ctx.getUserKind(step.owner)
    if (kind !== 'person') return undefined
    return buildTaskFormUrl({ instanceId: ctx.instanceId, stepId: step.id, owner: step.owner })
  }

  /**
   * callback 正常唤醒后的第二道防线。
   *
   * 第一层防线是 wait key 带 execute_seq；这里再查 DB latest，兜住 callback 与 revert 并发竞争。
   * 只要 latest 轮次已改变或节点已 paused，当前 executor 就视为旧协程并退出。
   */
  private isStaleCallbackWake(stepId: string, executeSeq: number, ctx: ExecutorContext): boolean {
    const latest = ctx.repo.getStepState(ctx.instanceId, stepId)
    return !latest || latest.execute_seq !== executeSeq || latest.status === 'paused'
  }
}
