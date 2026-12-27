import { describe, expect, it, vi } from 'vitest'
import { findSabioMeta } from '@sanguinius/sabio-client-sdk'
import { notifyWorkflowEndedOwners } from '../src/teamchat/workflow-ended.js'
import type { WorkflowDefinitionJSON } from '../src/db/schema.js'

const definition: WorkflowDefinitionJSON = {
  workflowId: 'wf-cleanup', name: '清理工作流', description: '测试',
  createdBy: 'manager', requirementFrom: 'requester',
  steps: [
    { id: 'start', type: 'start', name: '开始', description: '开始' },
    { id: 'task-a', type: 'task', name: '执行', description: '执行', owner: 'developer', reminder: {} },
    { id: 'task-b', type: 'task', name: '执行', description: '执行', owner: 'developer', reminder: {} },
    { id: 'review', type: 'review', name: '审核', description: '审核', owner: 'qa', reminder: {} },
    { id: 'end', type: 'end', name: '结束', description: '结束', status: 'success' },
  ],
}

describe('实例结束通知', () => {
  it.each(['completed', 'failed'] as const)('%s 时私聊所有 task/review owner 并去重', async status => {
    const sendDirect = vi.fn(async (_to: string, _content: string) => {})
    await notifyWorkflowEndedOwners({ instanceId: 'inst-1', definition, status, selfName: 'wfe', sendDirect })
    expect(sendDirect.mock.calls.map(([to]) => to)).toEqual(['developer', 'qa'])
    for (const [, content] of sendDirect.mock.calls) {
      expect(findSabioMeta(content, 'wfe', 1)?.fields).toMatchObject({
        type: 'workflow', event: status, instanceId: 'inst-1', stepId: '', selfName: 'wfe',
      })
    }
  })

  it('单个收件人通知失败不阻断其余通知或抛出终态回收错误', async () => {
    const sendDirect = vi.fn(async (to: string, _content: string) => {
      if (to === 'developer') throw new Error('send failed')
    })
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(notifyWorkflowEndedOwners({ instanceId: 'inst-1', definition, status: 'failed', selfName: 'wfe', sendDirect })).resolves.toBeUndefined()
      expect(sendDirect.mock.calls.map(([to]) => to)).toEqual(['developer', 'qa'])
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('developer'), expect.any(Error))
    } finally {
      errorLog.mockRestore()
    }
  })
})
