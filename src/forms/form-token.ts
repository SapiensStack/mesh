import { createHmac, timingSafeEqual } from 'crypto'
import { Config } from '../config.js'

const TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000

type StepFormType = 'task' | 'review'

type StepFormTokenPayload = {
  type:       StepFormType
  instanceId: string
  stepId:     string
  owner:      string
  exp:        number
}

function secret(): string {
  return Config.teamchat.token
}

function sign(data: string): string {
  return createHmac('sha256', secret()).update(data).digest('base64url')
}

export function createStepFormToken(params: {
  type:       StepFormType
  instanceId: string
  stepId:     string
  owner:      string
  ttlMs?:     number
}): string {
  const payload: StepFormTokenPayload = {
    type:       params.type,
    instanceId: params.instanceId,
    stepId:     params.stepId,
    owner:      params.owner,
    exp:        Date.now() + (params.ttlMs ?? TOKEN_TTL_MS),
  }
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${data}.${sign(data)}`
}

export function verifyStepFormToken(
  token: string | undefined,
  expected: { type: StepFormType; instanceId: string; stepId: string; owner: string },
): { ok: true } | { ok: false; reason: string } {
  if (!token || typeof token !== 'string') return { ok: false, reason: '缺少表单链接 token' }

  const [data, sig] = token.split('.')
  if (!data || !sig) return { ok: false, reason: '表单链接 token 格式错误' }

  const expectedSig = sign(data)
  const sigBuf = Buffer.from(sig)
  const expectedBuf = Buffer.from(expectedSig)
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return { ok: false, reason: '表单链接 token 无效' }
  }

  let payload: StepFormTokenPayload
  try {
    payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: '表单链接 token 无法解析' }
  }

  if (payload.exp < Date.now()) return { ok: false, reason: '表单链接已过期' }
  if (
    payload.type !== expected.type ||
    payload.instanceId !== expected.instanceId ||
    payload.stepId !== expected.stepId ||
    payload.owner !== expected.owner
  ) {
    return { ok: false, reason: '表单链接与当前节点不匹配' }
  }

  return { ok: true }
}

export function createTaskFormToken(params: { instanceId: string; stepId: string; owner: string; ttlMs?: number }): string {
  return createStepFormToken({ ...params, type: 'task' })
}

export function createReviewFormToken(params: { instanceId: string; stepId: string; owner: string; ttlMs?: number }): string {
  return createStepFormToken({ ...params, type: 'review' })
}

export function verifyTaskFormToken(
  token: string | undefined,
  expected: { instanceId: string; stepId: string; owner: string },
): { ok: true } | { ok: false; reason: string } {
  return verifyStepFormToken(token, { ...expected, type: 'task' })
}

export function verifyReviewFormToken(
  token: string | undefined,
  expected: { instanceId: string; stepId: string; owner: string },
): { ok: true } | { ok: false; reason: string } {
  return verifyStepFormToken(token, { ...expected, type: 'review' })
}

export function buildTaskFormUrl(params: { instanceId: string; stepId: string; owner: string }): string {
  const token = createTaskFormToken(params)
  return `${Config.publicUrl}/web/tasks/${encodeURIComponent(params.instanceId)}/${encodeURIComponent(params.stepId)}?token=${encodeURIComponent(token)}`
}

export function buildReviewFormUrl(params: { instanceId: string; stepId: string; owner: string }): string {
  const token = createReviewFormToken(params)
  return `${Config.publicUrl}/web/reviews/${encodeURIComponent(params.instanceId)}/${encodeURIComponent(params.stepId)}?token=${encodeURIComponent(token)}`
}
