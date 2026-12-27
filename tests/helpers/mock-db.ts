/**
 * 内存版 DB，替换 better-sqlite3，让测试无需磁盘 IO
 *
 * 与生产 repository.ts 的 API 完全对齐：
 * - updateStepStatus 返回 boolean（乐观锁），不递增 execute_seq
 * - resetStepForLoop 插入新行（execute_seq + 1），保留历史
 * - getAllStepStates 返回每个 step_id 最新一行
 * - getStepHistory 返回某节点完整执行历史
 */
import type {
  WorkflowRuntime,
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowTemplate,
  StepState,
  StepOutput,
  StepAutoGroup,
  EdgeState,
  ScheduledReminder,
  ScheduledReminderStatus,
} from '../../src/db/schema.js'

// ── 内存存储 ─────────────────────────────────────────────────

const definitions  = new Map<string, WorkflowDefinition>()
// 模拟 JSON 落库边界：读写使用深拷贝，防止共享引用掩盖调用方漏保存的问题。
const runtimeStates = new Map<string, WorkflowRuntime>()

export function getWorkflowRuntime(instanceId: string): WorkflowRuntime | null {
  const runtime = runtimeStates.get(instanceId)
  return runtime ? structuredClone(runtime) : null
}

export function saveWorkflowRuntime(instanceId: string, runtime: WorkflowRuntime): void {
  runtimeStates.set(instanceId, structuredClone(runtime))
}

export function getOtherWorkflowGroupMembers(): string[] {
  return []
}

export function switchWorkflowDefinition(instanceId: string, expectedId: string, targetId: string, runtime: WorkflowRuntime): void {
  // 对齐真实条件 UPDATE：先检查 paused 和旧关联，不匹配时关联与恢复信息均不能改变。
  const instance = getInstance(instanceId)
  if (!instance || instance.status !== 'paused' || instance.workflow_id !== expectedId) throw new Error('实例状态或定义关联已变化，请重新读取')
  instances.set(instanceId, { ...instance, workflow_id: targetId })
  saveWorkflowRuntime(instanceId, runtime)
}
const templates    = new Map<string, WorkflowTemplate>()
const instances    = new Map<string, WorkflowInstance>()
// key: `${instanceId}:${stepId}` → 历史所有行（按 execute_seq 升序）
const stepHistory  = new Map<string, StepState[]>()
// key: `${instanceId}:${from}:${to}:${seq}` → 边状态事实
const edgeStates   = new Map<string, EdgeState>()
// key: `${instanceId}:${stepId}` → groupId
const autoGroups   = new Map<string, string>()
const reminders    = new Map<string, ScheduledReminder>()

function historyKey(instanceId: string, stepId: string) {
  return `${instanceId}:${stepId}`
}

function edgeKey(instanceId: string, fromStepId: string, toStepId: string, executeSeq: number) {
  return `${instanceId}:${fromStepId}:${toStepId}:${executeSeq}`
}

let _createdAtCounter = Date.now()
function nextCreatedAt() { return ++_createdAtCounter }

export function resetDb() {
  runtimeStates.clear()
  definitions.clear()
  templates.clear()
  instances.clear()
  stepHistory.clear()
  edgeStates.clear()
  autoGroups.clear()
  reminders.clear()
  _createdAtCounter = Date.now()
}

// ── WorkflowTemplate ──────────────────────────────────────────

/** 保存模板；更新时保留调用方传入的创建时间，行为由 handler 负责组装。 */
export function upsertTemplate(template: WorkflowTemplate): void {
  templates.set(template.template_id, { ...template })
}

export function getTemplate(templateId: string): WorkflowTemplate | null {
  return templates.get(templateId) ?? null
}

/** 按模板 ID 删除模板，行为与生产 repository 保持一致。 */
export function deleteTemplate(templateId: string): boolean {
  return templates.delete(templateId)
}

export function listTemplates(params: { createdBy?: string; createdByIn?: string[]; includeCreatorless?: boolean; page?: number; pageSize?: number } = {}) {
  const { createdBy, createdByIn, includeCreatorless, page = 1, pageSize = 20 } = params
  let list = [...templates.values()]
  if (createdBy) list = list.filter(template => template.created_by === createdBy)
  else if (createdByIn?.length || includeCreatorless) {
    list = list.filter(template => createdByIn?.includes(template.created_by) || (includeCreatorless && !template.created_by))
  }
  list.sort((left, right) => right.created_at - left.created_at)
  const total = list.length
  const offset = (page - 1) * pageSize
  return { list: list.slice(offset, offset + pageSize), total, page, pageSize }
}

