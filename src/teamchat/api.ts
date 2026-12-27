import { Config } from '../config.js'
import pkg from '../../package.json' assert { type: 'json' }

const serverUrl = Config.teamchat.url.replace(/\/$/, '')

/**
 * 调用 Sabio Server REST API，以 WFE agent 身份认证。
 */
export async function requestTeamchatApi<T = unknown>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${serverUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-api-token': Config.teamchat.token,
      'x-runtime': pkg.name,
      'x-runtime-version': pkg.version,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })

  if (!res.ok) {
    throw new Error(await readErrorMessage(res))
  }

  return res.json() as Promise<T>
}

export function getTeamchatApi<T = unknown>(path: string): Promise<T> {
  return requestTeamchatApi<T>('GET', path)
}

export function postTeamchatApi<T = unknown>(path: string, body: unknown): Promise<T> {
  return requestTeamchatApi<T>('POST', path, body)
}

export function verifyAdminViewer(params: { viewerId: string; viewerKind: 'admin' | 'person' }) {
  return postTeamchatApi<{ ok: boolean; viewerId: string; viewerKind: 'admin' | 'person' }>(
    '/api/wfe/admin-viewer/verify',
    params,
  )
}

export function verifyAdminToken(token: string) {
  return postTeamchatApi<{ ok: boolean; viewerId: string; viewerKind: 'admin' }>(
    '/api/wfe/admin-token/verify',
    { token },
  )
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const payload = await res.clone().json() as { error?: string }
    if (payload.error) return payload.error
  } catch { /* ignore */ }

  const text = await res.text().catch(() => '')
  return text ? `HTTP ${res.status}: ${text}` : `HTTP ${res.status}`
}

// ── MCP 调用者 token 验证 ────────────────────────────────────

/** 已验证的调用者信息 */
export type VerifiedCaller = {
  userId: string
  name:   string
  kind:   string
}

const callerCache = new Map<string, { caller: VerifiedCaller; expiresAt: number }>()
const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX_SIZE = 200

/**
 * 用调用者的 api_token 调 teamchat 验证身份。
 *
 * 直接发 fetch 而非复用 requestTeamchatApi，避免附加 WFE 自身的
 * x-runtime/x-runtime-version 导致 RUNTIME_MISMATCH。
 * 验证结果带 5 分钟 TTL 缓存。
 *
 * @returns 验证成功返回 VerifiedCaller，失败返回 null
 */
export async function verifyCallerToken(token: string): Promise<VerifiedCaller | null> {
  const cached = callerCache.get(token)
  if (cached && cached.expiresAt > Date.now()) return cached.caller
  if (cached) callerCache.delete(token)

  try {
    // 不复用 requestTeamchatApi —— 那会附加 WFE 自身的 x-runtime/x-runtime-version，
    // 导致 Teamchat 用调用者的 agent 校验 WFE 的运行时版本而报 RUNTIME_MISMATCH。
    const res = await fetch(`${serverUrl}/api/auth/me`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-api-token': token,
      },
    })
    if (!res.ok) return null

    const data = await res.json() as { id?: string; name?: string; kind?: string } | null
    if (!data?.id) return null

    const caller: VerifiedCaller = {
      userId: data.id,
      name: data.name ?? '',
      kind: data.kind ?? '',
    }

    if (callerCache.size >= CACHE_MAX_SIZE) {
      const firstKey = callerCache.keys().next().value
      if (firstKey) callerCache.delete(firstKey)
    }
    callerCache.set(token, { caller, expiresAt: Date.now() + CACHE_TTL_MS })

    return caller
  } catch (err) {
    console.warn(`[api] verifyCallerToken failed: ${err}`)
    return null
  }
}
