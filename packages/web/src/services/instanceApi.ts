import type { WfeDefinition } from '../data/sampleDefinition'
import { getWfeWebAccessHeaders } from './webAccess'

export type InstanceStatus = 'running' | 'paused' | 'completed' | 'failed'
export type StepStatus = 'pending' | 'paused' | 'dispatched' | 'running' | 'completed' | 'failed'

export type WorkflowViewer = {
  token: string
  kind: 'admin' | 'person' | null
  id: string | null
  members: { id: string; name: string }[]
}

export const anonymousViewer: WorkflowViewer = { token: '', kind: null, id: null, members: [] }

export type WorkflowInstance = {
  instance_id: string
  workflow_id: string
  workflow_name?: string
  status: InstanceStatus
  created_by: string
  created_at: number
  updated_at: number
}

export type StepState = {
  step_id: string
  execute_seq: number
  status: StepStatus
  output: unknown
  inject_input: Record<string, unknown> | null
  created_at: number
}

export type EdgeState = {
  from_step_id: string
  to_step_id: string
  kind: 'normal' | 'condition' | 'error'
  branch: 'yes' | 'no' | null
  status: 'unreach' | 'passed' | 'skipped'
}

export type InstanceDetail = {
  instance: WorkflowInstance
  definition: WfeDefinition | null
  stepStates: StepState[]
  edgeStates?: EdgeState[]
}

export type InstanceList = { list: WorkflowInstance[]; total: number; page: number; pageSize: number }
export type InstanceFilter = { status: InstanceStatus[]; workflowId: string; createdBy: string }

export const instanceStatusLabels: Record<InstanceStatus, string> = {
  running: '运行中', paused: '已暂停', completed: '已完成', failed: '失败',
}
export const stepStatusLabels: Record<StepStatus, string> = {
  pending: '待执行', paused: '已暂停', dispatched: '已派发', running: '执行中', completed: '已完成', failed: '失败',
}
export const statusClasses: Record<string, string> = {
  pending: 'badge-ghost', dispatched: 'badge-info', running: 'badge-warning',
  paused: 'badge-info', completed: 'badge-success', failed: 'badge-error',
}

export function canOperateInstance(instance: WorkflowInstance, viewer: WorkflowViewer): boolean {
  return Boolean(viewer.token && (viewer.kind === 'admin' || (viewer.kind === 'person' && viewer.id === instance.created_by)))
}

export function formatInstanceTime(timestamp: number): string {
  return timestamp > 0 && Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString('zh-CN') : '—'
}

async function request<T>(path: string, token: string, body?: object): Promise<T> {
  const headers: Record<string, string> = body ? { 'content-type': 'application/json' } : getWfeWebAccessHeaders()
  if (token) headers.Authorization = `Bearer ${token}`
  const response = await fetch(`/api/workflow${path}`, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.error ?? `HTTP ${response.status}`)
  }
  return response.json() as Promise<T>
}

export function listInstances(filter: InstanceFilter, page: number, token: string): Promise<InstanceList> {
  const params = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (filter.status.length) params.set('status', filter.status.join(','))
  if (filter.workflowId) params.set('workflowId', filter.workflowId)
  if (filter.createdBy) params.set('createdBy', filter.createdBy)
  return request(`/instances?${params}`, token)
}

export function getInstance(instanceId: string, token: string): Promise<InstanceDetail> {
  return request(`/instances/${encodeURIComponent(instanceId)}`, token)
}

export function getStepHistory(instanceId: string, stepId: string, token: string): Promise<{ history: StepState[] }> {
  return request(`/instances/${encodeURIComponent(instanceId)}/steps/${encodeURIComponent(stepId)}/history`, token)
}

export function operateInstance(instanceId: string, action: 'pause' | 'resume' | 'terminate', token: string, reason?: string): Promise<unknown> {
  if (!token) return Promise.reject(new Error('请从 Sabio 管理后台登录后操作'))
  return action === 'terminate'
    ? request('/terminate', token, { instanceId, reason })
    : request(`/instances/${encodeURIComponent(instanceId)}/${action}`, token, {})
}