// ── WorkflowDefinition ────────────────────────────────────────

export function upsertDefinition(def: WorkflowDefinition): void {
  definitions.set(def.workflow_id, { ...def })
}

/** 不覆盖版本，已存在返回 { ok: false, exists: true } */
export function insertDefinition(def: WorkflowDefinition): { ok: boolean; exists: boolean } {
  if (definitions.has(def.workflow_id)) return { ok: false, exists: true }
  definitions.set(def.workflow_id, { ...def })
  return { ok: true, exists: false }
}

export function getDefinition(workflowId: string): WorkflowDefinition | null {
  return definitions.get(workflowId) ?? null
}

// ── WorkflowInstance ──────────────────────────────────────────

export function createInstance(inst: WorkflowInstance): void {
  instances.set(inst.instance_id, { ...inst })
}

export function getInstance(instanceId: string): WorkflowInstance | null {
  return instances.get(instanceId) ?? null
}

export function updateInstanceStatus(instanceId: string, status: WorkflowInstance['status']): void {
  const inst = instances.get(instanceId)
  if (inst) instances.set(instanceId, { ...inst, status, updated_at: Date.now() })
}

/** 原子暂停实例：仅允许 running -> paused。 */
export function pauseInstance(instanceId: string): boolean {
  const inst = instances.get(instanceId)
  if (!inst || inst.status !== 'running') return false
  instances.set(instanceId, { ...inst, status: 'paused', updated_at: Date.now() })
  return true
}

/** 原子恢复实例：仅允许 paused -> running。 */
export function resumeInstance(instanceId: string): boolean {
  const inst = instances.get(instanceId)
  if (!inst || inst.status !== 'paused') return false
  instances.set(instanceId, { ...inst, status: 'running', updated_at: Date.now() })
  return true
}

export function terminateInstance(instanceId: string): boolean {
  const inst = instances.get(instanceId)
  if (!inst || !['running', 'paused'].includes(inst.status)) return false
  instances.set(instanceId, { ...inst, status: 'failed', updated_at: Date.now() })
  return true
}

export function getRunningInstances(): WorkflowInstance[] {
  return [...instances.values()].filter(i => i.status === 'running')
}

export function getLatestRunningInstance(workflowId: string): WorkflowInstance | null {
  const running = [...instances.values()]
    .filter(i => i.workflow_id === workflowId && (i.status === 'running' || i.status === 'paused'))
    .sort((a, b) => b.created_at - a.created_at)
  return running[0] ?? null
}

import type { ListInstancesParams, ListInstancesResult, InstanceWithName } from '../../src/db/repository.js'

export function listInstances(params: ListInstancesParams = {}): ListInstancesResult {
  const { status, createdBy, createdByIn, workflowId, page = 1, pageSize = 20 } = params
  let list = [...instances.values()] as InstanceWithName[]

  if (status && status.length > 0) {
    list = list.filter(i => status.includes(i.status))
  }
  if (createdBy) {
    list = list.filter(i => i.created_by === createdBy)
  } else if (createdByIn && createdByIn.length > 0) {
    list = list.filter(i => createdByIn.includes(i.created_by))
  }
  if (workflowId) {
    list = list.filter(i => i.workflow_id.includes(workflowId))
  }

  // 加上 workflow_name
  list = list.map(i => ({
    ...i,
    workflow_name: definitions.get(i.workflow_id)?.name ?? '',
  }))

  // 按 created_at 倒序
  list.sort((a, b) => b.created_at - a.created_at)

  const total = list.length
  const offset = (page - 1) * pageSize
  return {
    list: list.slice(offset, offset + pageSize),
    total,
    page,
    pageSize,
  }
}

// ── StepState ─────────────────────────────────────────────────

/** 获取某节点最新一行（execute_seq 最大） */
export function getStepState(instanceId: string, stepId: string): StepState | null {
  const rows = stepHistory.get(historyKey(instanceId, stepId))
  if (!rows || rows.length === 0) return null
  return rows[rows.length - 1]
}

