/**
 * MCP 请求级上下文
 *
 * 使用 AsyncLocalStorage 在每次 MCP 请求中注入调用者身份，
 * 工具 handler 通过 getCallerAgentId() 获取已鉴权的调用者 ID，
 * 无需通过参数显式传递。
 *
 * 模式参照 teamchat/packages/server/src/mcp/context.ts。
 */

import { AsyncLocalStorage } from 'async_hooks'

/** 每次 MCP 请求注入的上下文 */
export interface McpRequestContext {
  /** 已鉴权的调用者用户 ID，鉴权失败时请求不会进入此层 */
  callerAgentId: string
}

/** 请求级存储实例，由 http/server.ts 在 /mcp handler 中调用 .run() 注入 */
export const mcpRequestStorage = new AsyncLocalStorage<McpRequestContext>()

/** 获取当前请求的调用者用户 ID，未鉴权时返回空字符串 */
export function getCallerAgentId(): string {
  return mcpRequestStorage.getStore()?.callerAgentId ?? ''
}
