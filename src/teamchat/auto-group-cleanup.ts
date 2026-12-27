/**
 * 自动建群清理策略。
 *
 * 默认保持旧行为：工作流终态后立即解散自动群。
 * 配置为 hourly/daily 时，终态只保留记录，由定时任务批量清理已结束实例的自动群。
 */
import cron from 'node-cron'
import { Config } from '../config.js'
import {
  getAutoGroupsByInstance,
  deleteAutoGroupsByInstance,
  getAutoGroupsForEndedInstances,
} from '../db/repository.js'
import { dismissGroup } from './client.js'

type EndedAutoGroup = {
  instance_id: string
  step_id:     string
  group_id:    string
}

async function dismissGroups(records: EndedAutoGroup[], logPrefix: string): Promise<void> {
  if (records.length === 0) return

  for (const r of records) {
    try {
      await dismissGroup(r.group_id)
      console.log(`${logPrefix} dismissed auto-group ${r.group_id} for ${r.instance_id}/${r.step_id}`)
    } catch (err) {
      console.warn(`${logPrefix} failed to dismiss auto-group ${r.group_id}: ${err}`)
    }
  }

  const instanceIds = new Set(records.map(r => r.instance_id))
  for (const instanceId of instanceIds) {
    deleteAutoGroupsByInstance(instanceId)
  }
  console.log(`${logPrefix} destroyed ${records.length} auto-group(s) across ${instanceIds.size} instance(s)`)
}

/**
 * 批量销毁某实例下所有自动建群，并清理 DB 记录。
 * 解散失败不阻断工作流终态处理。
 */
export async function dismissInstanceAutoGroups(instanceId: string): Promise<void> {
  await dismissGroups(getAutoGroupsByInstance(instanceId), '[auto-group]')
}

/**
 * 工作流进入终态后的统一入口。
 */
export async function handleWorkflowEndedAutoGroups(instanceId: string): Promise<void> {
  const { mode } = Config.autoGroupDismiss

  if (mode === 'immediate') {
    await dismissInstanceAutoGroups(instanceId)
    return
  }

  if (mode === 'disabled') {
    console.log(`[auto-group] auto dismiss disabled, preserving groups for instance ${instanceId}`)
    return
  }

  console.log(`[auto-group] auto dismiss deferred (${mode}), preserving groups for scheduled cleanup: ${instanceId}`)
}

/**
 * 启动定时清理任务。仅 hourly/daily 模式注册。
 */
export function startAutoGroupCleanupSchedule(): void {
  const { mode, cron: cronExpr } = Config.autoGroupDismiss
  if (!cronExpr) {
    console.log(`[auto-group] scheduled cleanup disabled (mode: ${mode})`)
    return
  }

  cron.schedule(cronExpr, async () => {
    const records = getAutoGroupsForEndedInstances()
    await dismissGroups(records, '[auto-group-schedule]')
  })

  console.log(`[auto-group] scheduled cleanup started (mode: ${mode}, cron: ${cronExpr})`)
}