/** 获取所有节点的当前状态（每个 step_id 取最新一行） */
export function getAllStepStates(instanceId: string): StepState[] {
  const result: StepState[] = []
  for (const [k, rows] of stepHistory.entries()) {
    if (!k.startsWith(instanceId + ':')) continue
    if (rows.length > 0) result.push(rows[rows.length - 1])
  }
  return result
}

/**
 * 更新节点状态（带乐观锁：dispatched/running/paused 遵循生产 repository 状态流转）
 * 返回 true 表示成功，false 表示乐观锁未抢到
 */
export function updateStepStatus(
  instanceId: string,
  stepId: string,
  status: StepState['status'],
  extra?: { dispatched_at?: number; output?: StepOutput; inject_input?: Record<string, string> }
): boolean {
  const k = historyKey(instanceId, stepId)
  const rows = stepHistory.get(k)
  if (!rows || rows.length === 0) throw new Error(`updateStepStatus: step not found: ${instanceId}/${stepId}`)

  const current = rows[rows.length - 1]

  // 乐观锁：dispatched 可从 pending/paused 转；running 可从 pending/paused/dispatched 转；paused 只能从 dispatched/running 转
  if (status === 'dispatched' && !['pending', 'paused'].includes(current.status)) return false
  if (status === 'running' && !['pending', 'paused', 'dispatched'].includes(current.status)) return false
  if (status === 'paused' && !['dispatched', 'running'].includes(current.status)) return false

  const updated: StepState = {
    ...current,
    status,
    execute_seq:   current.execute_seq,
    dispatched_at: extra?.dispatched_at ?? current.dispatched_at,
    output:        extra?.output       ? JSON.stringify(extra.output) : current.output,
    inject_input:  extra?.inject_input ? JSON.stringify(extra.inject_input) : current.inject_input,
  }
  rows[rows.length - 1] = updated
  return true
}

export function updateWaitingStepStatus(
  instanceId: string,
  stepId: string,
  status: 'running' | 'completed',
  extra?: { output?: StepOutput }
): boolean {
  const k = historyKey(instanceId, stepId)
  const rows = stepHistory.get(k)
  if (!rows || rows.length === 0) throw new Error(`updateWaitingStepStatus: step not found: ${instanceId}/${stepId}`)

  const current = rows[rows.length - 1]
  if (!['dispatched', 'running'].includes(current.status)) return false

  rows[rows.length - 1] = {
    ...current,
    status,
    output: extra?.output ? JSON.stringify(extra.output) : current.output,
  }
  return true
}

export function pauseStep(instanceId: string, stepId: string): boolean {
  return updateStepStatus(instanceId, stepId, 'paused')
}

/** 原子领取待派发节点，并同时校验实例仍在运行。 */
export function dispatchStep(instanceId: string, stepId: string, dispatchedAt: number): boolean {
  const inst = instances.get(instanceId)
  if (!inst || inst.status !== 'running') return false
  return updateStepStatus(instanceId, stepId, 'dispatched', { dispatched_at: dispatchedAt })
}

/** 消息发送失败时，仅把当前仍为 dispatched 的节点恢复到领取前状态。 */
export function rollbackStepDispatch(instanceId: string, stepId: string, status: 'pending' | 'paused'): boolean {
  if (instances.get(instanceId)?.status !== 'running') return false
  const state = getStepState(instanceId, stepId)
  if (!state || state.status !== 'dispatched') return false
  return updateStepStatus(instanceId, stepId, status, { dispatched_at: 0 })
}

/**
 * 重置节点为 pending（首次写入用 seq=0，循环回跳用 seq+1），保留历史
 */
export function resetStepForLoop(instanceId: string, stepId: string, injectInput: Record<string, string> = {}): void {
  const k = historyKey(instanceId, stepId)
  const rows = stepHistory.get(k)
  const seq = rows && rows.length > 0 ? rows[rows.length - 1].execute_seq + 1 : 0

  if (!rows) {
    stepHistory.set(k, [])
  }
  stepHistory.get(k)!.push({
    instance_id:   instanceId,
    step_id:       stepId,
    status:        'pending',
    output:        null,
    execute_seq:   seq,
    dispatched_at: null,
    inject_input:  JSON.stringify(injectInput),
    created_at:    nextCreatedAt(),
  })
}

