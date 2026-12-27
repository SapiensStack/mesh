import type { ReportConfig, WfeStep } from '../data/sampleDefinition'
import { getWfeWebAccessHeaders } from './webAccess'

export type WorkflowTemplateJson = {
  name?: string
  description?: string
  createdBy?: string
  requirementFrom?: string
  groupId?: string | true
  reportConfig?: ReportConfig
  steps?: WfeStep[]
}

export type WorkflowTemplateListItem = {
  template_id: string
  name: string
  description: string
  template: string
  created_by: string
  created_at: number
  updated_at: number
}

export type WorkflowTemplateListResult = {
  list: WorkflowTemplateListItem[]
  total: number
  page: number
  pageSize: number
}

export type WorkflowTemplateDetail = {
  templateId: string
  name: string
  description: string
  template: WorkflowTemplateJson
  createdBy: string
  createdAt: number
  updatedAt: number
}

async function readJson<T>(res: Response): Promise<T> {
  const body = await res.json()
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body as T
}

function workflowApiPath(path: string): string {
  return `/api/workflow${path}`
}

export async function listWorkflowTemplates(params: { page?: number; pageSize?: number; createdBy?: string } = {}) {
  const search = new URLSearchParams()
  search.set('page', String(params.page ?? 1))
  search.set('pageSize', String(params.pageSize ?? 20))
  if (params.createdBy) search.set('createdBy', params.createdBy)

  const res = await fetch(workflowApiPath(`/templates?${search.toString()}`), { headers: getWfeWebAccessHeaders() })
  return readJson<WorkflowTemplateListResult>(res)
}

export async function getWorkflowTemplate(templateId: string) {
  const res = await fetch(workflowApiPath(`/templates/${encodeURIComponent(templateId)}`), { headers: getWfeWebAccessHeaders() })
  return readJson<WorkflowTemplateDetail>(res)
}

export type DeleteWorkflowTemplateResult = {
  templateId: string
  message: string
}

/** 使用 Sabio 管理员令牌删除工作流模板。 */
export async function deleteWorkflowTemplate(templateId: string, adminToken: string) {
  const res = await fetch(workflowApiPath(`/templates/${encodeURIComponent(templateId)}`), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  return readJson<DeleteWorkflowTemplateResult>(res)
}

export function parseTemplateJson(raw: string): WorkflowTemplateJson | null {
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as WorkflowTemplateJson : null
  } catch {
    return null
  }
}

// ── 定时提醒 ──────────────────────────────────────────────────

export type ScheduledReminderStatus = 'active' | 'fired' | 'cancelled'
export type ScheduledReminderType = 'once' | 'recurring'

export type ScheduledReminderItem = {
  id:            string
  creator_id:    string
  report_to:     string | null
  title:         string
  content:       string | null
  schedule_type: ScheduledReminderType
  trigger_at:    number | null
  cron_expr:     string | null
  status:        ScheduledReminderStatus
  context:       string | null
  fired_count:   number
  max_fires:     number | null
  last_fired_at: number | null
  group_id:      string | null
  created_at:    number
  updated_at:    number
}

export type ScheduledReminderListResult = {
  list:     ScheduledReminderItem[]
  total:    number
  page:     number
  pageSize: number
}

export async function listReminders(params: {
  status?:    ScheduledReminderStatus
  creatorId?: string
  keyword?:   string
  page?:      number
  pageSize?:  number
} = {}) {
  const search = new URLSearchParams()
  search.set('page', String(params.page ?? 1))
  search.set('pageSize', String(params.pageSize ?? 20))
  if (params.status)    search.set('status', params.status)
  if (params.creatorId) search.set('creatorId', params.creatorId)
  if (params.keyword)   search.set('keyword', params.keyword)

  const res = await fetch(workflowApiPath(`/reminders?${search.toString()}`))
  return readJson<ScheduledReminderListResult>(res)
}

export async function getReminder(id: string) {
  const res = await fetch(workflowApiPath(`/reminders/${encodeURIComponent(id)}`))
  return readJson<ScheduledReminderItem>(res)
}

export async function cancelReminder(id: string, viewer: { kind: string | null; id: string | null }) {
  const res = await fetch(workflowApiPath(`/reminders/${encodeURIComponent(id)}/cancel`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ viewerKind: viewer.kind, viewerId: viewer.id }),
  })
  return readJson<{ id: string; status: ScheduledReminderStatus; message: string }>(res)
}

export async function runReminderOnce(id: string, viewer: { kind: string | null; id: string | null }) {
  const res = await fetch(workflowApiPath(`/reminders/${encodeURIComponent(id)}/run-once`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ viewerKind: viewer.kind, viewerId: viewer.id }),
  })
  return readJson<{ id: string; status: ScheduledReminderStatus; message: string }>(res)
}
