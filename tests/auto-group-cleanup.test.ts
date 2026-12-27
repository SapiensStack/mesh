import { describe, it, expect, beforeEach, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const config = {
    autoGroupDismiss: {
      mode: 'immediate' as 'immediate' | 'hourly' | 'daily' | 'disabled',
      cron: undefined as string | undefined,
    },
  }
  const dismissGroup = vi.fn(async (_groupId: string) => {})
  const schedule = vi.fn((_cronExpr: string, _callback: () => Promise<void>) => ({ stop: vi.fn() }))
  return { config, dismissGroup, schedule }
})

vi.mock('node-cron', () => ({
  default:  { schedule: mocks.schedule },
  schedule: mocks.schedule,
}))

vi.mock('../src/config.js', () => ({
  Config: mocks.config,
}))

vi.mock('../src/teamchat/client.js', () => ({
  dismissGroup: mocks.dismissGroup,
}))

vi.mock('../src/db/repository.js', async () => {
  const m = await import('./helpers/mock-db.js')
  return m
})

import * as mockDb from './helpers/mock-db.js'
import {
  handleWorkflowEndedAutoGroups,
  startAutoGroupCleanupSchedule,
} from '../src/teamchat/auto-group-cleanup.js'

function seedInstance(instanceId: string, status: 'running' | 'paused' | 'completed' | 'failed') {
  mockDb.createInstance({
    instance_id: instanceId,
    workflow_id: `wf-${instanceId}`,
    status,
    created_by: 'manager',
    created_at: Date.now(),
    updated_at: Date.now(),
  })
}

describe('auto-group cleanup policy', () => {
  beforeEach(() => {
    mockDb.resetDb()
    mocks.dismissGroup.mockClear()
    mocks.schedule.mockClear()
    mocks.config.autoGroupDismiss.mode = 'immediate'
    mocks.config.autoGroupDismiss.cron = undefined
  })

  it('默认 immediate：工作流结束时立即解散并删除自动群记录', async () => {
    seedInstance('inst-immediate', 'completed')
    mockDb.setAutoGroup('inst-immediate', 'task-a', 'group-a')

    await handleWorkflowEndedAutoGroups('inst-immediate')

    expect(mocks.dismissGroup).toHaveBeenCalledWith('group-a')
    expect(mockDb.getAutoGroupsByInstance('inst-immediate')).toHaveLength(0)
  })

  it('hourly：工作流结束时保留自动群，等待定时清理', async () => {
    mocks.config.autoGroupDismiss.mode = 'hourly'
    mocks.config.autoGroupDismiss.cron = '0 * * * *'
    seedInstance('inst-hourly', 'completed')
    mockDb.setAutoGroup('inst-hourly', 'task-a', 'group-a')

    await handleWorkflowEndedAutoGroups('inst-hourly')

    expect(mocks.dismissGroup).not.toHaveBeenCalled()
    expect(mockDb.getAutoGroupsByInstance('inst-hourly')).toHaveLength(1)
  })

  it('定时清理只解散已结束实例下的自动群', async () => {
    mocks.config.autoGroupDismiss.mode = 'hourly'
    mocks.config.autoGroupDismiss.cron = '0 * * * *'
    seedInstance('inst-ended', 'failed')
    seedInstance('inst-running', 'running')
    mockDb.setAutoGroup('inst-ended', 'task-a', 'group-ended')
    mockDb.setAutoGroup('inst-running', 'task-a', 'group-running')

    startAutoGroupCleanupSchedule()
    const callback = mocks.schedule.mock.calls[0][1] as () => Promise<void>
    await callback()

    expect(mocks.dismissGroup).toHaveBeenCalledOnce()
    expect(mocks.dismissGroup).toHaveBeenCalledWith('group-ended')
    expect(mockDb.getAutoGroupsByInstance('inst-ended')).toHaveLength(0)
    expect(mockDb.getAutoGroupsByInstance('inst-running')).toHaveLength(1)
  })
})
