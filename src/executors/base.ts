/**
 * 节点执行器基类与类型定义
 *
 * 职责划分：
 *   Executor  — 只负责执行本节点（发消息、等回调、写 progress、更新节点状态）
 *   Scheduler — 根据 ExecuteResult 决定边状态、查找 next 节点、递归调度
 */
import type { WorkflowStep, WorkflowDefinitionJSON, TaskOutput, ReviewOutput } from '../db/schema.js'
import type * as defaultRepo from '../db/repository.js'
import type { Graph } from '../engine/graph.js'
import type { RevertOptions } from '../engine/scheduler.js'

export type CallbackWakeReason = 'completed' | 'paused'

// ── 执行器上下文 ──────────────────────────────────────────────

export type ExecutorContext = {
  instanceId:           string
  workflowStartedAt:    number
  workflowProgressPath: string
  definition:           WorkflowDefinitionJSON
  graph:                Graph
  repo:                 Pick<typeof defaultRepo,
    | 'getInstance' | 'getStepState' | 'updateStepStatus' | 'dispatchStep' | 'rollbackStepDispatch' | 'resetStepForLoop'
    | 'getStepOutput' | 'getInjectInput' | 'updateInstanceStatus'
  >
  /**
   * 发送消息。有 groupId 时发群并 @mention 收件人，没有则私聊。
   * 所有发往 teamchat 的消息全部通过此方法。
   */
  send: (to: string, content: string) => Promise<void>
  /**
   * 本节点实际使用的群 ID（手动配置群或 autoGroup 建出的群）。
   * 有值 → 群聊，无值 → fallback 私聊（建群失败降级）。
   * 用于消息文案中"在群里/私聊"的判断。
   */
  resolvedGroupId?: string
  /** 引擎自身显示名，群模式下用于提示回复方式 */
  selfName: string
  /** 查询用户类型。查不到时应返回 unknown，并按非 person 处理。 */
  getUserKind: (userId: string) => Promise<'agent' | 'person' | 'system' | 'unknown'>
  /** paused 节点继续执行时使用的业务场景。 */
  continueScene: 'workflow_resume' | 'revert'
  /** 仅回滚目标节点重新派发时存在，用于向目标 owner 展示回滚原文。 */
  revertOptions?: RevertOptions
  progress: {
    initTask:       (instanceId: string, stepId: string, name: string, owner: string) => string
    appendTask:     (taskPath: string, workflowPath: string, stepId: string, output: TaskOutput, seq: number) => void
    appendReview:   (taskPath: string, workflowPath: string, stepId: string, output: ReviewOutput, seq: number) => void
    updateWorkflow: (path: string, stepId: string, status: string) => void
  }
  /**
   * 挂起当前节点，等待外部回调。
   * executeSeq 是 callback 等待锁的一部分，避免同一节点旧/新执行轮次快速切换时互相唤醒。
   */
  waitForCallback: (stepId: string, executeSeq: number) => Promise<CallbackWakeReason>
  /** 实例级 report.md 路径 */
  workflowReportPath: string
  /** 节点级 report.md 路径（文件不一定存在） */
  stepReportPath: (stepId: string) => string
}

// ── 执行结果 ──────────────────────────────────────────────────

// Executor 只返回本节点执行结果，不含任何调度决策。
// 边状态更新、next 节点查找、并行调度均由 Scheduler 负责。
export type ExecuteResult =
  | { kind: 'completed' }                                                        // 正常完成
  | { kind: 'end' }                                                              // 流程结束（end 节点专用）
  | { kind: 'dispatched_by_other' }                                              // 乐观锁未抢到，本链退出
  | { kind: 'condition_forward'; gotoStepIds: string[]; injectInput?: Record<string, string> }                                          // condition 向前跳转
  | { kind: 'condition_loop'; gotoStepIds: string[]; injectInput: Record<string, string> }         // condition 回跳

// ── 执行器基类 ────────────────────────────────────────────────

export abstract class StepExecutor<T extends WorkflowStep = WorkflowStep> {
  abstract execute(step: T, ctx: ExecutorContext): Promise<ExecuteResult>

  /**
   * 引擎重启恢复接口。
   * 针对不同节点状态进行恢复：
   *   - pending  ：直接重新执行（同 execute）
   *   - dispatched：重新注册 waitForCallback，等待 Agent 回调
   *   - running  ：重新执行（如 condition 重新求值）
   */
  abstract resume(step: T, ctx: ExecutorContext): Promise<ExecuteResult>
}
