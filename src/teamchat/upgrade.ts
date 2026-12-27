import { getAutoGroupsByInstance, saveWorkflowRuntime, getOtherWorkflowGroupMembers } from '../db/repository.js'
import type { WorkflowDefinitionJSON, WorkflowRuntime, WorkflowStep } from '../db/schema.js'
import { buildGraph } from '../engine/graph.js'
import { getSelfId } from './client.js'
import { getTeamchatApi, postTeamchatApi, requestTeamchatApi } from './api.js'

function owners(steps: WorkflowStep[]): string[] {
  return [...new Set(steps.flatMap(step => step.type === 'task' || step.type === 'review' ? [step.owner] : []))]
}

/**
 * 只调整本流程受管成员，不回收租约；租约仍由实例结束逻辑统一释放。
 * additionalRoots 用于升级后的人工回退：先补回目标路径需要的人，仅增员，不在回退过程中退群。
 */
export async function syncUpgradeGroups(instanceId: string, oldDefinition: WorkflowDefinitionJSON, target: WorkflowDefinitionJSON, runtime: WorkflowRuntime, additionalRoots: string[] = []): Promise<void> {
  // 1. 从恢复点遍历所有未来路径，包括循环和两侧条件分支，不按本轮完成状态直接减员。
  const graph = buildGraph(target)
  const reachable = new Set([...runtime.frontier.map(point => point.stepId), ...additionalRoots])
  const queue = [...reachable]
  for (let index = 0; index < queue.length; index++) {
    for (const edge of graph.outEdges(queue[index])) {
      if (reachable.has(edge.to)) continue
      reachable.add(edge.to)
      queue.push(edge.to)
    }
  }
  // 2. 实例大群管理未来全部 owner；节点小群只管理对应 owner；元数据专用群保持原样。
  const protectedIds = new Set([getSelfId(), target.createdBy, target.requirementFrom])
  const groups = getAutoGroupsByInstance(instanceId)
  const plans = groups.map(group => {
    const shared = group.step_id === '__workflow_auto_group__'
    return {
      groupId: group.group_id,
      initialManaged: owners(oldDefinition.steps.filter(step => shared || step.id === group.step_id)),
      needed: owners(target.steps.filter(step => reachable.has(step.id) && (shared || step.id === group.step_id))),
    }
  })
  if (typeof target.groupId === 'string') {
    // 指定已有群没有可靠的历史受管名单，从空集合开始，只接管本次引擎实际新增的成员。
    plans.push({ groupId: target.groupId, initialManaged: [], needed: owners(target.steps.filter(step => reachable.has(step.id))) })
  }
  runtime.managedMembers ??= {}
  for (const plan of plans) {
    // 3. 读取真实成员，并保护身份成员及共享此群的其他活跃流程所需人员。
    const apiPath = `/api/groups/${encodeURIComponent(plan.groupId)}/members`
    const group = await getTeamchatApi<{ created_by: string; members: Array<{ id: string }> }>(apiPath)
    const existing = new Set(group.members.map(member => member.id))
    const managed = new Set(runtime.managedMembers[plan.groupId] ?? plan.initialManaged)
    const needed = new Set([...plan.needed, ...protectedIds, ...getOtherWorkflowGroupMembers(instanceId, plan.groupId)])
    const additions = [...needed].filter(member => !existing.has(member))
    const removals = additionalRoots.length ? [] : [...managed].filter(member => !needed.has(member) && existing.has(member) && !protectedIds.has(member))
    // 4. 退群只作用于受管集合，并在任何群变更前确认踢人权限，避免明知无法完成仍先部分执行。
    if (removals.length && group.created_by !== getSelfId()) throw new Error(`群 ${plan.groupId} 退群同步缺少创建者权限`)
    // 5. 外部加人前先记录拟接管成员；即使响应丢失，重试仍能识别这批成员的管理归属。
    for (const member of additions) managed.add(member)
    runtime.managedMembers[plan.groupId] = [...managed]
    saveWorkflowRuntime(instanceId, runtime)
    // 6. 先增后减；任一步失败由升级入口记录，重试重新读取真实成员以跳过已完成操作。
    if (additions.length) await postTeamchatApi(apiPath, { memberIds: additions })
    for (const member of removals) await requestTeamchatApi('DELETE', `${apiPath}/${encodeURIComponent(member)}`)
    // 7. 外部操作成功后收敛受管名单；人工加入且未受管的人员不会被纳入删除范围。
    runtime.managedMembers[plan.groupId] = [...managed].filter(member => additionalRoots.length || needed.has(member))
    saveWorkflowRuntime(instanceId, runtime)
  }
}
