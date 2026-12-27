---
name: wfe-reminder
description: Create and manage scheduled reminders via WFE. Use when asked to set a reminder, schedule a follow-up, create a timed notification, or manage existing reminders. Triggers on phrases like "remind me", "set a reminder", "schedule a check", "follow up in X hours", "create a recurring reminder", "cancel my reminder", or when the user wants to be notified about something at a future time.
---

# 定时提醒技能

使用本技能通过 WFE 创建、查询和管理定时提醒。提醒到时后 WFE 会通过 IM 消息通知你。

---

## 功能概述

| 能力 | 说明 |
|------|------|
| 一次性提醒 | 指定具体时间或延迟分钟数，到时触发一次 |
| 周期性提醒 | 使用 cron 表达式，按规则重复触发 |
| 上下文回传 | 创建时附带 context JSON，触发时原样回传，便于关联业务信息 |
| 持久化 | 提醒存储在 WFE 数据库中，服务重启后自动恢复 |

---

## MCP 工具

### `reminder_create` — 创建提醒

#### 一次性提醒（指定时间）

```json
{
  "title": "检查客户是否已回复",
  "content": "工单 #1234 的客户回复确认，如未收到需主动跟进",
  "schedule_type": "once",
  "trigger_at": "2026-08-23T09:00:00+08:00",
  "context": {
    "工单号": "#1234",
    "客户": "Acme Corp"
  }
}
```

#### 一次性提醒（延迟触发）

```json
{
  "title": "跟进 PR review 进展",
  "content": "PR #567 已提交 2 小时，检查是否有 reviewer 反馈",
  "schedule_type": "once",
  "delay_minutes": 120,
  "context": {
    "PR": "#567"
  }
}
```

#### 周期性提醒

```json
{
  "title": "检查 CI 流水线状态",
  "content": "检查 main 分支 CI 是否正常，如有失败需立即处理",
  "schedule_type": "recurring",
  "cron_expr": "0 9 * * 1-5",
  "max_fires": 10,
  "context": {
    "分支": "main",
    "仓库": "sabio"
  }
}
```

#### 参数说明

| 参数 | 必填 | 说明 |
|------|------|------|
| `title` | 是 | 提醒标题 |
| `content` | 否 | 提醒正文，触发时随消息发送 |
| `schedule_type` | 是 | `once`（一次性）或 `recurring`（周期性） |
| `trigger_at` | once 时二选一 | ISO 8601 格式的触发时间 |
| `delay_minutes` | once 时二选一 | 相对当前时间的延迟分钟数，最小 1 分钟 |
| `cron_expr` | recurring 时必填 | 标准 5 段 cron 表达式 |
| `max_fires` | 否 | 周期性提醒的最大触发次数，不填则不限 |
| `context` | 否 | 自由 JSON，触发时原样回传，用于携带关联的业务信息 |
| `report_to` | **是** | 提醒触发后应向谁汇报任务结果（用户 ID），必须填入发起请求的用户 ID |

> 创建者身份从 MCP 鉴权自动获取，无需手动传入。当用户通过 IM 让 agent 创建定时任务时，agent 应将用户 ID 填入 `report_to`，以便触发后知道该向谁汇报结果。

#### 约束

- 每个用户最多 50 个活跃提醒
- 一次性提醒最远 30 天
- `context` 字段最大 4KB

#### 返回示例

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "title": "检查客户是否已回复",
  "schedule_type": "once",
  "trigger_at": 1692752400000,
  "status": "active",
  "created_at": 1692745200000
}
```

---

### `reminder_list` — 查询提醒列表

```json
{
  "status": "active",
  "page": 1,
  "page_size": 20
}
```

所有参数可选，`status` 默认 `active`。自动过滤为当前用户的提醒。返回分页列表 `{ list, total, page, pageSize }`。

---

### `reminder_cancel` — 取消提醒

```json
{
  "id": "提醒ID"
}
```

- 只有创建者或汇报对象才能取消 `active` 状态的提醒
- 权限校验从鉴权身份自动获取

返回：`{ id, status: "cancelled", message: "提醒已取消" }`

---

## 常用 cron 表达式

| 表达式 | 含义 |
|--------|------|
| `0 9 * * *` | 每天早上 9 点 |
| `0 9 * * 1-5` | 工作日每天早上 9 点 |
| `0 9,18 * * *` | 每天 9 点和 18 点 |
| `0 */2 * * *` | 每 2 小时 |
| `30 * * * *` | 每小时的第 30 分钟 |
| `0 9 * * 1` | 每周一早上 9 点 |

---

## 使用场景示例

### 等待外部响应后跟进

```
用户：帮我 2 小时后提醒检查客户是否回复了工单 #1234

操作：
1. 调用 reminder_create，delay_minutes=120，report_to=用户ID，context 带上工单号
2. 2 小时后收到提醒（含 report_to），检查工单状态并向该用户汇报结果
```

### 每日巡检

```
用户：每个工作日早上 9 点提醒我检查 CI 状态

操作：
1. 调用 reminder_create，schedule_type=recurring，cron_expr="0 9 * * 1-5"，report_to=用户ID
2. 每个工作日 9 点收到提醒，执行巡检并向该用户汇报
```

### 限时跟进

```
用户：每 30 分钟提醒我跟进线上问题，最多提醒 6 次

操作：
1. 调用 reminder_create，schedule_type=recurring，cron_expr="*/30 * * * *"，max_fires=6，report_to=用户ID
2. 问题解决后调用 reminder_cancel 取消剩余提醒
```
