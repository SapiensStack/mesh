/**
 * fetchRuntimeConfig.ts — 启动时从 sabio 拉取 runtime-config
 *
 * 调用 GET /agent/runtime-config，将下发的配置写入 Config：
 *   - lang：wfe 自身的语言偏好（en / zh），用于 MessageScene 文案多语言
 *
 * 失败时打印警告但不终止启动，Config.lang 保持默认值 'en'。
 */

import { Config, setLang } from '../config.js'
import { getTeamchatApi } from '../teamchat/api.js'
import pkg from '../../package.json' assert { type: 'json' }

interface RuntimeConfigResponse {
  lang?: string
  [key: string]: unknown
}

/**
 * 拉取 sabio runtime-config，将 lang 写入 Config。
 * 失败只打印警告，不影响主流程。
 */
export async function fetchRuntimeConfig(): Promise<void> {
  try {
    const data = await getTeamchatApi<RuntimeConfigResponse>(
      `/api/agent/runtime-config?runtime=wfe&runtime_version=${encodeURIComponent(pkg.version)}`
    )

    if (data.lang && typeof data.lang === 'string') {
      setLang(data.lang)
      console.log(`[fetchRuntimeConfig] lang = ${data.lang}`)
    } else {
      console.log(`[fetchRuntimeConfig] 接口未返回 lang，使用默认值 '${Config.lang}'`)
    }
  } catch (err) {
    console.warn(`[fetchRuntimeConfig] 拉取失败（不影响主流程）：${(err as Error).message}`)
  }
}
