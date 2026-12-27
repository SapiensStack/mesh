import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import * as repo from '../db/repository.js'
import type { WorkflowDefinitionJSON, WorkflowRuntime, WorkflowStep } from '../db/schema.js'
import { buildGraph, canExecute } from './graph.js'
import { scheduler, validateDefinition } from './scheduler.js'
import { syncUpgradeProgress, isUpgradeProgressReady } from '../progress/writer.js'
import { syncUpgradeGroups } from '../teamchat/upgrade.js'
import { bindAgentLeasesToWorkflow } from '../teamchat/client.js'

export type UpgradeParams = {
  instanceId: string
  expectedWorkflowId: string
  targetWorkflowId: string
  reason: string
  leaseIds?: string[]
  callerAgentId: string
  isAdmin?: boolean
}

/** 比较节点职责而非未来路由：允许改连线，但已执行节点的 owner、脚本及输出契约必须保持。 */
function stepContent(step: WorkflowStep): unknown {
  const { dependsOn, onError, ...content } = step
  if (content.type === 'condition') {
    const { gotoOnYes, gotoOnNo, ...condition } = content
    return condition
  }
  return content
}

export function validateUpgrade(instanceId: string, oldDefinition: WorkflowDefinitionJSON, target: WorkflowDefinitionJSON, runtime: WorkflowRuntime): void {
  // 校验 1：先沿用定义校验，再反向检查每个恢复点是否存在通往终态的路径。
  // 这里只验证结构上的可达性，不预测条件表达式的实际运行结果。
  const graph = buildGraph(target)
  validateDefinition(target, graph)
  const canReachEnd = new Set(target.steps.filter(step => step.type === 'end').map(step => step.id))
  const queue = [...canReachEnd]
  for (let index = 0; index < queue.length; index++) {
    for (const edge of graph.inEdges(queue[index])) {
      if (canReachEnd.has(edge.from)) continue
      canReachEnd.add(edge.from)
      queue.push(edge.from)
    }
  }
  for (const point of runtime.frontier) {
    if (!canReachEnd.has(point.stepId)) throw new Error(`恢复节点 ${point.stepId} 在新图中无法继续到终态`)
  }
  // 校验 2：从本轮恢复点向前遍历，拒绝依赖已越过分支的汇合及没有正常后续的节点。
  // 不把历史 completed 当作新前置已满足，也不自动补跑恢复点之前新增的任务。
  const reachable = new Set(runtime.frontier.map(point => point.stepId))
  const future = [...reachable]
  for (let index = 0; index < future.length; index++) {
    for (const edge of graph.outEdges(future[index])) {
      if (reachable.has(edge.to)) continue
      reachable.add(edge.to)
      future.push(edge.to)
    }
  }
  for (const step of target.steps.filter(step => reachable.has(step.id))) {
    if (step.type === 'join' && graph.inEdges(step.id).some(edge => !reachable.has(edge.from))) {
      throw new Error(`汇合 ${step.id} 依赖无法从当前恢复位置继续的分支，暂不支持该次升级`)
    }
    if (step.type !== 'end' && !graph.outEdges(step.id).some(edge => edge.kind === (step.type === 'condition' ? 'condition' : 'normal'))) {
      throw new Error(`节点 ${step.id} 在新图中缺少正常后续路径`)
    }
  }
  // 校验 3：检查条件与注入表达式中显式引用的输出节点，避免删除节点后留下悬空引用。
  for (const step of target.steps) {
    if (step.type !== 'condition') continue
    for (const expression of [step.when, ...Object.values(step.injectInput ?? {})]) {
      for (const reference of expression.matchAll(/([\w-]+)\.output\.([\w]+)/g)) {
        if (!target.steps.some(item => item.id === reference[1])) throw new Error(`节点 ${step.id} 引用了不存在的输出 ${reference[1]}`)
      }
    }
  }
  // 校验 4：升级只改变任务流程，不迁移实例身份、群路由、汇报约定。
  for (const field of ['createdBy', 'requirementFrom', 'groupId', 'reportConfig'] as const) {
    if (!isDeepStrictEqual(oldDefinition[field], target[field])) throw new Error(`升级不能修改 ${field}`)
  }
  const states = repo.getAllStepStates(instanceId)
  if (states.some(state => state.status === 'dispatched' || state.status === 'running')) throw new Error('暂停尚未完成，请先恢复并重新暂停')
  // 校验 5：查完整历史保护已执行节点，不能用循环重置后的 pending 状态绕过保护。
  // 仅预建且未到达的 pending 不等于执行事实；承载本轮恢复进度的节点则必须保留。
  for (const oldStep of oldDefinition.steps) {
    const history = repo.getStepHistory(instanceId, oldStep.id)
    const reached = history.some(state => state.status !== 'pending')
    const needed = runtime.frontier.some(point => point.stepId === oldStep.id)
    const newStep = target.steps.find(step => step.id === oldStep.id)
    if ((reached || needed) && !newStep) throw new Error(`不能删除已执行或待延续节点 ${oldStep.id}`)
    if (reached && !isDeepStrictEqual(stepContent(oldStep), stepContent(newStep!))) {
      throw new Error(`不能修改已执行节点 ${oldStep.id} 的内容、owner 或输出契约`)
    }
  }
  // 校验 6：按仍有效的旧边事实检查在途汇合；部分分支已到达的场景暂不支持迁移。
  // 连续升级时跳过之前已隔离的轮次，避免把已失效转移重新用于校验。
  const oldGraph = buildGraph(oldDefinition)
  for (const edge of repo.getLatestEdgeStates(instanceId)) {
    const cutoff = runtime.edgeCutoffs[edge.from_step_id]
    if (cutoff !== undefined && edge.from_execute_seq <= cutoff) continue
    const targetEdge = oldGraph.edges.find(item => item.from === edge.from_step_id && item.to === edge.to_step_id && item.kind === edge.kind && (item.branch ?? null) === edge.branch)
    if (targetEdge) targetEdge.status = edge.status
  }
  for (const step of oldDefinition.steps.filter(step => step.type === 'join')) {
    const state = states.find(item => item.step_id === step.id)
    if (state?.status === 'completed') continue
    if (oldGraph.inEdges(step.id).some(edge => edge.status !== 'unreach')) {
      throw new Error(`暂不支持存在在途并行汇合 ${step.id} 的升级，请先推进至明确恢复位置`)
    }
  }
  // 校验 7：恢复位置必须仍对应原节点原轮次；可执行 pending 若漏记则要求重新暂停。
  if (!runtime.frontier.length || runtime.frontier.some(point => {
    const state = states.find(item => item.step_id === point.stepId)
    return !state || state.execute_seq !== point.executeSeq || !['pending', 'paused', 'dispatched', 'running'].includes(state.status)
  })) throw new Error('暂停恢复位置已变化或不存在，请先恢复并重新暂停')
  for (const state of states) {
    if (state.status === 'pending' && !runtime.frontier.some(point => point.stepId === state.step_id)) {
      const step = oldDefinition.steps.find(item => item.id === state.step_id)
      if (!step) continue
      const fromStepId = oldGraph.inEdges(step.id).find(edge => edge.status === 'passed')?.from
      if ((fromStepId || !oldGraph.inEdges(step.id).length || step.type === 'join') && canExecute(oldGraph, step, fromStepId) === 'yes') throw new Error(`待执行节点 ${state.step_id} 未记录恢复位置，请重新暂停`)
    }
  }
}

