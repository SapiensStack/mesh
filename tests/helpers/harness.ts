/**
 * 测试脆架（harness）
 *
 * 封装测试用辅助工具：
 * - buildMockDeps：拼装 mock 依赖（mock-db + mock-teamchat + noop-progress）
 * - createHarness：创建调度器实例 + 回调模拟 + 时序等待工具
 */
import { Scheduler, type SchedulerDeps } from '../../src/engine/scheduler.js'
import * as mockDb from './mock-db.js'
import { mockSendDirect, mockSendGroup } from './mock-teamchat.js'
import type { TaskOutput, ReviewOutput, WorkflowDefinitionJSON } from '../../src/db/schema.js'
import type { Edge } from '../../src/engine/graph.js'

// ── graph 快照 ────────────────────────────────────────────────

/** graph 边状态快照：拷贝当前所有边的不可变副本 */
export type EdgeSnapshot = Pick<Edge, 'from' | 'to' | 'kind' | 'status'>[]

/**
 * 对指定实例的 graph 边状态做快照（深拷贝）。
 * 崩溃前调用，保存当时边状态，用于与 resume 后边状态对比。
 */
export function snapshotEdges(scheduler: Scheduler, instanceId: string): EdgeSnapshot {
  const graph = scheduler._getGraph(instanceId)
  if (!graph) throw new Error(`snapshotEdges: graph not found for ${instanceId}`)
  return graph.edges.map(e => ({ from: e.from, to: e.to, kind: e.kind, status: e.status }))
}

/**
 * 等待指定 scheduler 对实例挂起（任意节点进入 dispatched 状态）。
 * 用于 UC-11 测试中对 scheduler2 的等待。
 */
export async function waitUntilPendingOn(
  scheduler: Scheduler,
  instanceId: string,
  timeoutMs = 800,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (![...scheduler._pendingResumes.keys()].some(k => k.startsWith(instanceId + ':'))) {
    if (Date.now() > deadline) throw new Error(`[test] waitUntilPendingOn timeout: ${instanceId}`)
    await new Promise(r => setTimeout(r, 5))
  }
}

/**
 * 等待 resume 完成图重建（loadInstance 完成，但 scheduleAll 还未运行）。
 * resume() 是 void fire-and-forget，这里利用微任务等待让 loadInstance 的 Promise 先解析。
 */
export async function waitForGraphRestore(scheduler: Scheduler, instanceId: string): Promise<void> {
  // 让出当前微任务队列，等 resume 内部的 loadInstance await 完成
  await Promise.resolve()
  await Promise.resolve()
  // 再等一个摄入确保 graph 已写入 this.graphs
  const deadline = Date.now() + 200
  while (!scheduler._getGraph(instanceId)) {
    if (Date.now() > deadline) throw new Error(`waitForGraphRestore timeout: ${instanceId}`)
    await new Promise(r => setTimeout(r, 5))
  }
}

// ── noop progress ─────────────────────────────────────────────

// ── recording progress — 记录所有 progress 调用，供测试断言 ────────────

export type ProgressCall =
  | { kind: 'initWorkflow'; instanceId: string; name: string; stepIds: string[] }
  | { kind: 'initTask';     instanceId: string; stepId: string; name: string; owner: string }
  | { kind: 'appendTask';   path: string; workflowPath: string; stepId: string; output: TaskOutput; seq: number }
  | { kind: 'appendReview'; path: string; workflowPath: string; stepId: string; output: ReviewOutput; seq: number }
  | { kind: 'updateWorkflow'; path: string; stepId: string; status: string }

export function createRecordingProgress(): { progress: SchedulerDeps['progress']; calls: ProgressCall[] } {
  const calls: ProgressCall[] = []
  const progress: SchedulerDeps['progress'] = {
    initWorkflow:   (instanceId, name, stepIds) => { calls.push({ kind: 'initWorkflow', instanceId, name, stepIds }); return '/mock/progress.md' },
    initTask:       (instanceId, stepId, name, owner) => { calls.push({ kind: 'initTask', instanceId, stepId, name, owner }); return `/mock/${stepId}/progress.md` },
    appendTask:     (path, workflowPath, stepId, output, seq) => { calls.push({ kind: 'appendTask', path, workflowPath, stepId, output, seq }) },
    appendReview:   (path, workflowPath, stepId, output, seq) => { calls.push({ kind: 'appendReview', path, workflowPath, stepId, output, seq }) },
    updateWorkflow: (path, stepId, status) => { calls.push({ kind: 'updateWorkflow', path, stepId, status }) },
  }
  return { progress, calls }
}

