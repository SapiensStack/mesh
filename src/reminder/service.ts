/**
 * 定时提醒服务
 *
 * 职责：
 * - 创建一次性 / 周期性定时提醒，持久化到 DB
 * - 使用 setTimeout（一次性）或 node-cron（周期性）注册内存定时器
 * - 到时触发后通过 teamchat 向创建者发送提醒消息
 * - 服务重启时从 DB 恢复所有 active 提醒的内存定时器
 *
 * 调度策略：
 *   once     → setTimeout(callback, delay)，触发后标记 fired
 *   recurring → node-cron 注册 cron job，每次触发递增 fired_count，达到 max_fires 后停止
 */

import { randomUUID } from 'crypto'
import cron from 'node-cron'
import {
  createScheduledReminder, getScheduledReminder, listScheduledReminders,
  cancelScheduledReminder, updateReminderFired, markReminderCompleted,
  getActiveReminders,
} from '../db/repository.js'
import type { ListRemindersParams, ListRemindersResult } from '../db/repository.js'
import type { ScheduledReminder } from '../db/schema.js'
import { sendSystemNotification, getSelfName, getUserKind, createGroup, dismissGroup, getSystemUserId } from '../teamchat/client.js'
import { buildScheduledReminderMessage } from '../messages/index.js'

// ── 约束常量 ────────────────────────────────────────────────

/** 单用户最大活跃提醒数 */
const MAX_ACTIVE_PER_USER = 50
/** 一次性提醒最远触发时间（天） */
const MAX_ONCE_DELAY_DAYS = 30
/** context JSON 字符串最大长度（字节） */
const MAX_CONTEXT_LENGTH = 4096

// ── 内存定时器 ──────────────────────────────────────────────
// 提醒持久化在 DB，定时器仅存内存；重启时由 recoverReminders() 重建。

/** 一次性提醒：id → setTimeout 句柄 */
const onceTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** 周期性提醒：id → node-cron ScheduledTask */
const cronJobs = new Map<string, ReturnType<typeof cron.schedule>>()

// ── 创建提醒 ────────────────────────────────────────────────

/** MCP reminder_create 的入参 */
export type CreateReminderParams = {
  creatorId:     string                     // 创建者用户 ID
  title:         string                     // 提醒标题
  content?:      string                     // 提醒正文
  scheduleType:  'once' | 'recurring'       // 提醒类型
  triggerAt?:    string                     // ISO 8601 触发时间（once 用）
  delayMinutes?: number                     // 延迟分钟数（once 用，与 triggerAt 二选一）
  cronExpr?:     string                     // cron 表达式（recurring 用）
  maxFires?:     number                     // 最大触发次数（recurring 用）
  context?:      Record<string, unknown>    // 自由上下文，触发时原样回传
  reportTo:      string                     // 提醒触发后 agent 应向谁汇报结果，必填
}

/** MCP reminder_create 的返回值 */
export type CreateReminderResult = {
  id:            string
  title:         string
  schedule_type: string
  trigger_at?:   number
  cron_expr?:    string
  status:        string
  created_at:    number
}

/**
 * 创建定时提醒。
 *
 * 流程：校验参数 → 写入 DB → 注册内存定时器 → 返回结果。
 * 一次性提醒通过 trigger_at 或 delay_minutes 指定触发时间（二选一）；
 * 周期性提醒通过 cron_expr 指定触发规则。
 */
