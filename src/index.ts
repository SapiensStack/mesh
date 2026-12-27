/**
 * WFE - Workflow Engine
 * 入口文件
 *
 * 启动顺序：
 *   1. 向 sabio 上报 MCP 信息，获取 taskLibraryPath（握手失败则终止）
 *   2. 拉取 runtime-config（lang 等配置，失败不影响主流程）
 *   3. 连接 teamchat WebSocket
 *   4. 启动消息监听
 *   5. 崩溃恢复
 *   6. 超时监控
 *   7. HTTP + MCP server
 *   8. 上报 Skills（失败不影响主流程）
 */
import './config.js'
import { reportMcpAndInit, reportAssets } from './startup/reportAssets.js'
import { fetchRuntimeConfig } from './startup/fetchRuntimeConfig.js'
import { connect } from './teamchat/client.js'
import { startListening } from './teamchat/callback.js'
import { recoverInstances } from './engine/recovery.js'
import { startTimeoutMonitor } from './monitor/timeout.js'
import { startServer } from './http/server.js'
import { seedTemplates } from './startup/seedTemplates.js'
import { startAutoGroupCleanupSchedule } from './teamchat/auto-group-cleanup.js'
import { recoverReminders } from './reminder/service.js'

async function main() {
  console.log('[wfe] starting workflow engine...')

  // 1. 初始化内置模版（upsert，每次启动同步）
  seedTemplates()

  // 2. 启动握手：上报 MCP 信息，从 sabio 获取 taskLibraryPath
  //    失败说明 sabio 未配置存储路径，直接终止并提示运维
  await reportMcpAndInit()

  // 2. 拉取 runtime-config（lang 等运行时配置）
  await fetchRuntimeConfig()

  // 3. 连接 teamchat
  await connect()

  // 4. 启动消息监听（Agent 回调）
  startListening()

  // 5. 崩溃恢复（含恢复 report 定时任务）
  await recoverInstances()

  // 6. 超时监控
  startTimeoutMonitor()
  startAutoGroupCleanupSchedule()

  // 7. 恢复定时提醒
  recoverReminders()

  // 8. HTTP + MCP server
  await startServer()

  // 9. 上报 Skills（失败不影响主流程）
  reportAssets().catch(err => {
    console.warn('[wfe] reportAssets 异常（不影响主流程）:', err)
  })

  console.log('[wfe] workflow engine ready')
}

main().catch(err => {
  console.error('[wfe] fatal error:', err)
  process.exit(1)
})