/** 按 created_at 倒序取最新一条执行记录（即当前最后进行到的节点） */
export function getLatestStepState(instanceId: string): StepState | null {
  let latest: StepState | null = null
  for (const [k, rows] of stepHistory.entries()) {
    if (!k.startsWith(instanceId + ':')) continue
    for (const row of rows) {
      if (!latest || row.created_at > latest.created_at) latest = row
    }
  }
  return latest
}

export function getStepOutput(instanceId: string, stepId: string): StepOutput | null {
  const state = getStepState(instanceId, stepId)
  if (!state?.output) return null
  try { return JSON.parse(state.output as string) } catch { return null }
}

export function getInjectInput(instanceId: string, stepId: string): Record<string, string> | null {
  const state = getStepState(instanceId, stepId)
  if (!state?.inject_input) return null
  try { return JSON.parse(state.inject_input as string) } catch { return null }
}

export function getStepHistory(instanceId: string, stepId: string): StepState[] {
  return stepHistory.get(historyKey(instanceId, stepId)) ?? []
}

export function hasReachedStep(instanceId: string, stepId: string): boolean {
  return (stepHistory.get(historyKey(instanceId, stepId)) ?? [])
    .some(s => ['paused', 'dispatched', 'running', 'completed', 'failed'].includes(s.status))
}

export function upsertEdgeState(state: EdgeState): void {
  edgeStates.set(edgeKey(state.instance_id, state.from_step_id, state.to_step_id, state.from_execute_seq), { ...state })
}

/**
 * 与生产 repository 保持一致：有当前 step state 的 from 节点只取当前 execute_seq 的边；
 * 未写 step state 的 skipped 传播节点，按 edge_states 里该 from 的最新轮次恢复。
 */
export function getLatestEdgeStates(instanceId: string): EdgeState[] {
  const latestAbsentSeqByFrom = new Map<string, number>()
  for (const state of edgeStates.values()) {
    if (state.instance_id !== instanceId) continue
    if (getStepState(instanceId, state.from_step_id)) continue
    const current = latestAbsentSeqByFrom.get(state.from_step_id)
    if (current === undefined || state.from_execute_seq > current) {
      latestAbsentSeqByFrom.set(state.from_step_id, state.from_execute_seq)
    }
  }

  return [...edgeStates.values()].filter(state => {
    if (state.instance_id !== instanceId) return false
    const fromState = getStepState(instanceId, state.from_step_id)
    if (fromState) return state.from_execute_seq === fromState.execute_seq
    return latestAbsentSeqByFrom.get(state.from_step_id) === state.from_execute_seq
  })
}

/**
 * 超时扫描：找出当前处于活跃状态（dispatched/running）且 created_at 超过阈值的节点（取每个节点最新行）
 */
export function getTimedOutSteps(timeoutMs: number): Array<StepState & { workflow_id: string }> {
  const cutoff = Date.now() - timeoutMs
  const result: Array<StepState & { workflow_id: string }> = []
  for (const rows of stepHistory.values()) {
    if (rows.length === 0) continue
    const state = rows[rows.length - 1]
    if ((state.status === 'dispatched' || state.status === 'running') && state.created_at < cutoff) {
      const inst = instances.get(state.instance_id)
      if (inst && inst.status === 'running') result.push({ ...state, workflow_id: inst.workflow_id })
    }
  }
  return result
}

// ── StepAutoGroup ─────────────────────────────────────────────

export function getAutoGroup(instanceId: string, stepId: string): string | null {
  return autoGroups.get(`${instanceId}:${stepId}`) ?? null
}

export function setAutoGroup(instanceId: string, stepId: string, groupId: string): void {
  autoGroups.set(`${instanceId}:${stepId}`, groupId)
}

export function getAutoGroupsByInstance(instanceId: string): Array<{ instance_id: string; step_id: string; group_id: string }> {
  const result: Array<{ instance_id: string; step_id: string; group_id: string }> = []
  for (const [k, groupId] of autoGroups.entries()) {
    if (k.startsWith(instanceId + ':')) {
      const stepId = k.slice(instanceId.length + 1)
      result.push({ instance_id: instanceId, step_id: stepId, group_id: groupId })
    }
  }
  return result
}