export async function handleCreateReminder(params: CreateReminderParams): Promise<CreateReminderResult> {
  const { creatorId, title, content, scheduleType, triggerAt, delayMinutes, cronExpr, maxFires, context, reportTo } = params

  const normalizedReportTo = reportTo.trim()
  if (!normalizedReportTo) {
    throw new ReminderError('report_to 不能为空，必须指定提醒触发后的汇报对象')
  }
  const reportToKind = await getUserKind(normalizedReportTo)
  if (reportToKind !== 'person') {
    throw new ReminderError(`report_to 必须是 sabio 系统中合法的 person 成员: ${normalizedReportTo}`)
  }

  // 校验 active 数量上限，防止单用户创建过多提醒导致内存定时器膨胀
  const existing = listScheduledReminders({ status: 'active', creatorId, pageSize: 1 })
  if (existing.total >= MAX_ACTIVE_PER_USER) {
    throw new ReminderError(`每个用户最多 ${MAX_ACTIVE_PER_USER} 个活跃提醒，请先取消不需要的提醒`)
  }

  // 校验 context 长度
  const contextStr = context ? JSON.stringify(context) : null
  if (contextStr && contextStr.length > MAX_CONTEXT_LENGTH) {
    throw new ReminderError(`context 长度不能超过 ${MAX_CONTEXT_LENGTH} 字符`)
  }

  const now = Date.now()
  let resolvedTriggerAt: number | null = null

  // 根据 scheduleType 校验并解析触发时间
  if (scheduleType === 'once') {
    if (triggerAt) {
      const parsed = new Date(triggerAt).getTime()
      if (isNaN(parsed)) throw new ReminderError(`trigger_at 格式无效: ${triggerAt}`)
      if (parsed <= now) throw new ReminderError('trigger_at 不能是过去的时间')
      if (parsed - now > MAX_ONCE_DELAY_DAYS * 24 * 60 * 60 * 1000) {
        throw new ReminderError(`一次性提醒最远不能超过 ${MAX_ONCE_DELAY_DAYS} 天`)
      }
      resolvedTriggerAt = parsed
    } else if (delayMinutes !== undefined) {
      if (delayMinutes < 1) throw new ReminderError('delay_minutes 最小为 1 分钟')
      if (delayMinutes > MAX_ONCE_DELAY_DAYS * 24 * 60) {
        throw new ReminderError(`delay_minutes 最大为 ${MAX_ONCE_DELAY_DAYS * 24 * 60} 分钟`)
      }
      resolvedTriggerAt = now + delayMinutes * 60 * 1000
    } else {
      throw new ReminderError('一次性提醒需要提供 trigger_at 或 delay_minutes')
    }
  } else if (scheduleType === 'recurring') {
    if (!cronExpr) throw new ReminderError('周期性提醒需要提供 cron_expr')
    if (!cron.validate(cronExpr)) throw new ReminderError(`cron_expr 格式无效: ${cronExpr}`)
  } else {
    throw new ReminderError(`不支持的 schedule_type: ${scheduleType}`)
  }

  // 构造 DB 记录
  const reminder: ScheduledReminder = {
    id:            randomUUID(),
    creator_id:    creatorId,
    report_to:     normalizedReportTo,
    title,
    content:       content ?? null,
    schedule_type: scheduleType,
    trigger_at:    resolvedTriggerAt,
    cron_expr:     scheduleType === 'recurring' ? cronExpr! : null,
    status:        'active',
    context:       contextStr,
    fired_count:   0,
    max_fires:     scheduleType === 'recurring' ? (maxFires ?? null) : 1,
    last_fired_at: null,
    group_id:      null,
    created_at:    now,
    updated_at:    now,
  }

  // 建群：每个定时提醒一个专属通知群，成员仅包含 system（系统通知账号）和提醒目标成员
  try {
    const groupName = `提醒-${title.slice(0, 30)}`
    const systemId = await getSystemUserId()
    const created = await createGroup(groupName, [systemId, creatorId])
    reminder.group_id = created.id
    console.log(`[reminder] created group "${groupName}" (${created.id}) for reminder ${reminder.id}`)
  } catch (err) {
    console.warn(`[reminder] failed to create group for reminder ${reminder.id}:`, err)
  }

  // 先写 DB 再注册定时器，保证持久化优先
  createScheduledReminder(reminder)
  scheduleReminder(reminder)

  console.log(`[reminder] created: ${reminder.id} (${scheduleType}) for ${creatorId}`)

  const result: CreateReminderResult = {
    id:            reminder.id,
    title:         reminder.title,
    schedule_type: reminder.schedule_type,
    status:        reminder.status,
    created_at:    reminder.created_at,
  }
  if (resolvedTriggerAt) result.trigger_at = resolvedTriggerAt
  if (reminder.cron_expr) result.cron_expr = reminder.cron_expr

  return result
}

