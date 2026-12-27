import db from './index.js'
import type { WorkflowRuntime, WorkflowDefinitionJSON, WorkflowTemplate, WorkflowDefinition, WorkflowInstance, StepState, StepOutput, StepAutoGroup, EdgeState, ScheduledReminder, ScheduledReminderStatus } from './schema.js'

/** 读取实例附属恢复信息；未暂停过的存量实例可以没有该字段值。 */
export function getWorkflowRuntime(instanceId: string): WorkflowRuntime | null {
  const row = db.prepare('SELECT runtime FROM workflow_instances WHERE instance_id = ?').get(instanceId) as { runtime: string | null } | undefined
  return row?.runtime ? JSON.parse(row.runtime) : null
}

/** 更新已有实例而非单独 upsert，避免实例不存在时留下无主恢复记录。 */
export function saveWorkflowRuntime(instanceId: string, runtime: WorkflowRuntime): void {
  const result = db.prepare('UPDATE workflow_instances SET runtime = ? WHERE instance_id = ?')
    .run(JSON.stringify(runtime), instanceId)
  if (!result.changes) throw new Error(`实例 ${instanceId} 不存在，不能保存恢复状态`)
}

/** 查询共享群内其他活跃实例所需成员；本实例升级不得移除其他流程仍在使用的人。 */
export function getOtherWorkflowGroupMembers(instanceId: string, groupId: string): string[] {
  const rows = db.prepare(`SELECT DISTINCT definition FROM workflow_instances AS instance
    JOIN workflow_definitions AS definition ON definition.workflow_id = instance.workflow_id
    LEFT JOIN step_auto_groups AS auto_group ON auto_group.instance_id = instance.instance_id
    WHERE instance.instance_id != ? AND instance.status IN ('running', 'paused')
    AND (json_extract(definition.definition, '$.groupId') = ? OR auto_group.group_id = ?)`)
    .all(instanceId, groupId, groupId) as Array<{ definition: string }>
  return [...new Set(rows.flatMap(row => {
    const definition = JSON.parse(row.definition) as WorkflowDefinitionJSON
    return [definition.createdBy, definition.requirementFrom, ...definition.steps.flatMap(step => step.type === 'task' || step.type === 'review' ? [step.owner] : [])]
  }))]
}

/**
 * 以 paused + 预期旧定义作条件，同一条 UPDATE 原子写入新关联和恢复信息。
 * 影响行数为零表示请求依据已过期，不能覆盖并发变化，也不能假装升级成功。
 */
export function switchWorkflowDefinition(instanceId: string, expectedId: string, targetId: string, runtime: WorkflowRuntime): void {
  const result = db.prepare("UPDATE workflow_instances SET workflow_id = ?, runtime = ?, updated_at = ? WHERE instance_id = ? AND workflow_id = ? AND status = 'paused'")
    .run(targetId, JSON.stringify(runtime), Date.now(), instanceId, expectedId)
  if (!result.changes) throw new Error('实例状态或定义关联已变化，请重新读取')
}

// ── WorkflowTemplate ──────────────────────────────────────────

/**
 * 插入或更新工作流模版（upsert）。
 */
export function upsertTemplate(tpl: WorkflowTemplate): void {
  db.prepare(`
    INSERT INTO workflow_templates (template_id, name, description, template, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(template_id) DO UPDATE SET
      name        = excluded.name,
      description = excluded.description,
      template    = excluded.template,
      updated_at  = excluded.updated_at
  `).run(tpl.template_id, tpl.name, tpl.description, tpl.template, tpl.created_by, tpl.created_at, tpl.updated_at)
}

export function getTemplate(templateId: string): WorkflowTemplate | null {
  return db.prepare('SELECT * FROM workflow_templates WHERE template_id = ?').get(templateId) as WorkflowTemplate | null
}

/** 按模板 ID 删除模板，返回是否实际删除。 */
export function deleteTemplate(templateId: string): boolean {
  return db.prepare('DELETE FROM workflow_templates WHERE template_id = ?').run(templateId).changes > 0
}

export type ListTemplatesParams = {
  createdBy?:         string
  createdByIn?:       string[]
  includeCreatorless?: boolean
  page?:              number
  pageSize?:          number
}

export type ListTemplatesResult = {
  list:     WorkflowTemplate[]
  total:    number
  page:     number
  pageSize: number
}