export function getAutoGroupsForEndedInstances(): StepAutoGroup[] {
  const result: StepAutoGroup[] = []
  for (const [k, groupId] of autoGroups.entries()) {
    const sep = k.indexOf(':')
    const instanceId = k.slice(0, sep)
    const stepId = k.slice(sep + 1)
    const inst = instances.get(instanceId)
    if (inst?.status === 'completed' || inst?.status === 'failed') {
      result.push({ instance_id: instanceId, step_id: stepId, group_id: groupId, created_at: 0 })
    }
  }
  return result
}

export function deleteAutoGroupsByInstance(instanceId: string): void {
  for (const k of [...autoGroups.keys()]) {
    if (k.startsWith(instanceId + ':')) autoGroups.delete(k)
  }
}

// ── ScheduledReminder ────────────────────────────────────────

export type ListRemindersParams = {
  status?:    ScheduledReminderStatus
  creatorId?: string
  keyword?:   string
  page?:      number
  pageSize?:  number
}

export type ListRemindersResult = {
  list:     ScheduledReminder[]
  total:    number
  page:     number
  pageSize: number
}

export function createScheduledReminder(reminder: ScheduledReminder): void {
  reminders.set(reminder.id, { ...reminder })
}

export function getScheduledReminder(id: string): ScheduledReminder | null {
  const reminder = reminders.get(id)
  return reminder ? { ...reminder } : null
}

export function listScheduledReminders(params: ListRemindersParams = {}): ListRemindersResult {
  const { status, creatorId, keyword, page = 1, pageSize = 20 } = params
  let list = [...reminders.values()]
  if (status) list = list.filter(r => r.status === status)
  if (creatorId) list = list.filter(r => r.creator_id === creatorId)
  if (keyword) list = list.filter(r => r.title.includes(keyword) || (r.content ?? '').includes(keyword))
  list.sort((a, b) => b.created_at - a.created_at)
  const total = list.length
  const offset = (page - 1) * pageSize
  return { list: list.slice(offset, offset + pageSize).map(r => ({ ...r })), total, page, pageSize }
}

export function cancelScheduledReminder(id: string): boolean {
  const reminder = reminders.get(id)
  if (!reminder || reminder.status !== 'active') return false
  reminders.set(id, { ...reminder, status: 'cancelled', updated_at: Date.now() })
  return true
}

export function updateReminderFired(id: string): boolean {
  const reminder = reminders.get(id)
  if (!reminder) return false
  reminders.set(id, { ...reminder, fired_count: reminder.fired_count + 1, last_fired_at: Date.now(), updated_at: Date.now() })
  return true
}

export function markReminderCompleted(id: string): boolean {
  const reminder = reminders.get(id)
  if (!reminder) return false
  reminders.set(id, { ...reminder, status: 'fired', updated_at: Date.now() })
  return true
}

export function getActiveReminders(): ScheduledReminder[] {
  return [...reminders.values()].filter(r => r.status === 'active').map(r => ({ ...r }))
}

// ── 测试专用直接写入工具（不经过乐观锁，用于构造 DB 状态） ──────

/**
 * 直接强制写入节点状态（跳过乐观锁，仅用于测试构造 DB 状态）。
 * 节点如果还没有记录，会自动创建。
 */
export function forceSetStepState(
  instanceId: string,
  stepId: string,
  status: StepState['status'],
  extra?: { execute_seq?: number; dispatched_at?: number; created_at?: number; output?: StepOutput; inject_input?: Record<string, string> }
): void {
  const k = historyKey(instanceId, stepId)
  if (!stepHistory.has(k)) {
    stepHistory.set(k, [{
      instance_id:   instanceId,
      step_id:       stepId,
      status:        'pending',
      output:        null,
      execute_seq:   0,
      dispatched_at: null,
      inject_input:  null,
      created_at:    nextCreatedAt(),
    }])
  }
  const rows = stepHistory.get(k)!
  const current = rows[rows.length - 1]
  const updated: StepState = {
    ...current,
    status,
    execute_seq:   extra?.execute_seq   ?? current.execute_seq,
    dispatched_at: extra?.dispatched_at ?? current.dispatched_at,
    created_at:    extra?.created_at    ?? current.created_at,
    output:        extra?.output       ? JSON.stringify(extra.output) : current.output,
    inject_input:  extra?.inject_input ? JSON.stringify(extra.inject_input) : current.inject_input,
  }
  rows[rows.length - 1] = updated
}