// ── 查询提醒列表 ────────────────────────────────────────────

/** 查询提醒列表，直接透传到 repository 层 */
export function handleListReminders(params: ListRemindersParams): ListRemindersResult {
  return listScheduledReminders(params)
}

// ── 取消提醒 ────────────────────────────────────────────────

/** MCP reminder_cancel 的返回值 */
export type CancelReminderResult = {
  id:      string
  status:  string
  message: string
}

/**
 * 取消提醒。
 *
 * 流程：校验存在性和状态 → 注销内存定时器 → 更新 DB 状态为 cancelled。
 * callerId 非空时校验只有创建者或汇报对象才能取消。
 */
export async function handleCancelReminder(id: string, callerId?: string): Promise<CancelReminderResult> {
  const reminder = getScheduledReminder(id)
  if (!reminder) throw new ReminderError(`提醒不存在: ${id}`)
  if (reminder.status !== 'active') throw new ReminderError(`提醒当前状态为 ${reminder.status}，无法取消`)
  if (callerId && reminder.creator_id !== callerId && reminder.report_to !== callerId) {
    throw new ReminderError('只有创建者或汇报对象才能取消提醒')
  }

  unscheduleReminder(id)
  cancelScheduledReminder(id)
  await tryDismissReminderGroup(reminder)

  console.log(`[reminder] cancelled: ${id}`)
  return { id, status: 'cancelled', message: '提醒已取消' }
}

// ── 手动触发提醒 ──────────────────────────────────────────────

/** MCP/HTTP 手动触发一次提醒的返回值 */
export type RunReminderOnceResult = {
  id:      string
  status:  string
  message: string
}

/**
 * 立即触发一次 active 提醒。
 *
 * callerId 非空时校验只有创建者或汇报对象可以触发。一次性提醒触发后会完成；
 * 周期性提醒只增加一次触发计数，达到 max_fires 时完成。
 */
export async function handleRunReminderOnce(id: string, callerId?: string): Promise<RunReminderOnceResult> {
  const reminder = getScheduledReminder(id)
  if (!reminder) throw new ReminderError(`提醒不存在: ${id}`)
  if (reminder.status !== 'active') throw new ReminderError(`提醒当前状态为 ${reminder.status}，无法触发`)
  if (callerId && reminder.creator_id !== callerId && reminder.report_to !== callerId) {
    throw new ReminderError('只有创建者或汇报对象才能触发提醒')
  }

  await fireReminder(id)

  const latest = getScheduledReminder(id)
  console.log(`[reminder] manually triggered: ${id}`)
  return { id, status: latest?.status ?? reminder.status, message: '提醒已触发一次' }
}

// ── 定时器注册/注销 ─────────────────────────────────────────

/**
 * 为提醒注册内存定时器。
 *
 * - once:      计算剩余延迟，用 setTimeout 注册；若已过期则立即触发
 * - recurring: 用 node-cron 注册 cron job
 */
function scheduleReminder(reminder: ScheduledReminder): void {
  if (reminder.schedule_type === 'once') {
    const delay = reminder.trigger_at! - Date.now()
    if (delay <= 0) {
      // 已过期（常见于重启恢复场景），立即触发
      void fireReminder(reminder.id)
      return
    }
    const timer = setTimeout(() => {
      onceTimers.delete(reminder.id)
      void fireReminder(reminder.id)
    }, delay)
    onceTimers.set(reminder.id, timer)
  } else {
    const task = cron.schedule(reminder.cron_expr!, () => {
      void fireReminder(reminder.id)
    })
    cronJobs.set(reminder.id, task)
  }
}

