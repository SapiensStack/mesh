import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { WorkflowDefinitionJSON } from '../src/db/schema.js'

const mocks = vi.hoisted(() => {
  const groups = new Map<string, { group_id: string }>()
  return {
    groups,
    createGroup: vi.fn(async (_name: string, _memberIds: string[]) => ({ id: 'group-workflow' })),
    getUserSuperiors: vi.fn(async () => []),
    getSelfId: vi.fn(() => 'wfe-id'),
  }
})

vi.mock('../src/db/repository.js', () => ({
  getAutoGroup: (instanceId: string, stepId: string) => mocks.groups.get(`${instanceId}:${stepId}`) ?? null,
  setAutoGroup: (instanceId: string, stepId: string, groupId: string) => {
    mocks.groups.set(`${instanceId}:${stepId}`, { group_id: groupId })
  },
}))

vi.mock('../src/teamchat/client.js', () => ({
  createGroup: mocks.createGroup,
  dismissGroup: vi.fn(async () => {}),
  getUserSuperiors: mocks.getUserSuperiors,
  getSelfId: mocks.getSelfId,
  getUserKind: vi.fn(async () => 'unknown'),
}))

import { ensureAutoGroup, ensureWorkflowAutoGroup } from '../src/teamchat/auto-group.js'

describe('ensureWorkflowAutoGroup', () => {
  beforeEach(() => {
    mocks.groups.clear()
    mocks.createGroup.mockClear()
    mocks.getUserSuperiors.mockClear()
    mocks.getSelfId.mockClear()
  })

  it('groupId=true 时建立包含全流程相关人的实例级大群，并幂等复用', async () => {
    const definition: WorkflowDefinitionJSON = {
      workflowId: 'wf-auto-big-group',
      name: '自动大群流程',
      description: '验证 groupId=true',
      createdBy: 'manager',
      requirementFrom: 'pm',
      groupId: true,
      steps: [
        { id: 'start', type: 'start', name: '开始', description: '流程入口' },
        { id: 'task-a', type: 'task', name: '开发', description: '开发任务', owner: 'dev', dependsOn: ['start'], reminder: {} },
        { id: 'task-b', type: 'task', name: '测试', description: '测试任务', owner: 'qa', dependsOn: ['task-a'], reminder: {} },
        { id: 'review-a', type: 'review', name: '评审', description: '评审任务', owner: 'manager', dependsOn: ['task-b'], reminder: {} },
        { id: 'end', type: 'end', name: '结束', description: '结束节点', status: 'success', dependsOn: ['review-a'] },
      ],
    }

    const first = await ensureWorkflowAutoGroup({ instanceId: 'inst-1', definition })
    const second = await ensureWorkflowAutoGroup({ instanceId: 'inst-1', definition })

    expect(first).toBe('group-workflow')
    expect(second).toBe('group-workflow')
    expect(mocks.createGroup).toHaveBeenCalledTimes(1)
    expect(mocks.createGroup).toHaveBeenCalledWith(
      '自动大群流程-inst-1',
      expect.arrayContaining(['manager', 'pm', 'wfe-id', 'dev', 'qa']),
      {
        workflowInstanceId: 'inst-1',
      },
    )
    expect(mocks.getUserSuperiors).not.toHaveBeenCalled()
  })

  it('节点级自动沟通群默认包含 WFE 自身', async () => {
    await ensureAutoGroup({
      instanceId:       'inst-step-1',
      stepId:           'task-a',
      workflowName:     '需求流程',
      stepName:         '开发',
      ownerId:          'dev',
      createdBy:        'manager',
      requirementFrom:  'pm',
    })

    expect(mocks.createGroup).toHaveBeenCalledOnce()
    expect(mocks.createGroup).toHaveBeenCalledWith(
      '需求流程-开发-inst-step-1',
      expect.arrayContaining(['dev', 'manager', 'pm', 'wfe-id']),
      {
        workflowInstanceId: 'inst-step-1',
        stepId: 'task-a',
        ownerId: 'dev',
      },
    )
    expect(mocks.getUserSuperiors).not.toHaveBeenCalled()
  })
})
