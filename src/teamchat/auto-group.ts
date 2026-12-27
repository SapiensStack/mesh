/**
 * 自动建群工具
 *
 * 针对没有配置 groupId 的工作流节点，在首次 dispatch 时自动建立沟通小群，
 * 后续所有消息（dispatch / reminder / resume / callback 错误提示）复用同一个群。
 *
 * 群名：{workflowName}-{stepName}-{instanceId}
 * 群成员：step.owner + 引擎自身 + requirementFrom（可选）+ createdBy
 * 生命周期：per-step，(instanceId, stepId) 为键，实例结束时批量销毁。
 */

import { getAutoGroup, setAutoGroup } from '../db/repository.js'
import { createGroup, getSelfId } from './client.js'
import type { TaskStep, ReviewStep, WorkflowDefinitionJSON, WorkflowStep } from '../db/schema.js'

const WORKFLOW_AUTO_GROUP_STEP_ID = '__workflow_auto_group__'

function isOwnedStep(step: WorkflowStep): step is TaskStep | ReviewStep {
  return step.type === 'task' || step.type === 'review'
}

async function buildStepMemberIds(params: {
  ownerId: string
  createdBy: string
  requirementFrom?: string
}): Promise<string[]> {
  const memberSet = new Set<string>()
  memberSet.add(params.ownerId)
  memberSet.add(params.createdBy)
  memberSet.add(getSelfId())
  if (params.requirementFrom) memberSet.add(params.requirementFrom)
  return [...memberSet]
}

export type StepTeamchatContext = {
  workflowName: string
  stepName: string
  createdBy: string
  requirementFrom?: string
  ownerId: string
  memberIds: string[]
}

/**
 * 构造某个 task/review 节点的小群上下文。
 *
 * 自动小群和 Sabio 侧临时 agent 小群都复用这一套成员规则，避免两边漂移。
 */
export async function buildStepTeamchatContext(params: {
  instanceId: string
  definition: WorkflowDefinitionJSON
  stepId: string
}): Promise<StepTeamchatContext | null> {
  const step = params.definition.steps.find(s => s.id === params.stepId)
  if (!step || !isOwnedStep(step)) return null

  return {
    workflowName:     params.definition.name,
    stepName:         step.name,
    createdBy:        params.definition.createdBy,
    requirementFrom:  params.definition.requirementFrom,
    ownerId:          step.owner,
    memberIds:        await buildStepMemberIds({
      ownerId: step.owner,
      createdBy: params.definition.createdBy,
      requirementFrom: params.definition.requirementFrom,
    }),
  }
}

/**
 * 确保某节点对应的自动群已存在，并返回 groupId。
 * 如果群尚未创建，则调用 sabio API 建群并持久化记录。
 * 建群失败时抛出异常，由调用方决定是否 fallback。
 *
 * @param instanceId    工作流实例 ID
 * @param stepId        节点 ID
 * @param workflowName  工作流名称（用于群名）
 * @param stepName      节点名称（用于群名）
 * @param ownerId       节点负责人 ID
 * @param createdBy     工作流创建人 ID
 * @param requirementFrom 需求来源人 ID（可选）
 */
export async function ensureAutoGroup(opts: {
  instanceId:      string
  stepId:          string
  workflowName:    string
  stepName:        string
  ownerId:         string
  createdBy:       string
  requirementFrom?: string
}): Promise<string> {
  const { instanceId, stepId, workflowName, stepName, ownerId, createdBy, requirementFrom } = opts

  // 幂等：已有记录直接返回
  const existing = getAutoGroup(instanceId, stepId)
  if (existing) return existing.group_id

  const groupName = `${workflowName}-${stepName}-${instanceId}`
  const memberIds = await buildStepMemberIds({
    ownerId,
    createdBy,
    requirementFrom,
  })

  const created = await createGroup(groupName, memberIds, {
    workflowInstanceId: instanceId,
    stepId,
    ownerId,
  })
  setAutoGroup(instanceId, stepId, created.id)

  console.log(`[auto-group] Created group "${groupName}" (${created.id}) for step ${stepId} with ${memberIds.length} members`)
  return created.id
}

/**
 * 确保某实例对应的自动大群已存在，并返回 groupId。
 * 当 definition.groupId === true 时使用：全流程所有 task/review 负责人复用同一个群。
 */
export async function ensureWorkflowAutoGroup(opts: {
  instanceId: string
  definition: WorkflowDefinitionJSON
}): Promise<string> {
  const { instanceId, definition } = opts

  const existing = getAutoGroup(instanceId, WORKFLOW_AUTO_GROUP_STEP_ID)
  if (existing) return existing.group_id

  const memberSet = new Set<string>()
  memberSet.add(definition.createdBy)
  memberSet.add(getSelfId())
  if (definition.requirementFrom) memberSet.add(definition.requirementFrom)

  const ownerIds = [...new Set(definition.steps.filter(isOwnedStep).map(step => step.owner))]
  for (const ownerId of ownerIds) {
    memberSet.add(ownerId)
  }

  const groupName = `${definition.name}-${instanceId}`
  const memberIds = [...memberSet]

  const created = await createGroup(groupName, memberIds, {
    workflowInstanceId: instanceId,
  })
  setAutoGroup(instanceId, WORKFLOW_AUTO_GROUP_STEP_ID, created.id)

  console.log(`[auto-group] Created workflow group "${groupName}" (${created.id}) for instance ${instanceId} with ${memberIds.length} members`)
  return created.id
}

export function getWorkflowAutoGroupId(instanceId: string): string | null {
  return getAutoGroup(instanceId, WORKFLOW_AUTO_GROUP_STEP_ID)?.group_id ?? null
}
