/**
 * 定时提醒消息构建
 *
 * 构建提醒触发时通过 teamchat 发送给创建者的 Markdown 消息。
 * 使用独立的 sabio://reminder/v1 namespace（区别于 wfe 工作流消息），
 * 携带提醒专属的 meta 字段。
 */

import { appendSabioMeta } from '@sanguinius/sabio-client-sdk'
import type { ScheduledReminder } from '../db/schema.js'

// ── Reminder Meta ───────────────────────────────────────────

/** reminder 消息事件类型 */
export type ReminderMetaEvent = 'fired' | 'cancelled'

/**
 * reminder namespace 的 meta 字段定义。
 *
 * 与 wfe namespace 独立，字段针对定时提醒场景设计：
 * - reminderId:    提醒 ID
 * - scheduleType:  once / recurring
 * - event:         fired（触发）
 * - selfName:      引擎自身显示名
 */
export type ReminderMetaFields = {
  event:        ReminderMetaEvent
  reminderId:   string
  scheduleType: string
  selfName:     string
  reportTo:     string
}

/** 为消息正文附加 sabio://reminder/v1 meta */
function appendReminderMeta(content: string, fields: ReminderMetaFields): string {
  return appendSabioMeta(content, { namespace: 'reminder', version: 1, fields })
}

// ── Message Builder ─────────────────────────────────────────

/** buildScheduledReminderMessage 的入参 */
export type ScheduledReminderMessageParams = {
  reminder: ScheduledReminder
  /** 引擎自身显示名（写入 meta） */
  selfName: string
}

/**
 * 根据提醒记录构建 Markdown 格式的提醒消息。
 *
 * 消息结构：
 *   [reminder] ⏰ 你有一条定时提醒
 *   **标题**
 *   正文内容（可选）
 *   ---
 *   提醒 ID / context 字段 / 触发次数（周期性提醒）
 *
 * 末尾附加 sabio://reminder/v1 meta，包含 reminderId、scheduleType 等字段。
 */
export function buildScheduledReminderMessage(p: ScheduledReminderMessageParams): string {
  const { reminder } = p
  const lines: string[] = []

  lines.push('[reminder] ⏰ 你有一条定时提醒')
  lines.push('')
  lines.push(`**${reminder.title}**`)

  if (reminder.content) {
    lines.push('')
    lines.push(reminder.content)
  }

  lines.push('')
  lines.push('---')
  lines.push(`提醒 ID: \`${reminder.id}\``)

  // 将 context JSON 中的键值对逐行展示，便于 agent 获取关联信息
  if (reminder.context) {
    try {
      const ctx = JSON.parse(reminder.context)
      if (ctx && typeof ctx === 'object') {
        for (const [key, value] of Object.entries(ctx)) {
          lines.push(`${key}: ${value}`)
        }
      }
    } catch {
      // context 解析失败时忽略，不影响消息发送
    }
  }

  // 周期性提醒显示当前触发次数（+1 因为 fired_count 在消息发送后才递增）
  if (reminder.schedule_type === 'recurring') {
    lines.push(`触发次数: ${reminder.fired_count + 1}${reminder.max_fires ? ` / ${reminder.max_fires}` : ''}`)
  }

  lines.push(`汇报对象: ${reminder.report_to}`)

  const msg = lines.join('\n')

  return appendReminderMeta(msg, {
    event:        'fired',
    reminderId:   reminder.id,
    scheduleType: reminder.schedule_type,
    selfName:     p.selfName,
    reportTo:     reminder.report_to,
  })
}
