/**
 * ReportService
 *
 * 职责：按工作流实例的 reportConfig.intervalMinutes 注册定时任务，到点提醒汇报人汇报。
 * 不负责进展查询和汇报写入（分别在 query.ts 和 writer.ts 中处理）。
 */

import { sendGroup, sendSystemNotification, getSelfName } from '../teamchat/client.js'
import { getWorkflowAutoGroupId } from '../teamchat/auto-group.js'
import type { WorkflowDefinitionJSON } from '../db/schema.js'
import { buildReportReminderMessage } from '../messages/index.js'
import { resolveIntervalMinutes, scheduleAlignedInterval, type IntervalScheduleHandle } from '../monitor/interval-schedule.js'

/**
 * 工作流结束后（正常/异常/手动终止）立即发送一次汇报提醒。
 * 不管有无 reportConfig 均执行，reporter 降级为 createdBy。
 */
export async function sendWorkflowEndReport(instanceId: string, definition: WorkflowDefinitionJSON): Promise<void> {
  const reporter = definition.reportConfig?.reporter ?? definition.createdBy

  try {
    const msg = buildReportReminderMessage({
      workflowName: definition.name,
      instanceId,
      reporter,
      requirementFrom: definition.requirementFrom,
      selfName: getSelfName(),
    })
    const groupId = resolveReportGroupId(instanceId, definition)
    if (groupId) {
      await sendGroup(groupId, `@${reporter} ${msg}`)
    } else {
      await sendSystemNotification(reporter, msg)
    }
    console.log(`[report] end-report sent to ${reporter} for instance ${instanceId}`)
  } catch (err) {
    console.warn(`[report] failed to send end-report for ${instanceId}:`, err)
  }
}

// ── 内部状态 ─────────────────────────────────────────────────

/** key: instanceId → interval task */
const scheduledTasks = new Map<string, IntervalScheduleHandle>()

// ── 公开接口 ─────────────────────────────────────────────────

/**
 * 为工作流实例注册定时汇报提醒。
 * 如果 definition 没有 reportConfig 则跳过。
 * 幂等：同一实例重复注册只保留最新的。
 */
export function registerReportSchedule(instanceId: string, definition: WorkflowDefinitionJSON, workflowStartedAt: number): void {
  const rc = definition.reportConfig
  if (!rc) return

  const key = instanceId

  // 已注册则先停掉
  const existing = scheduledTasks.get(key)
  if (existing) {
    existing.stop()
    scheduledTasks.delete(key)
  }

  // reporter 未设置时兑底使用 createdBy
  const reporter = rc.reporter ?? definition.createdBy
  const intervalMinutes = resolveIntervalMinutes(rc, 30)

  const task = scheduleAlignedInterval(workflowStartedAt, intervalMinutes, async () => {
    try {
      const msg = buildReportReminderMessage({
        workflowName: definition.name,
        instanceId,
        reporter,
        requirementFrom: definition.requirementFrom,
        selfName: getSelfName(),
      })

      const groupId = resolveReportGroupId(instanceId, definition)
      if (groupId) {
        await sendGroup(groupId, `@${reporter} ${msg}`)
      } else {
        await sendSystemNotification(reporter, msg)
      }
      console.log(`[report] reminder sent to ${reporter} for instance ${instanceId}`)
    } catch (err) {
      console.warn(`[report] failed to send reminder for ${instanceId}:`, err)
    }
  })

  scheduledTasks.set(key, task)
  console.log(`[report] schedule registered: ${instanceId} (interval: ${intervalMinutes}m → reporter: ${reporter})`)
}

function resolveReportGroupId(instanceId: string, definition: WorkflowDefinitionJSON): string | undefined {
  if (typeof definition.groupId === 'string') return definition.groupId
  if (definition.groupId === true) return getWorkflowAutoGroupId(instanceId) ?? undefined
  return undefined
}

/**
 * 停止某实例的定时汇报（实例完成/失败时调用）。
 */
export function unregisterReportSchedule(instanceId: string, definition: WorkflowDefinitionJSON): void {
  const rc = definition.reportConfig
  if (!rc) return

  const key = instanceId
  const task = scheduledTasks.get(key)
  if (task) {
    task.stop()
    scheduledTasks.delete(key)
    console.log(`[report] schedule unregistered: ${instanceId}`)
  }
}