/**
 * 升级顺序：互斥 → 校验暂停与历史 → 绑定新增租约 → 原子切换定义 → 同步文件和群 → 等待显式恢复。
 * 数据库与外部系统不能共同提交；切换后同步失败不回滚历史，而是保持暂停并按原参数重试。
 */
export async function upgradeWorkflow(params: UpgradeParams) {
  // 1. 在第一个 await 之前占用实例级互斥位，整个操作期间拒绝重复升级、恢复和终止。
  scheduler.beginUpgrade(params.instanceId)
  try {
    // 2. 校验调用者、暂停状态和参数，再读取暂停时已落库的恢复位置。
    const instance = repo.getInstance(params.instanceId)
    if (!instance) throw new Error('实例不存在')
    if (!params.isAdmin && instance.created_by !== params.callerAgentId) throw new Error('只有实例创建者或管理员可以升级')
    if (instance.status !== 'paused') throw new Error('请先暂停实例，再规划和应用升级')
    if (!params.expectedWorkflowId || !params.targetWorkflowId || !params.reason?.trim()) throw new Error('旧定义、新定义和升级原因必填')
    if (params.leaseIds !== undefined && (!Array.isArray(params.leaseIds) || params.leaseIds.some(id => typeof id !== 'string' || !id.trim()))) throw new Error('leaseIds 必须是非空字符串数组')
    const runtime = repo.getWorkflowRuntime(params.instanceId)
    if (!runtime) throw new Error('缺少暂停恢复位置，请先恢复并重新暂停')
    let upgrade = runtime.upgrades.at(-1)
    // 3. 仅最新记录与当前关联共同匹配才视为重试；重试不重复切换，也不追加升级记录。
    const retry = upgrade?.from === params.expectedWorkflowId && upgrade.to === params.targetWorkflowId && instance.workflow_id === upgrade.to
    if (!retry) {
      // 4. 首次应用先确认旧异步调度已退出，再检查预期旧定义、新定义权限及完整升级约束。
      scheduler.assertPausedSettled(params.instanceId)
      if (instance.workflow_id !== params.expectedWorkflowId) throw new Error('实例定义已变化，请重新读取')
      if (params.expectedWorkflowId === params.targetWorkflowId) throw new Error('必须使用独立的新工作流定义')
      if (upgrade && !upgrade.synced) throw new Error('请先重试完成上次升级同步')
      const oldRow = repo.getDefinition(params.expectedWorkflowId)
      const newRow = repo.getDefinition(params.targetWorkflowId)
      if (!oldRow || !newRow) throw new Error('新旧定义必须已保存')
      if (!params.isAdmin && newRow.created_by !== params.callerAgentId) throw new Error('不能使用其他创建者的定义')
      const oldDefinition: WorkflowDefinitionJSON = JSON.parse(oldRow.definition)
      const target: WorkflowDefinitionJSON = JSON.parse(newRow.definition)
      validateUpgrade(params.instanceId, oldDefinition, target, runtime)
      // 5. 先由现有租约接口验证并绑定 ready 成员，避免切图后才发现新增 owner 不可用。
      // 绑定属于外部副作用；后续本地切换失败时必须报告已绑定事实，不能假装全部回滚。
      if (params.leaseIds?.length) {
        await bindAgentLeasesToWorkflow({ leaseIds: [...new Set(params.leaseIds)], workflowInstanceId: params.instanceId, workflowCreatedBy: instance.created_by, ownerUserIds: target.steps.flatMap(step => step.type === 'task' || step.type === 'review' ? [step.owner] : []) })
      }
      // 6. 隔离升级前已结束来源的旧轮次。原边历史保留，节点未来新轮次仍正常参与恢复。
      for (const state of repo.getAllStepStates(params.instanceId)) {
        if (state.status === 'completed' || state.status === 'failed') runtime.edgeCutoffs[state.step_id] = state.execute_seq
      }
      upgrade = { id: randomUUID(), from: params.expectedWorkflowId, to: params.targetWorkflowId, reason: params.reason.trim(), actor: params.callerAgentId, at: Date.now(), leaseIds: [...new Set(params.leaseIds ?? [])], frontier: structuredClone(runtime.frontier), synced: false }
      runtime.upgrades.push(upgrade)
      // 7. 外部绑定返回后再确认目标未被覆盖；定义关联和辅助状态通过同一条条件 UPDATE 写入。
      try {
        if (repo.getDefinition(params.targetWorkflowId)?.definition !== newRow.definition) throw new Error('目标定义已变化，请重新读取')
        repo.switchWorkflowDefinition(params.instanceId, params.expectedWorkflowId, params.targetWorkflowId, runtime)
      } catch (error) {
        if (upgrade.leaseIds.length) throw new Error(`新增租约已绑定原实例，但定义切换失败；请检查原实例后重试：${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
      // 8. 丢弃旧图缓存，下次 resume 根据新定义重建，不能继续沿用旧内存连线。
      scheduler.invalidateGraph(params.instanceId)
    } else if (!isDeepStrictEqual([...new Set(params.leaseIds ?? [])].sort(), [...upgrade!.leaseIds].sort())) {
      throw new Error('重试必须使用原升级的 leaseIds')
    }
    if (!upgrade) throw new Error('升级记录不存在')
    // 9. synced 不能代替文件检查；升级后若必要章节丢失，重试需要重新进入增量同步。
    if (upgrade.synced && !isUpgradeProgressReady(params.instanceId, JSON.parse(repo.getDefinition(upgrade.to)!.definition), upgrade.id)) {
      upgrade.synced = false
      repo.saveWorkflowRuntime(params.instanceId, runtime)
    }
    // 10. 按租约 → 文件 → 群成员的顺序补齐外围状态；各步骤可重复调用，不重建实例。
    if (!upgrade.synced) {
      try {
        const oldDefinition: WorkflowDefinitionJSON = JSON.parse(repo.getDefinition(upgrade.from)!.definition)
        const target: WorkflowDefinitionJSON = JSON.parse(repo.getDefinition(upgrade.to)!.definition)
        if (retry && upgrade.leaseIds.length) await bindAgentLeasesToWorkflow({ leaseIds: upgrade.leaseIds, workflowInstanceId: params.instanceId, workflowCreatedBy: instance.created_by, ownerUserIds: target.steps.flatMap(step => step.type === 'task' || step.type === 'review' ? [step.owner] : []) })
        syncUpgradeProgress(params.instanceId, oldDefinition, target, upgrade)
        await syncUpgradeGroups(params.instanceId, oldDefinition, target, runtime)
        upgrade.synced = true
        delete upgrade.error
      } catch (error) {
        // 关联已切换，记录实际失败原因并维持 synced=false；resume 会拒绝未完成的同步。
        upgrade.error = error instanceof Error ? error.message : String(error)
      }
      repo.saveWorkflowRuntime(params.instanceId, runtime)
    }
    // 11. 即使同步成功也保持 paused，由调用者确认结果后显式恢复原实例。
    return { instanceId: params.instanceId, workflowId: upgrade.to, status: 'paused' as const, upgrade: { ...upgrade }, message: upgrade.synced ? '升级同步完成，可恢复原实例' : '定义已切换，同步未完成；请使用相同参数重试，实例保持暂停' }
  } finally {
    // 成功或失败都释放进程内互斥位；持久化的未同步状态继续阻止错误恢复。
    scheduler.endUpgrade(params.instanceId)
  }
}