export function listTemplates(params: ListTemplatesParams = {}): ListTemplatesResult {
  const { createdBy, createdByIn, includeCreatorless, page = 1, pageSize = 20 } = params
  const offset = (page - 1) * pageSize

  const conditions: string[] = []
  const args: unknown[] = []

  if (createdBy) {
    conditions.push('created_by = ?')
    args.push(createdBy)
  } else {
    const creatorConditions: string[] = []
    if (createdByIn && createdByIn.length > 0) {
      const placeholders = createdByIn.map(() => '?').join(', ')
      creatorConditions.push(`created_by IN (${placeholders})`)
      args.push(...createdByIn)
    }
    if (includeCreatorless) creatorConditions.push("created_by IS NULL OR created_by = ''")
    if (creatorConditions.length > 0) conditions.push(`(${creatorConditions.join(' OR ')})`)
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const countRow = db.prepare(`SELECT COUNT(*) as cnt FROM workflow_templates ${where}`).get(...args) as { cnt: number }
  const list = db.prepare(`
    SELECT * FROM workflow_templates ${where}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `).all(...args, pageSize, offset) as WorkflowTemplate[]

  return { list, total: countRow.cnt, page, pageSize }
}

// ── WorkflowDefinition ────────────────────────────────────────

/**
 * 插入新工作流定义。若 workflow_id 已存在，返回 { ok: false, exists: true }，不覆盖。
 */
export function insertDefinition(def: WorkflowDefinition): { ok: boolean; exists: boolean } {
  const result = db.prepare(`
    INSERT OR IGNORE INTO workflow_definitions (workflow_id, name, definition, created_by, template_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(def.workflow_id, def.name, def.definition, def.created_by, def.template_id ?? null, def.created_at, def.updated_at)
  if (result.changes === 0) return { ok: false, exists: true }
  return { ok: true, exists: false }
}

export function upsertDefinition(def: WorkflowDefinition): void {
  const existing = getDefinition(def.workflow_id)
  if (existing && existing.definition !== def.definition && isProtectedDefinition(def.workflow_id)) {
    throw new Error('正在使用或升级历史中的工作流定义不能覆盖，请另存新定义')
  }
  db.prepare(`
    INSERT INTO workflow_definitions (workflow_id, name, definition, created_by, template_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workflow_id) DO UPDATE SET
      name        = excluded.name,
      definition  = excluded.definition,
      template_id = excluded.template_id,
      updated_at  = excluded.updated_at
  `).run(def.workflow_id, def.name, def.definition, def.created_by, def.template_id ?? null, def.created_at, def.updated_at)
}

export function getDefinition(workflowId: string): WorkflowDefinition | null {
  return db.prepare('SELECT * FROM workflow_definitions WHERE workflow_id = ?').get(workflowId) as WorkflowDefinition | null
}

export function deleteDefinition(workflowId: string): boolean {
  if (isProtectedDefinition(workflowId)) throw new Error('正在使用或升级历史中的工作流定义不能删除')
  const result = db.prepare('DELETE FROM workflow_definitions WHERE workflow_id = ?').run(workflowId)
  return result.changes > 0
}

function isProtectedDefinition(workflowId: string): boolean {
  // 活跃定义不能覆盖；升级记录引用的新旧定义也保留，供同轮输入恢复和失败同步重试读取。
  return !!db.prepare(`SELECT 1 FROM workflow_instances WHERE workflow_id = ? AND status IN ('running', 'paused')
    UNION ALL SELECT 1 FROM workflow_instances, json_each(workflow_instances.runtime, '$.upgrades')
    WHERE json_extract(json_each.value, '$.from') = ? OR json_extract(json_each.value, '$.to') = ? LIMIT 1`)
    .get(workflowId, workflowId, workflowId)
}


// ── WorkflowInstance ──────────────────────────────────────────

export function createInstance(inst: WorkflowInstance): void {
  db.prepare(`
    INSERT INTO workflow_instances (instance_id, workflow_id, status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(inst.instance_id, inst.workflow_id, inst.status, inst.created_by, inst.created_at, inst.updated_at)
}

export function getInstance(instanceId: string): WorkflowInstance | null {
  return db.prepare('SELECT * FROM workflow_instances WHERE instance_id = ?').get(instanceId) as WorkflowInstance | null
}

export function updateInstanceStatus(instanceId: string, status: WorkflowInstance['status']): void {
  db.prepare('UPDATE workflow_instances SET status = ?, updated_at = ? WHERE instance_id = ?')
    .run(status, Date.now(), instanceId)
}

/** 原子暂停实例：仅允许 running -> paused。 */
export function pauseInstance(instanceId: string): boolean {
  const result = db.prepare(`
    UPDATE workflow_instances SET status = 'paused', updated_at = ?
    WHERE instance_id = ? AND status = 'running'
  `).run(Date.now(), instanceId)
  return result.changes > 0
}

/** 原子恢复实例：仅允许 paused -> running。 */
export function resumeInstance(instanceId: string): boolean {
  const result = db.prepare(`
    UPDATE workflow_instances SET status = 'running', updated_at = ?
    WHERE instance_id = ? AND status = 'paused'
  `).run(Date.now(), instanceId)
  return result.changes > 0
}

export function getRunningInstances(): WorkflowInstance[] {
  return db.prepare("SELECT * FROM workflow_instances WHERE status = 'running'").all() as WorkflowInstance[]
}

/** 查找某工作流最新一个未结束实例（running/paused，按 created_at 倒序）。 */
export function getLatestRunningInstance(workflowId: string): WorkflowInstance | null {
  return db.prepare(
    "SELECT * FROM workflow_instances WHERE workflow_id = ? AND status IN ('running', 'paused') ORDER BY created_at DESC LIMIT 1"
  ).get(workflowId) as WorkflowInstance | null
}

// ── 分页查询实例列表 ──────────────────────────────────────────

export type ListInstancesParams = {
  status?:      WorkflowInstance['status'][]
  createdBy?:   string          // 单值精确匹配
  createdByIn?: string[]        // 多值 IN 匹配（与 createdBy 互斥，优先级低于 createdBy）
  workflowId?:  string
  page?:        number
  pageSize?:    number
}

export type InstanceWithName = WorkflowInstance & { workflow_name: string }

export type ListInstancesResult = {
  list:     InstanceWithName[]
  total:    number
  page:     number
  pageSize: number
}

export function listInstances(params: ListInstancesParams = {}): ListInstancesResult {
  const { status, createdBy, createdByIn, workflowId, page = 1, pageSize = 20 } = params
  const offset = (page - 1) * pageSize

  const conditions: string[] = []
  const args: unknown[] = []

  if (status && status.length > 0) {
    const placeholders = status.map(() => '?').join(', ')
    conditions.push(`wi.status IN (${placeholders})`)
    args.push(...status)
  }
  if (createdBy) {
    // 单值精确匹配，优先级高于 createdByIn
    conditions.push('wi.created_by = ?')
    args.push(createdBy)
  } else if (createdByIn && createdByIn.length > 0) {
    // 多值 IN 匹配
    const placeholders = createdByIn.map(() => '?').join(', ')
    conditions.push(`wi.created_by IN (${placeholders})`)
    args.push(...createdByIn)
  }
  if (workflowId) {
    conditions.push('wi.workflow_id LIKE ?')
    args.push(`%${workflowId}%`)
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const countRow = db.prepare(`
    SELECT COUNT(*) as cnt
    FROM workflow_instances wi
    ${where}
  `).get(...args) as { cnt: number }

  const list = db.prepare(`
    SELECT wi.*, wd.name AS workflow_name
    FROM workflow_instances wi
    LEFT JOIN workflow_definitions wd ON wi.workflow_id = wd.workflow_id
    ${where}
    ORDER BY wi.created_at DESC
    LIMIT ? OFFSET ?
  `).all(...args, pageSize, offset) as InstanceWithName[]

  return {
    list,
    total: countRow.cnt,
    page,
    pageSize,
  }
}


// ── StepState ─────────────────────────────────────────────────

// 取某节点最新一行（execute_seq 最大）
export function getStepState(instanceId: string, stepId: string): StepState | null {
  return db.prepare(`
    SELECT * FROM step_states
    WHERE instance_id = ? AND step_id = ?
    ORDER BY execute_seq DESC LIMIT 1
  `).get(instanceId, stepId) as StepState | null
}

// 取所有节点的当前状态（每个节点取最新一行）
export function getAllStepStates(instanceId: string): StepState[] {
  return db.prepare(`
    SELECT * FROM step_states
    WHERE instance_id = ?
    GROUP BY step_id
    HAVING execute_seq = MAX(execute_seq)
  `).all(instanceId) as StepState[]
}

// 取某节点的完整执行历史
export function getStepHistory(instanceId: string, stepId: string): StepState[] {
  return db.prepare(`
    SELECT * FROM step_states
    WHERE instance_id = ? AND step_id = ?
    ORDER BY execute_seq ASC
  `).all(instanceId, stepId) as StepState[]
}

/** 判断节点是否历史上实际到达过。pending 只是预创建，不算到达；paused 由 dispatched/running 暂停而来，算到达。 */
export function hasReachedStep(instanceId: string, stepId: string): boolean {
  const row = db.prepare(`
    SELECT 1 FROM step_states
    WHERE instance_id = ?
      AND step_id = ?
      AND status IN ('paused', 'dispatched', 'running', 'completed', 'failed')
    LIMIT 1
  `).get(instanceId, stepId)
  return !!row
}

/**
 * 更新节点状态，返回是否成功（乐观锁）。
 * 当 status = 'dispatched' 时，额外要求当前状态必须是 'pending' 或 'paused'；
 * 当 status = 'running' 时，额外要求当前状态必须是 'pending'、'paused' 或 'dispatched'，
 * 防止并行场景下同一节点被多条链重复 dispatch/execute。
 */
export function updateStepStatus(
  instanceId: string,
  stepId: string,
  status: StepState['status'],
  extra?: { dispatched_at?: number; output?: StepOutput; inject_input?: Record<string, string> }
): boolean {
  const state = getStepState(instanceId, stepId)
  if (!state) throw new Error(`updateStepStatus: step not found: ${instanceId}/${stepId}`)

  const whereExtra =
    status === 'dispatched' ? "AND status IN ('pending', 'paused')" :
    status === 'running'    ? "AND status IN ('pending', 'paused', 'dispatched')" :
    status === 'paused'     ? "AND status IN ('dispatched', 'running')" :
    ''

  const result = db.prepare(`
    UPDATE step_states SET
      status = ?,
      dispatched_at = COALESCE(?, dispatched_at),
      output = COALESCE(?, output),
      inject_input = COALESCE(?, inject_input)
    WHERE instance_id = ? AND step_id = ? AND execute_seq = ? ${whereExtra}
  `).run(
    status,
    extra?.dispatched_at ?? null,
    extra?.output ? JSON.stringify(extra.output) : null,
    extra?.inject_input ? JSON.stringify(extra.inject_input) : null,
    instanceId,
    stepId,
    state.execute_seq,
  )

  return result.changes > 0
}

/**
 * owner 提交 task/review 输出时使用的原子状态更新。
 *
 * 它和调度器内部的 updateStepStatus 分开，是因为调度器允许 paused -> dispatched/running
 * 来恢复流程，但旧表单/旧聊天回调绝不能在 paused 后把节点重新写成 running/completed。
 */
export function updateWaitingStepStatus(
  instanceId: string,
  stepId: string,
  status: 'running' | 'completed',
  extra?: { output?: StepOutput }
): boolean {
  const state = getStepState(instanceId, stepId)
  if (!state) throw new Error(`updateWaitingStepStatus: step not found: ${instanceId}/${stepId}`)

  const result = db.prepare(`
    UPDATE step_states SET
      status = ?,
      output = COALESCE(?, output)
    WHERE instance_id = ?
      AND step_id = ?
      AND execute_seq = ?
      AND status IN ('dispatched', 'running')
  `).run(
    status,
    extra?.output ? JSON.stringify(extra.output) : null,
    instanceId,
    stepId,
    state.execute_seq,
  )

  return result.changes > 0
}

/** 暂停节点：仅允许从 dispatched/running 进入 paused。 */
export function pauseStep(instanceId: string, stepId: string): boolean {
  return updateStepStatus(instanceId, stepId, 'paused')
}

/**
 * 原子领取待派发节点，并同时校验实例仍在运行。
 * 该条件更新与 pauseInstance 串行竞争，避免实例暂停后产生新派发。
 */
export function dispatchStep(instanceId: string, stepId: string, dispatchedAt: number): boolean {
  const state = getStepState(instanceId, stepId)
  if (!state) throw new Error(`dispatchStep: step not found: ${instanceId}/${stepId}`)
  const result = db.prepare(`
    UPDATE step_states SET status = 'dispatched', dispatched_at = ?
    WHERE instance_id = ? AND step_id = ? AND execute_seq = ?
      AND status IN ('pending', 'paused')
      AND EXISTS (
        SELECT 1 FROM workflow_instances
        WHERE instance_id = ? AND status = 'running'
      )
  `).run(dispatchedAt, instanceId, stepId, state.execute_seq, instanceId)
  return result.changes > 0
}

/** 消息发送失败时，仅把当前仍为 dispatched 的节点恢复到领取前状态。 */
export function rollbackStepDispatch(instanceId: string, stepId: string, status: 'pending' | 'paused'): boolean {
  const state = getStepState(instanceId, stepId)
  if (!state) throw new Error(`rollbackStepDispatch: step not found: ${instanceId}/${stepId}`)
  const result = db.prepare(`
    UPDATE step_states SET status = ?, dispatched_at = NULL
    WHERE instance_id = ? AND step_id = ? AND execute_seq = ? AND status = 'dispatched'
      AND EXISTS (
        SELECT 1 FROM workflow_instances
        WHERE instance_id = ? AND status = 'running'
      )
  `).run(status, instanceId, stepId, state.execute_seq, instanceId)
  return result.changes > 0
}

/** 重置节点为 pending（首次写入用 seq=0，循环回跳用 seq+1），保留历史 */
export function resetStepForLoop(instanceId: string, stepId: string, injectInput: Record<string, string> = {}): void {
  const state = getStepState(instanceId, stepId)
  const seq = state ? state.execute_seq + 1 : 0

  db.prepare(`
    INSERT INTO step_states (instance_id, step_id, execute_seq, status, inject_input, created_at)
    VALUES (?, ?, ?, 'pending', ?, ?)
  `).run(instanceId, stepId, seq, JSON.stringify(injectInput), Date.now())
}

/** 按 created_at 倒序取最新一条执行记录（即当前最后进行到的节点） */
export function getLatestStepState(instanceId: string): StepState | null {
  return db.prepare(`
    SELECT * FROM step_states
    WHERE instance_id = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(instanceId) as StepState | null
}

export function getStepOutput(instanceId: string, stepId: string): StepOutput | null {
  const state = getStepState(instanceId, stepId)
  if (!state?.output) return null
  try { return JSON.parse(state.output) } catch { return null }
}

export function getInjectInput(instanceId: string, stepId: string): Record<string, string> | null {
  const state = getStepState(instanceId, stepId)
  if (!state?.inject_input) return null
  try { return JSON.parse(state.inject_input) } catch { return null }
}

// ── EdgeState ─────────────────────────────────────────────────

/**
 * 写入某条边在某个 from step 执行轮次下的状态。
 *
 * upsert 是为了同一轮执行内允许调度器重复设置同一条边状态：
 * 例如 condition 执行时会一次性把命中/未命中的分支都落库，重复调度只更新最新事实。
 */
export function upsertEdgeState(state: EdgeState): void {
  db.prepare(`
    INSERT INTO edge_states (
      instance_id, from_step_id, to_step_id, from_execute_seq, kind, branch, status, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(instance_id, from_step_id, to_step_id, from_execute_seq) DO UPDATE SET
      kind       = excluded.kind,
      branch     = excluded.branch,
      status     = excluded.status,
      updated_at = excluded.updated_at
  `).run(
    state.instance_id,
    state.from_step_id,
    state.to_step_id,
    state.from_execute_seq,
    state.kind,
    state.branch,
    state.status,
    state.updated_at,
  )
}

/**
 * 取每个 from_step_id 最新执行轮次产生的所有边状态。
 *
 * 恢复 graph 时需要的是“当前上游轮次的出边事实”，不是某条边自己的最新更新时间；
 * 因此先按 from_step_id 找 MAX(from_execute_seq)，再取该轮次下的全部出边。
 */
export function getLatestEdgeStates(instanceId: string): EdgeState[] {
  return db.prepare(`
    WITH latest_steps AS (
      SELECT ss.instance_id, ss.step_id, ss.execute_seq
      FROM step_states ss
      JOIN (
        SELECT instance_id, step_id, MAX(execute_seq) AS max_seq
        FROM step_states
        WHERE instance_id = ?
        GROUP BY instance_id, step_id
      ) latest
        ON latest.instance_id = ss.instance_id
       AND latest.step_id = ss.step_id
       AND latest.max_seq = ss.execute_seq
    ),
    latest_absent_from_edges AS (
      SELECT es.instance_id, es.from_step_id, MAX(es.from_execute_seq) AS max_seq
      FROM edge_states es
      LEFT JOIN latest_steps ls
        ON ls.instance_id = es.instance_id
       AND ls.step_id = es.from_step_id
      WHERE es.instance_id = ?
        AND ls.step_id IS NULL
      GROUP BY es.instance_id, es.from_step_id
    )
    SELECT es.*
    FROM edge_states es
    LEFT JOIN latest_steps ls
      ON ls.instance_id = es.instance_id
     AND ls.step_id = es.from_step_id
    LEFT JOIN latest_absent_from_edges latest_absent
      ON latest_absent.instance_id = es.instance_id
     AND latest_absent.from_step_id = es.from_step_id
    WHERE es.instance_id = ?
      AND (
        es.from_execute_seq = ls.execute_seq
        OR (
          ls.step_id IS NULL
          AND es.from_execute_seq = latest_absent.max_seq
        )
      )
  `).all(instanceId, instanceId, instanceId) as EdgeState[]
}

/**
 * 超时扫描：找出当前处于活跃状态（dispatched/running）且 created_at 超过阈値的节点。
 * 只看每个节点的最新一行（execute_seq 最大）。
 */
/**
 * 终止工作流实例：将 running/paused 实例标记为 failed。
 * 返回 true 表示成功，返回 false 表示实例不存在或已是终态。
 */
export function terminateInstance(instanceId: string): boolean {
  const result = db.prepare(`
    UPDATE workflow_instances SET status = 'failed', updated_at = ?
    WHERE instance_id = ? AND status IN ('running', 'paused')
  `).run(Date.now(), instanceId)
  return result.changes > 0
}

export function getTimedOutSteps(timeoutMs: number): Array<StepState & { workflow_id: string }> {
  const cutoff = Date.now() - timeoutMs
  return db.prepare(`
    SELECT ss.*, wi.workflow_id
    FROM step_states ss
    JOIN workflow_instances wi ON ss.instance_id = wi.instance_id
    WHERE ss.status IN ('dispatched', 'running')
      AND wi.status = 'running'
      AND ss.created_at < ?
      AND ss.execute_seq = (
        SELECT MAX(execute_seq) FROM step_states
        WHERE instance_id = ss.instance_id AND step_id = ss.step_id
      )
  `).all(cutoff) as Array<StepState & { workflow_id: string }>
}

// ── StepAutoGroup ─────────────────────────────────────────────

/**
 * 查询某 (instanceId, stepId) 对应的自动建群记录，不存在返回 null。
 */
export function getAutoGroup(instanceId: string, stepId: string): StepAutoGroup | null {
  return db.prepare(
    'SELECT * FROM step_auto_groups WHERE instance_id = ? AND step_id = ?'
  ).get(instanceId, stepId) as StepAutoGroup | null
}

/**
 * 保存自动建群记录（幂等，已有记录则忽略）。
 */
export function setAutoGroup(instanceId: string, stepId: string, groupId: string): void {
  db.prepare(`
    INSERT OR IGNORE INTO step_auto_groups (instance_id, step_id, group_id, created_at)
    VALUES (?, ?, ?, ?)
  `).run(instanceId, stepId, groupId, Date.now())
}

/**
 * 查询某实例下所有自动建群记录（实例结束时批量销毁用）。
 */
export function getAutoGroupsByInstance(instanceId: string): StepAutoGroup[] {
  return db.prepare(
    'SELECT * FROM step_auto_groups WHERE instance_id = ?'
  ).all(instanceId) as StepAutoGroup[]
}

/**
 * 查询所有已结束实例下仍保留的自动建群记录（定时销毁用）。
 */
export function getAutoGroupsForEndedInstances(): StepAutoGroup[] {
  return db.prepare(`
    SELECT sag.*
    FROM step_auto_groups sag
    JOIN workflow_instances wi ON wi.instance_id = sag.instance_id
    WHERE wi.status IN ('completed', 'failed')
    ORDER BY sag.created_at ASC
  `).all() as StepAutoGroup[]
}

/**
 * 删除某实例下所有自动建群记录（群已解散后清理 DB）。
 */
export function deleteAutoGroupsByInstance(instanceId: string): void {
  db.prepare('DELETE FROM step_auto_groups WHERE instance_id = ?').run(instanceId)
}

// ── ScheduledReminder（定时提醒）────────────────────────────────

/** 插入一条新的定时提醒记录 */
export function createScheduledReminder(reminder: ScheduledReminder): void {
  db.prepare(`
    INSERT INTO scheduled_reminders (
      id, creator_id, report_to, title, content, schedule_type, trigger_at, cron_expr,
      status, context, fired_count, max_fires, last_fired_at, group_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    reminder.id,
    reminder.creator_id,
    reminder.report_to,
    reminder.title,
    reminder.content,
    reminder.schedule_type,
    reminder.trigger_at,
    reminder.cron_expr,
    reminder.status,
    reminder.context,
    reminder.fired_count,
    reminder.max_fires,
    reminder.last_fired_at,
    reminder.group_id,
    reminder.created_at,
    reminder.updated_at,
  )
}

/** 按 ID 查询单条提醒，不存在返回 null */
export function getScheduledReminder(id: string): ScheduledReminder | null {
  return db.prepare('SELECT * FROM scheduled_reminders WHERE id = ?').get(id) as ScheduledReminder | null
}

/** 提醒列表查询参数 */
export type ListRemindersParams = {
  status?:    ScheduledReminderStatus   // 状态过滤，默认 'active'
  creatorId?: string                    // 创建者 ID 过滤
  keyword?:   string                    // 标题/内容模糊搜索
  page?:      number                    // 页码，默认 1
  pageSize?:  number                    // 每页条数，默认 20
}

/** 提醒列表查询结果 */
export type ListRemindersResult = {
  list:     ScheduledReminder[]
  total:    number
  page:     number
  pageSize: number
}

/** 分页查询提醒列表，支持按状态、创建者和关键词过滤 */
export function listScheduledReminders(params: ListRemindersParams = {}): ListRemindersResult {
  const { status, creatorId, keyword, page = 1, pageSize = 20 } = params
  const offset = (page - 1) * pageSize

  const conditions: string[] = []
  const args: unknown[] = []

  if (status) {
    conditions.push('status = ?')
    args.push(status)
  }
  if (creatorId) {
    conditions.push('creator_id = ?')
    args.push(creatorId)
  }
  if (keyword) {
    conditions.push('(title LIKE ? OR content LIKE ?)')
    args.push(`%${keyword}%`, `%${keyword}%`)
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const countRow = db.prepare(`SELECT COUNT(*) as cnt FROM scheduled_reminders ${where}`).get(...args) as { cnt: number }
  const list = db.prepare(`
    SELECT * FROM scheduled_reminders ${where}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `).all(...args, pageSize, offset) as ScheduledReminder[]

  return { list, total: countRow.cnt, page, pageSize }
}

/** 取消提醒：仅 active → cancelled，返回是否成功 */
export function cancelScheduledReminder(id: string): boolean {
  const result = db.prepare(`
    UPDATE scheduled_reminders SET status = 'cancelled', updated_at = ?
    WHERE id = ? AND status = 'active'
  `).run(Date.now(), id)
  return result.changes > 0
}

/** 提醒触发后更新计数和最后触发时间 */
export function updateReminderFired(id: string): void {
  db.prepare(`
    UPDATE scheduled_reminders SET
      fired_count = fired_count + 1,
      last_fired_at = ?,
      updated_at = ?
    WHERE id = ?
  `).run(Date.now(), Date.now(), id)
}

/** 将提醒标记为已完成（一次性触发后 / 周期性达到 maxFires 后） */
export function markReminderCompleted(id: string): void {
  db.prepare(`
    UPDATE scheduled_reminders SET status = 'fired', updated_at = ?
    WHERE id = ?
  `).run(Date.now(), id)
}

/** 查询所有 active 状态的提醒，用于 WFE 重启恢复 */
export function getActiveReminders(): ScheduledReminder[] {
  return db.prepare("SELECT * FROM scheduled_reminders WHERE status = 'active'").all() as ScheduledReminder[]
}
