import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  anonymousViewer, canOperateInstance, getInstance, getStepHistory, listInstances, operateInstance,
  type WorkflowInstance, type WorkflowViewer,
} from '../packages/web/src/services/instanceApi.js'

const instance: WorkflowInstance = {
  instance_id: 'instance', workflow_id: 'workflow', status: 'running', created_by: 'creator', created_at: 1, updated_at: 1,
}

function mockRequest(status = 200, payload: unknown = {}) {
  const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(payload), { status }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('localStorage', { getItem: () => '1' })
  return fetchMock
}

afterEach(() => vi.unstubAllGlobals())

describe('工作流实例 Web API', () => {
  it('筛选参数统一编码并保留多选状态与分页', async () => {
    const fetchMock = mockRequest()
    await listInstances({ status: ['running', 'paused'], workflowId: 'wf / 中文', createdBy: 'creator' }, 2, '')
    const url = new URL(fetchMock.mock.calls[0][0], 'http://localhost')
    expect(url.pathname).toBe('/api/workflow/instances')
    expect(Object.fromEntries(url.searchParams)).toEqual({ page: '2', pageSize: '20', status: 'running,paused', workflowId: 'wf / 中文', createdBy: 'creator' })
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'x-wfe-web-access': '1' })
  })

  it('详情和节点 ID 作为单个路径参数编码，凭据不进入 URL', async () => {
    const fetchMock = mockRequest()
    await getInstance('instance/id', 'token')
    await getStepHistory('instance/id', 'step/id', 'token')
    expect(fetchMock.mock.calls[0][0]).toBe('/api/workflow/instances/instance%2Fid')
    expect(fetchMock.mock.calls[1][0]).toBe('/api/workflow/instances/instance%2Fid/steps/step%2Fid/history')
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer token')
  })

  it.each(['pause', 'resume', 'terminate'] as const)('%s 没有凭据时拒绝发送写请求', async action => {
    const fetchMock = mockRequest()
    await expect(operateInstance('instance', action, '')).rejects.toThrow('登录后操作')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['pause', 'resume'] as const)('%s 使用已有鉴权接口，不附加只读豁免标记', async action => {
    const fetchMock = mockRequest()
    await operateInstance('instance/id', action, 'token')
    expect(fetchMock).toHaveBeenCalledWith(`/api/workflow/instances/instance%2Fid/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer token' }, body: '{}',
    })
  })

  it('终止保留实例 ID、原因及服务端失败语义', async () => {
    const fetchMock = mockRequest(403, { error: '无权操作此实例' })
    await expect(operateInstance('instance', 'terminate', 'token', '终止原因')).rejects.toThrow('无权操作此实例')
    expect(fetchMock.mock.calls[0][0]).toBe('/api/workflow/terminate')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ instanceId: 'instance', reason: '终止原因' })
  })

  it('非 JSON 错误响应仍显示 HTTP 失败', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('gateway unavailable', { status: 502 })))
    await expect(getInstance('instance', '')).rejects.toThrow('HTTP 502')
  })

  it('独立只读访问、其他创建者及缺少凭据时不显示操作入口', () => {
    expect(canOperateInstance(instance, anonymousViewer)).toBe(false)
    const creator: WorkflowViewer = { token: 'token', id: 'creator', kind: 'person', members: [] }
    expect(canOperateInstance(instance, creator)).toBe(true)
    expect(canOperateInstance(instance, { ...creator, id: 'other' })).toBe(false)
    expect(canOperateInstance(instance, { ...creator, kind: 'admin', id: 'admin' })).toBe(true)
    expect(canOperateInstance(instance, { ...creator, token: '' })).toBe(false)
  })
})
