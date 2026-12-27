import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ScheduledReminder } from '../src/db/schema.js'

const { reminders, mockGetUserKind } = vi.hoisted(() => ({
  reminders: new Map<string, any>(),
  mockGetUserKind: vi.fn(async () => 'unknown'),
}))

vi.mock('../src/db/repository.js', () => ({
  createScheduledReminder: vi.fn((reminder: ScheduledReminder) => {
    reminders.set(reminder.id, { ...reminder })
  }),
  getScheduledReminder: vi.fn((id: string) => reminders.get(id) ?? null),
  listScheduledReminders: vi.fn(({ status, creatorId } = {}) => {
    let list = [...reminders.values()]
    if (status) list = list.filter(r => r.status === status)
    if (creatorId) list = list.filter(r => r.creator_id === creatorId)
    return { list, total: list.length, page: 1, pageSize: 20 }
  }),
  cancelScheduledReminder: vi.fn((id: string) => {
    const reminder = reminders.get(id)
    if (reminder) reminders.set(id, { ...reminder, status: 'cancelled' })
  }),
  updateReminderFired: vi.fn(),
  markReminderCompleted: vi.fn(),
  getActiveReminders: vi.fn(() => [...reminders.values()].filter(r => r.status === 'active')),
}))

vi.mock('../src/teamchat/client.js', () => ({
  sendSystemNotification: vi.fn(async () => {}),
  getSelfName:            () => 'wfe',
  getUserKind:            mockGetUserKind,
}))

import { handleCreateReminder, handleCancelReminder } from '../src/reminder/service.js'

describe('reminder_create report_to 校验', () => {
  beforeEach(() => {
    reminders.clear()
    vi.clearAllMocks()
    mockGetUserKind.mockResolvedValue('person')
  })

  afterEach(() => {
    for (const reminder of reminders.values()) {
      if (reminder.status === 'active') handleCancelReminder(reminder.id)
    }
  })

  it('report_to 是合法 person 成员时允许创建，并按 trim 后 ID 入库', async () => {
    const result = await handleCreateReminder({
      creatorId: 'agent-a',
      title: '检查工单',
      scheduleType: 'once',
      delayMinutes: 10,
      reportTo: '  person-a  ',
    })

    const stored = reminders.get(result.id)
    expect(mockGetUserKind).toHaveBeenCalledWith('person-a')
    expect(stored?.report_to).toBe('person-a')
    expect(stored?.status).toBe('active')
  })

  it('report_to 为空时拒绝创建', async () => {
    await expect(handleCreateReminder({
      creatorId: 'agent-a',
      title: '检查工单',
      scheduleType: 'once',
      delayMinutes: 10,
      reportTo: '   ',
    })).rejects.toThrow(/report_to 不能为空/)

    expect(mockGetUserKind).not.toHaveBeenCalled()
    expect(reminders.size).toBe(0)
  })

  it('report_to 不是 person 成员时拒绝创建', async () => {
    mockGetUserKind.mockResolvedValueOnce('agent')

    await expect(handleCreateReminder({
      creatorId: 'agent-a',
      title: '检查工单',
      scheduleType: 'once',
      delayMinutes: 10,
      reportTo: 'agent-b',
    })).rejects.toThrow(/report_to 必须是 sabio 系统中合法的 person 成员/)

    expect(reminders.size).toBe(0)
  })

  it('report_to 在 sabio 系统不存在时拒绝创建', async () => {
    mockGetUserKind.mockResolvedValueOnce('unknown')

    await expect(handleCreateReminder({
      creatorId: 'agent-a',
      title: '检查工单',
      scheduleType: 'once',
      delayMinutes: 10,
      reportTo: 'missing-user',
    })).rejects.toThrow(/report_to 必须是 sabio 系统中合法的 person 成员/)

    expect(reminders.size).toBe(0)
  })
})