const noopProgress: SchedulerDeps['progress'] = {
  initWorkflow:   (_id, _name, _steps) => '/mock/progress.md',
  initTask:       (_id, _stepId, _name, _owner) => '/mock/task-progress.md',
  appendTask:     () => {},
  appendReview:   () => {},
  updateWorkflow: () => {},
}

// ── mock deps ─────────────────────────────────────────────────

export function buildMockDeps(): SchedulerDeps {
  return {
    repo:        mockDb,
    sendDirect:  mockSendDirect,
    sendGroup:   mockSendGroup,
    getSelfName: () => 'wfe',
    getUserKind: async () => 'unknown',
    progress:    noopProgress,
  }
}

// ── 回调 payload 类型 ─────────────────────────────────────────

export interface CallbackPayload {
  instanceId: string
  stepId:     string
  type:       'task' | 'review'
  status?:     '进行中' | '成功' | '失败'
  detail?:     string
  asExpected?: '是' | '否'
  [key: string]: unknown
}

// ── 测试调度器包装 ─────────────────────────────────────────────

export function createHarness() {
  const deps = buildMockDeps()
  const scheduler = new Scheduler(deps)

  return {
    scheduler,
    deps,

    /** 启动流程（触发 start，内部会自动异步调度到第一个等待节点） */
    start: (def: WorkflowDefinitionJSON) => scheduler.start(def),

    /** 启动并等待调度器运行（同 start，调用方通过 waitUntilPending 控制时序） */
    startAndRun(def: WorkflowDefinitionJSON): Promise<string> {
      return scheduler.start(def)
    },

    /** 恢复实例（重启恢复） */
    resume: (instanceId: string) => scheduler.recoverRunningInstance(instanceId),

    /** 模拟 Agent 发回调 */
    async callback(payload: CallbackPayload): Promise<void> {
      const { instanceId, stepId, type } = payload
      const state = mockDb.getStepState(instanceId, stepId)
      if (!state || !['dispatched', 'running'].includes(state.status)) return

      if (type === 'task') {
        const { instanceId: _instanceId, stepId: _stepId, type: _type, status: _status, detail: _detail, asExpected: _asExpected, ...extraFields } = payload
        const status = payload.status ?? '成功'
        const output: TaskOutput = {
          status,
          detail: payload.detail ?? '[mock] 任务完成',
          ...extraFields,
        }
        if (status === '进行中') {
          // 进行中：只更新状态为 running，不 resolve callback
          mockDb.updateStepStatus(instanceId, stepId, 'running', { output })
          return
        }
        mockDb.updateStepStatus(instanceId, stepId, 'completed', { output })
      } else {
        const output: ReviewOutput = {
          asExpected: payload.asExpected ?? '是',
          detail:     payload.detail ?? '[mock] 审批完成',
        }
        mockDb.updateStepStatus(instanceId, stepId, 'completed', { output })
      }

      scheduler.resolveCallback(instanceId, stepId)
    },

    /** 等待调度器挂起在某节点（任意节点挂起即返回） */
    async waitUntilPending(instanceId: string, timeoutMs = 800): Promise<void> {
      const deadline = Date.now() + timeoutMs
      while (![...scheduler._pendingResumes.keys()].some(k => k.startsWith(instanceId + ':'))) {
        if (Date.now() > deadline) throw new Error(`[test] waitUntilPending timeout: ${instanceId}`)
        await new Promise(r => setTimeout(r, 5))
      }
    },

    /** 等待实例到达终态（completed 或 failed） */
    async waitUntilDone(instanceId: string, timeoutMs = 800): Promise<void> {
      const deadline = Date.now() + timeoutMs
      while (true) {
        const inst = mockDb.getInstance(instanceId)
        if (inst?.status === 'completed' || inst?.status === 'failed') return
        if (Date.now() > deadline) throw new Error(`[test] waitUntilDone timeout: ${instanceId}`)
        await new Promise(r => setTimeout(r, 5))
      }
    },
  }
}
