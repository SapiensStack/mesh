import { initExecutionDirectory } from '../progress/paths.js'
import type { ReviewStep, ReviewOutput } from '../db/schema.js'
import type { ExecutorContext, ExecuteResult } from './base.js'
import { StepExecutor } from './base.js'
import { formatUpstreamOutputs, getUpstreamOutputs } from '../engine/utils.js'
import { registerStepReminder, unregisterStepReminder } from '../monitor/step-reminder.js'
import path from 'path'
import { Config } from '../config.js'
import { buildReviewMessage } from '../messages/index.js'
import { buildReviewFormUrl } from '../review/form-token.js'

export class ReviewExecutor extends StepExecutor<ReviewStep> {
  async execute(step: ReviewStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, repo, progress, send, waitForCallback, workflowProgressPath } = ctx

    // 通过图结构精确追溯上游输出（并行场景下按链路隔离，不受其他并行链影响）
    const upstreamOutputs = getUpstreamOutputs(step.id, ctx.instanceId, ctx.graph, ctx.definition, ctx.repo)

    const taskProgressPath = path.join(Config.taskLibraryPath, instanceId, step.id, 'progress.md')
    progress.initTask(instanceId, step.id, step.name, step.owner)

    const pendingContent = formatUpstreamOutputs(upstreamOutputs, instanceId)

    const state = repo.getStepState(instanceId, step.id)!
    // 先原子领取节点再发送消息；领取条件同时保证实例仍为 running。
    initExecutionDirectory(instanceId, step.id, state.execute_seq)
    const dispatched = repo.dispatchStep(instanceId, step.id, Date.now())
    if (!dispatched) return { kind: 'dispatched_by_other' }

    const reviewFormUrl = await this.reviewFormUrlIfPerson(step, ctx)
    const msg = buildReviewMessage({
      scene:                state.status === 'paused' ? 'continue' : 'dispatch',
      instanceId,
      stepId:               step.id,
      executeSeq:           state.execute_seq,
      stepName:             step.name,
      stepDescription:      step.description,
      pendingContent,
      taskProgressPath,
      workflowProgressPath: ctx.workflowProgressPath,
      workflowReportPath:   ctx.workflowReportPath,
      stepReportPath:       ctx.stepReportPath(step.id),
      selfName:             ctx.selfName,
      groupId:              ctx.resolvedGroupId,
      workflowName:         ctx.definition.name,
      workflowDescription:  ctx.definition.description,
      reviewFormUrl,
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
    console.log(`[review] dispatched: ${instanceId}/${step.id} → owner=${step.owner}`)

    // 注册节点级定时提醒
    registerStepReminder({
      executeSeq: state.execute_seq,
      instanceId, stepId: step.id, step,
      definition: ctx.definition,
      graph: ctx.graph,
      repo: ctx.repo,
      taskProgressPath,
      workflowProgressPath: ctx.workflowProgressPath,
      workflowReportPath: ctx.workflowReportPath,
      stepReportPath: ctx.stepReportPath(step.id),
      selfName: ctx.selfName,
      send: ctx.send,
      resolvedGroupId: ctx.resolvedGroupId,
      getUserKind: ctx.getUserKind,
    })

    const reason = await waitForCallback(step.id, state.execute_seq)

    // 回调完成，注销提醒
    unregisterStepReminder(instanceId, step.id)
    if (reason === 'paused') return { kind: 'dispatched_by_other' }
    if (this.isStaleCallbackWake(step.id, state.execute_seq, ctx)) return { kind: 'dispatched_by_other' }

    const output = repo.getStepOutput(instanceId, step.id) as ReviewOutput
    if (output) {
      progress.appendReview(taskProgressPath, workflowProgressPath, step.id, output, state.execute_seq + 1)
      progress.updateWorkflow(workflowProgressPath, step.id, `审批${output.asExpected === '是' ? '通过' : '打回'}`)
    }

    return { kind: 'completed' }
  }

  /** 重启恢复：dispatched 状态下不重新发消息，直接挂起等待 Agent 回调 */
  override async resume(step: ReviewStep, ctx: ExecutorContext): Promise<ExecuteResult> {
    const { instanceId, repo, progress, send, waitForCallback, workflowProgressPath } = ctx
    const state = repo.getStepState(instanceId, step.id)!

    if (state.status === 'dispatched') {
      initExecutionDirectory(instanceId, step.id, state.execute_seq)
      console.log(`[review] resume nudge: ${instanceId}/${step.id} → owner=${step.owner}`)
      const taskProgressPath = path.join(Config.taskLibraryPath, instanceId, step.id, 'progress.md')

      // 通过图结构精确追溯上游输出
      const upstreamOutputs = getUpstreamOutputs(step.id, ctx.instanceId, ctx.graph, ctx.definition, ctx.repo)
      const pendingContent = formatUpstreamOutputs(upstreamOutputs, instanceId)

      const reviewFormUrl = await this.reviewFormUrlIfPerson(step, ctx)
      const nudgeMsg = buildReviewMessage({
        scene:                'resume',
        instanceId,
        stepId:               step.id,
        executeSeq:           state.execute_seq,
        stepName:             step.name,
        stepDescription:      step.description,
        pendingContent,
        taskProgressPath,
        workflowProgressPath: ctx.workflowProgressPath,
        workflowReportPath:   ctx.workflowReportPath,
        stepReportPath:       ctx.stepReportPath(step.id),
        selfName:             ctx.selfName,
        groupId:              ctx.resolvedGroupId,
        workflowName:         ctx.definition.name,
        workflowDescription:  ctx.definition.description,
        reviewFormUrl,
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
        workflowProgressPath: ctx.workflowProgressPath,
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

      const output = repo.getStepOutput(instanceId, step.id) as ReviewOutput
      if (output) {
        progress.appendReview(taskProgressPath, ctx.workflowProgressPath, step.id, output, state.execute_seq + 1)
        progress.updateWorkflow(ctx.workflowProgressPath, step.id, `审批${output.asExpected === '是' ? '通过' : '打回'}`)
      }
      return { kind: 'completed' }
    }

    if (state.status === 'pending') {
      return this.execute(step, ctx)
    }
    throw new Error(`ReviewExecutor.resume: unexpected state '${state.status}' for ${instanceId}/${step.id}`)
  }

  /**
   * 如果 review owner 是真人，则生成审批表单链接。
   *
   * 调用场景：
   * - review 初次 dispatch；
   * - 引擎 resume 后重新提醒当前 review。
   *
   * 注意：
   * - agent/system/unknown 都返回 undefined，消息构建器会继续输出原 JSON 回复格式；
   * - owner 类型查询失败时由 getUserKind 返回 unknown，不阻塞工作流派发。
   */
  private async reviewFormUrlIfPerson(step: ReviewStep, ctx: ExecutorContext): Promise<string | undefined> {
    // 只有真人 owner 使用表单；agent/system/unknown 继续沿用原 JSON 回复协议。
    const kind = await ctx.getUserKind(step.owner)
    if (kind !== 'person') return undefined
    return buildReviewFormUrl({ instanceId: ctx.instanceId, stepId: step.id, owner: step.owner })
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
