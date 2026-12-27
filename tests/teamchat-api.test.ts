import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/config.js', () => ({
  Config: {
    teamchat: {
      url: 'https://teamchat.test',
      token: 'wfe-token',
    },
  },
}))

import { verifyCallerToken } from '../src/teamchat/api.js'

/** 构造 JSON fetch 响应。 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('verifyCallerToken', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('仅查询一次调用者身份', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ id: 'agent-1', name: 'Agent 1', kind: 'agent' }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(verifyCallerToken('agent-token')).resolves.toEqual({
      userId: 'agent-1',
      name: 'Agent 1',
      kind: 'agent',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://teamchat.test/api/auth/me',
      expect.objectContaining({ headers: expect.objectContaining({ 'x-api-token': 'agent-token' }) }),
    )
  })
})
