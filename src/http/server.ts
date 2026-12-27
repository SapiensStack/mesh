/**
 * HTTP + MCP server
 *
 * 共用同一个 Fastify 实例：
 *   - /api/workflow/*  → HTTP 路由
 *   - /mcp            → MCP Streamable HTTP
 */

import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { randomUUID } from 'crypto'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { existsSync } from 'fs'
import { readFile } from 'fs/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { workflowRoutes } from './routes/workflow.js'
import { registerMcpTools } from '../mcp/tools.js'
import { mcpRequestStorage } from '../mcp/context.js'
import { verifyCallerToken } from '../teamchat/api.js'
import { Config } from '../config.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 构建产物路径：<repo>/packages/web/dist
const WEB_DIST = join(__dirname, '../../packages/web/dist')

export async function startServer(): Promise<void> {
  const app = Fastify({ logger: false })

  // ── HTTP 路由 ─────────────────────────────────────────────
  app.register(workflowRoutes, { prefix: '/api/workflow' })

  // ── 静态托管 Web 前端（/web/）────────────────────────────
  if (existsSync(WEB_DIST)) {
    app.register(fastifyStatic, {
      root: WEB_DIST,
      prefix: '/web/',
      decorateReply: false,
      // SPA fallback：找不到静态文件时返回 index.html
      index: 'index.html',
    })
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/web/')) {
        const html = await readFile(join(WEB_DIST, 'index.html'), 'utf8')
        return reply.type('text/html').send(html)
      }
      return reply.code(404).send({ error: 'Not Found' })
    })
    console.log(`[server]   Web:  http://0.0.0.0:${Config.port}/web/`)
  } else {
    console.log(`[server]   Web:  dist not found, run "pnpm web:build" first`)
  }

  // ── MCP server (stateful, 支持 session) ──────────────────────────
  // 每个 session 一个独立的 McpServer + Transport。
  // Fastify 默认会 parse body，但 handleRequest 需要从 req.raw 读流。
  // 通过 addContentTypeParser 把 body parse 为对象存入 req.body，
  // 再通过 parsedBody 参数传入 transport，transport 会优先用它而不读 stream。
  const sessions = new Map<string, StreamableHTTPServerTransport>()

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, JSON.parse(body as string))
    } catch (e) {
      done(e as Error, undefined)
    }
  })

  app.all('/mcp', async (req, reply) => {
    // ── 鉴权：验证调用者 api_token ──────────────────────────
    const apiToken = req.headers['x-api-token'] as string | undefined
    if (!apiToken) {
      reply.code(401).send({ error: 'Unauthorized: x-api-token required' })
      return
    }
    const caller = await verifyCallerToken(apiToken)
    if (!caller) {
      reply.code(401).send({ error: 'Unauthorized: invalid api token' })
      return
    }
    if (caller.kind !== 'agent') {
      reply.code(403).send({ error: 'Forbidden: agent identity required' })
      return
    }
    const requestContext = { callerAgentId: caller.userId }

    // ── MCP session 路由（所有路径都通过 mcpRequestStorage 注入调用者身份）──
    const sessionId = (req.headers['mcp-session-id'] as string | undefined)

    if (sessionId && sessions.has(sessionId)) {
      const transport = sessions.get(sessionId)!
      await mcpRequestStorage.run(requestContext, () =>
        transport.handleRequest(req.raw, reply.raw, req.body)
      )
      return
    }

    // 新 session：为每个客户端创建独立的 McpServer + Transport
    const mcpServer = new McpServer({ name: 'wfe', version: '1.0.0' })
    registerMcpTools(mcpServer)

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    })

    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId)
    }

    await mcpServer.connect(transport)

    await mcpRequestStorage.run(requestContext, () =>
      transport.handleRequest(req.raw, reply.raw, req.body)
    )

    // handleRequest 完成后 sessionId 才有值（initialize 请求时由 SDK 赋值）
    if (transport.sessionId) sessions.set(transport.sessionId, transport)
  })

  // ── 启动监听 ──────────────────────────────────────────────
  await app.listen({ port: Config.port, host: '0.0.0.0' })
  console.log(`[server] HTTP + MCP listening on port ${Config.port}`)
  console.log(`[server]   HTTP: http://0.0.0.0:${Config.port}/api/workflow`)
  console.log(`[server]   MCP:  http://0.0.0.0:${Config.port}/mcp`)
}
