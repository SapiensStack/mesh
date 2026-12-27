import { TeamchatClient } from '@sanguinius/sabio-client-sdk'
import type { CreatedGroup, CreateGroupOptions, SuperiorInfo, UserInfo } from '@sanguinius/sabio-client-sdk'
import { Config } from '../config.js'
import { getTeamchatApi, postTeamchatApi } from './api.js'
import pkg from '../../package.json' assert { type: 'json' }

let _client: TeamchatClient | null = null
let _selfId: string | null = null
let _selfName: string | null = null
const userKindCache = new Map<string, { kind: UserInfo['kind']; expiresAt: number }>()
const USER_KIND_TTL_MS = 5 * 60 * 1000

export function getClient(): TeamchatClient {
  if (!_client) {
    _client = new TeamchatClient({
      serverUrl: Config.teamchat.url,
      runtime: pkg.name,
      runtimeVersion: pkg.version,
      reconnect: { baseDelay: 1000, maxDelay: 30000 },
      logPrefix: '[wfe-sdk]',
    })
  }
  return _client
}

/** 返回引擎自身的用户 ID */
export function getSelfId(): string {
  if (!_selfId) throw new Error('[sabio] not connected yet')
  return _selfId
}

/** 返回引擎自身的显示名称 */
export function getSelfName(): string {
  if (!_selfName) throw new Error('[sabio] not connected yet')
  return _selfName
}

export async function connect(): Promise<void> {
  if (!Config.teamchat.token) {
    throw new Error('[sabio] WFE_TOKEN is not set in .env')
  }
  const client = getClient()
  await client.loginAsAgent(Config.teamchat.token, { autoConnect: true })
  // 获取自身信息，用于群消息中 mention 自己
  const self = await client.getSelf()
  _selfId   = self.id
  _selfName = self.name
  console.log(`[sabio] wfe connected as agent: ${_selfName} (${_selfId})`)
}

export async function sendDirect(toId: string, content: string): Promise<void> {
  const client = getClient()
  console.log(`[sabio] → direct to=${toId} | ${content.slice(0, 80).replace(/\n/g, '\\n')}...`)
  await client.sendMessage({ kind: 'direct', to: toId, content })
}

export async function sendGroup(groupId: string, content: string): Promise<void> {
  const client = getClient()
  console.log(`[sabio] → group to=${groupId} | ${content.slice(0, 80).replace(/\n/g, '\\n')}...`)
  await client.sendMessage({ kind: 'group', to: groupId, content })
}

/**
 * 通过 Sabio system 账号发送不可回复系统通知。
 *
 * 用于独立定时提醒这类单向通知，避免在普通私聊会话中打扰用户。
 * 当 inGroupId 有值时，通知发送到群组并 @mention toUserId。
 */
export async function sendSystemNotification(toUserId: string, content: string, inGroupId?: string): Promise<void> {
  const target = inGroupId ? `group=${inGroupId} mention=${toUserId}` : toUserId
  console.log(`[sabio] → system notification to=${target} | ${content.slice(0, 80).replace(/\n/g, '\\n')}...`)
  await postTeamchatApi('/api/system-notifications', { toUserId, content, ...(inGroupId ? { inGroupId } : {}) })
}

/**
 * 创建群组，返回群组信息（含 id）
 */
export async function createGroup(
  name: string,
  memberIds: string[],
  workflowContext?: CreateGroupOptions['workflowContext'],
): Promise<CreatedGroup> {
  const client = getClient()
  return client.groups.createGroup({ name, memberIds, workflowContext })
}

/**
 * 解散群组（软删除）
 */
export async function dismissGroup(groupId: string): Promise<void> {
  const client = getClient()
  await client.groups.dismissGroup(groupId)
}

/**
 * 查询某用户的上级列表
 */
export async function getUserSuperiors(userId: string): Promise<SuperiorInfo[]> {
  const client = getClient()
  return client.getUserSuperiors(userId)
}

/**
 * 查询 sabio 用户类型，用于判断 review owner 是否为真人 person。
 *
 * 调用场景：
 * - review 节点派发/恢复/提醒前决定发送表单链接还是 JSON 回复格式；
 * - review 表单 API 校验该入口只服务 person owner。
 *
 * 注意：
 * - 查不到或查询失败返回 unknown，调用方应按非 person 处理，保证 agent 原有流程不受影响；
 * - 内部缓存短时间内的 users 列表，避免每次派发都请求 teamchat。
 */
export async function getUserKind(userId: string): Promise<UserInfo['kind'] | 'unknown'> {
  const cached = userKindCache.get(userId)
  if (cached && cached.expiresAt > Date.now()) return cached.kind

  try {
    const users = await getClient().getUsers()
    for (const user of users) {
      userKindCache.set(user.id, { kind: user.kind, expiresAt: Date.now() + USER_KIND_TTL_MS })
    }
    return userKindCache.get(userId)?.kind ?? 'unknown'
  } catch (err) {
    console.warn(`[sabio] failed to resolve user kind for ${userId}: ${err}`)
    return 'unknown'
  }
}

// 系统通知账号 ID 缓存
let _systemUserId: string | null = null

/**
 * 获取 sabio 系统通知账号（kind='system'）的用户 ID。
 * 首次调用时通过 API 查询并缓存，后续直接返回。
 */
export async function getSystemUserId(): Promise<string> {
  if (_systemUserId) return _systemUserId
  const users = await getTeamchatApi<UserInfo[]>('/api/users?include_system=1')
  const systemUser = users.find(u => u.kind === 'system')
  if (!systemUser) throw new Error('[sabio] system user not found')
  _systemUserId = systemUser.id
  return _systemUserId
}

/**
 *
 * WFE 在调度前调用该接口，确保 workflow owner 使用的临时 userId 与 lease 记录一致。
 */
export async function bindAgentLeasesToWorkflow(params: {
  leaseIds: string[]
  workflowInstanceId: string
  workflowCreatedBy: string
  ownerUserIds: string[]
}): Promise<void> {
  await postTeamchatApi('/api/agent-leases/bind-workflow', params)
}

/**
 * 请求 Sabio Server 回收某个 workflow instance 绑定的全部临时 agent。
 *
 * 调用方负责捕获错误；回收失败不应回滚 WFE 已写入的终态。
 */
export async function releaseAgentLeasesByWorkflow(params: {
  workflowInstanceId: string
  reason: string
}): Promise<void> {
  await postTeamchatApi('/api/agent-leases/release-by-workflow', params)
}
