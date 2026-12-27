import 'dotenv/config'
import path from 'path'
import { networkInterfaces } from 'os'

const env = process.env.NODE_ENV === 'production' ? 'prod' : 'dev'

// 根据环境加载对应 .env 文件
import { config } from 'dotenv'
config({ path: path.resolve(process.cwd(), `.env.${env}`), override: true })

function required(key: string): string {
  const val = process.env[key]
  if (!val) throw new Error(`Missing required env var: ${key}`)
  return val
}

function optional(key: string): string | undefined {
  return process.env[key] || undefined
}

type AutoGroupDismissMode = 'immediate' | 'hourly' | 'daily' | 'disabled'
export type CallbackRecognitionMode = 'strict' | 'loose'

function autoGroupDismissMode(): AutoGroupDismissMode {
  const raw = optional('WFE_AUTO_GROUP_DISMISS_MODE') ?? 'immediate'
  if (raw === 'immediate' || raw === 'hourly' || raw === 'daily' || raw === 'disabled') return raw
  throw new Error(`Invalid WFE_AUTO_GROUP_DISMISS_MODE: ${raw}. Allowed values: immediate, hourly, daily, disabled`)
}

function autoGroupDismissCron(mode: AutoGroupDismissMode): string | undefined {
  if (mode === 'hourly') return '0 * * * *'
  if (mode === 'daily') return '0 3 * * *'
  return undefined
}

/** 解析工作流回调消息的识别策略，未知值直接阻止服务启动。 */
function callbackRecognitionMode(): CallbackRecognitionMode {
  const raw = optional('WFE_CALLBACK_RECOGNITION_MODE') ?? 'strict'
  if (raw === 'strict' || raw === 'loose') return raw
  throw new Error(`Invalid WFE_CALLBACK_RECOGNITION_MODE: ${raw}. Allowed values: strict, loose`)
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/$/, '')
}

/** 获取本机第一个非回环 IPv4 地址，找不到则回退 127.0.0.1 */
function getLocalIp(): string {
  try {
    const ifaces = networkInterfaces()
    for (const iface of Object.values(ifaces)) {
      for (const info of iface ?? []) {
        if (info.family === 'IPv4' && !info.internal) return info.address
      }
    }
  } catch {
    // Some sandboxed runtimes deny interface enumeration.
  }
  return '127.0.0.1'
}

const port = parseInt(required('WFE_PORT'), 10)
const fallbackBaseUrl = `http://${getLocalIp()}:${port}`
const autoGroupMode = autoGroupDismissMode()
/**
 * 对外完整 base URL：
 * - 配置了 WFE_HOST 时直接使用其值（部署时通常已带完整 scheme/port，如 https://xxx:4567）
 * - 未配置时用本机 IP + 端口兜底拼接
 */
const publicUrl = normalizeBaseUrl(optional('WFE_HOST') ?? fallbackBaseUrl)

/**
 * 内网完整 base URL：
 * - 配置了 WFE_INTERNAL_HOST 时直接使用其值，供 sabio 服务端访问 wfe HTTP/MCP
 * - 未配置时用本机 IP + 端口兜底拼接
 */
const internalUrl = normalizeBaseUrl(optional('WFE_INTERNAL_HOST') ?? fallbackBaseUrl)

/**
 * taskLibraryPath 在启动握手阶段由 sabio 下发后写入，初始为空字符串。
 * lang 在启动时由 runtime-config 接口下发，默认 'en'。
 * 代码中直接读取 Config.taskLibraryPath / Config.lang，确保使用前已完成初始化。
 */
const _mutable = {
  taskLibraryPath: '',
  lang: 'en',
  sabioPreviewBaseUrl: '',
}

export const Config = {
  env,
  teamchat: {
    url:   required('WFE_TEAMCHAT_URL'),
    token: required('WFE_TOKEN'),
  },
  db: {
    /** SQLite 文件路径，启动时直接可用，不依赖 sabio 下发 */
    path: required('WFE_DB_PATH'),
  },
  timeoutCron: required('WFE_TIMEOUT_CRON'),
  autoGroupDismiss: {
    mode: autoGroupMode,
    cron: autoGroupDismissCron(autoGroupMode),
  },
  callbackRecognition: {
    mode: callbackRecognitionMode(),
  },
  port,
  /** 对外完整 base URL，各服务统一使用 */
  publicUrl,
  /** 内网完整 base URL，供 sabio 服务端回调、代理和 MCP 调用 */
  internalUrl,
  /** 共享任务存储根目录，由 sabio 在启动握手时下发，握手完成后才可用 */
  get taskLibraryPath(): string { return _mutable.taskLibraryPath },
  /** wfe 自身的语言偏好，由 runtime-config 接口下发，默认 'en' */
  get lang(): string { return _mutable.lang },
  /** sabio 文件预览页 base URL，由启动握手下发；为空时不生成预览链接 */
  get sabioPreviewBaseUrl(): string {
    return _mutable.sabioPreviewBaseUrl
  },
} as const

/** 由启动握手阶段调用，将 sabio 下发的路径写入 Config */
export function setTaskLibraryPath(p: string): void {
  _mutable.taskLibraryPath = p
}

/** 由 fetchRuntimeConfig 调用，将 sabio 下发的语言偏好写入 Config */
export function setLang(l: string): void {
  _mutable.lang = l
}

/** 由启动握手阶段调用，将 sabio 下发的文件预览页 base URL 写入 Config */
export function setSabioPreviewBaseUrl(url: string): void {
  _mutable.sabioPreviewBaseUrl = url.trim().replace(/\/+$/, '')
}