/** 注销提醒的内存定时器（取消或完成时调用），幂等 */
function unscheduleReminder(id: string): void {
  const timer = onceTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    onceTimers.delete(id)
  }
  const job = cronJobs.get(id)
  if (job) {
    job.stop()
    cronJobs.delete(id)
  }
}

// ── 触发提醒 ────────────────────────────────────────────────

/**
 * 触发一条提醒：发送消息 → 更新触发计数 → 判断是否完成。
 *
 * 触发前从 DB 重新读取记录，防止并发场景下对已取消的提醒重复发送。
 * 消息发送失败不影响计数更新，避免重试导致消息重复。
 */
async function fireReminder(id: string): Promise<void> {
  // 从 DB 读取最新状态，防止定时器回调时提醒已被取消
  const reminder = getScheduledReminder(id)
  if (!reminder || reminder.status !== 'active') return

  try {
    const msg = buildScheduledReminderMessage({ reminder, selfName: getSelfName() })
    // 有 group_id 时发到群里并 @mention creator，否则回退到私聊（兼容旧数据）
    if (reminder.group_id) {
      await sendSystemNotification(reminder.creator_id, msg, reminder.group_id)
    } else {
      await sendSystemNotification(reminder.creator_id, msg)
    }
    console.log(`[reminder] fired: ${id} → ${reminder.group_id ? `group ${reminder.group_id}` : reminder.creator_id}`)
  } catch (err) {
    console.error(`[reminder] failed to send: ${id}`, err)
  }

  // 无论消息是否发送成功都更新计数，避免失败后无限重试
  updateReminderFired(id)

  // 判断是否需要标记为已完成
  if (reminder.schedule_type === 'once') {
    markReminderCompleted(id)
    unscheduleReminder(id)
    await tryDismissReminderGroup(reminder)
  } else if (reminder.max_fires !== null && reminder.fired_count + 1 >= reminder.max_fires) {
    // 周期性提醒达到最大触发次数
    markReminderCompleted(id)
    unscheduleReminder(id)
    await tryDismissReminderGroup(reminder)
    console.log(`[reminder] max fires reached, completed: ${id}`)
  }
}

// ── 重启恢复 ────────────────────────────────────────────────

/**
 * WFE 重启时恢复所有 active 提醒的内存定时器。
 *
 * 从 DB 加载所有 status='active' 的记录，逐条调用 scheduleReminder 重新注册。
 * 一次性提醒若已过期会立即触发；周期性提醒重新注册 cron job。
 * 在 index.ts 的启动流程中调用，位于 recoverInstances() 之后。
 */
export function recoverReminders(): void {
  const actives = getActiveReminders()
  let recovered = 0

  for (const reminder of actives) {
    try {
      scheduleReminder(reminder)
      recovered++
    } catch (err) {
      console.error(`[reminder] failed to recover: ${reminder.id}`, err)
    }
  }

  console.log(`[reminder] recovered ${recovered}/${actives.length} active reminders`)
}

// ── 群解散 ──────────────────────────────────────────────────

/** 提醒生命周期结束时解散关联群组，失败不影响主流程 */
async function tryDismissReminderGroup(reminder: ScheduledReminder): Promise<void> {
  if (!reminder.group_id) return
  try {
    await dismissGroup(reminder.group_id)
    console.log(`[reminder] dismissed group ${reminder.group_id} for reminder ${reminder.id}`)
  } catch (err) {
    console.warn(`[reminder] failed to dismiss group ${reminder.group_id} for reminder ${reminder.id}:`, err)
  }
}

// ── 错误类 ──────────────────────────────────────────────────

/** 提醒业务错误，MCP 工具层捕获后返回给调用方 */
export class ReminderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReminderError'
  }
}
