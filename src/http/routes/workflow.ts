/**
 * HTTP 路由：工作流操作
 *
 * POST /api/workflow/start
 * GET  /api/workflow/progress?instanceId=xxx
 * GET  /api/workflow/progress?workflowId=xxx
 * POST /api/workflow/report
 * POST /api/workflow/terminate
 *
 * 只读查询（供管理后台使用）：
 * GET  /api/workflow/instances
 * GET  /api/workflow/instances/:instanceId
 * GET  /api/workflow/instances/:instanceId/steps/:stepId/history
 */

import type { FastifyInstance } from 'fastify'
import {
  handleSave, handleStart, handleProgress, handleReport, handleTerminate, handlePause, handleResume,
  handleRevert, handleDelete, handleUpgrade,
  handleListInstances, handleGetInstance, handleGetStepHistory,
  handleGetStepTeamchatContext,
  handleGetReview, handleSubmitReview, handleGetTask, handleSubmitTask,
  handleSaveTemplate, handleDeleteTemplate, handleGetTemplate, handleListTemplates,
  handleCreateFromTemplateSave,
  handleCreateFromTemplateStart, handleGetDefinition,
  HandlerError,
} from '../handlers/workflow.js'
import type { WorkflowDefinitionInput, WorkflowTemplateJSON } from '../../db/schema.js'
import type { StepFeedback } from '../../report/writer.js'
import type { ListInstancesParams, ListTemplatesParams, ListRemindersParams } from '../../db/repository.js'
import { getScheduledReminder, listScheduledReminders } from '../../db/repository.js'
import type { ScheduledReminderStatus } from '../../db/schema.js'
import { handleCancelReminder, handleRunReminderOnce, ReminderError } from '../../reminder/service.js'
import { verifyAdminToken, verifyAdminViewer, verifyCallerToken } from '../../teamchat/api.js'
import { readWorkflowLogs } from '../logs.js'

const WFE_WEB_ACCESS_HEADER = 'x-wfe-web-access'
const WFE_WEB_ACCESS_VALUE = '1'

export async function workflowRoutes(app: FastifyInstance) {

  /** 用请求 token 获取可信 Agent 身份。 */
  async function authenticateAgent(req: { headers: Record<string, unknown> }, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
    const raw = req.headers['x-api-token']
    const token = Array.isArray(raw) ? raw[0] : raw
    if (typeof token !== 'string' || !token.trim()) {
      reply.code(401).send({ error: 'Unauthorized: x-api-token required' })
      return null
    }
    const caller = await verifyCallerToken(token.trim())
    if (!caller) {
      reply.code(401).send({ error: 'Unauthorized: invalid api token' })
      return null
    }
    if (caller.kind !== 'agent') {
      reply.code(403).send({ error: 'Forbidden: agent identity required' })
      return null
    }
    return caller
  }

  /** 工作流查询支持管理后台只读访问，普通 Agent 按创建者隔离。 */
  async function authenticateViewer(req: { method: string; headers: Record<string, unknown> }, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
    const webAccess = req.headers[WFE_WEB_ACCESS_HEADER]
    const hasWebAccess = webAccess === WFE_WEB_ACCESS_VALUE
      || (Array.isArray(webAccess) && webAccess[0] === WFE_WEB_ACCESS_VALUE)
    if ((req.method === 'GET' || req.method === 'HEAD') && hasWebAccess) {
      return { userId: 'wfe-web', isAdmin: true, canViewManagedInstances: true }
    }

    const rawAuthorization = req.headers.authorization
    const authorization = Array.isArray(rawAuthorization) ? rawAuthorization[0] : rawAuthorization
    const adminToken = typeof authorization === 'string' ? authorization.replace(/^Bearer\s+/i, '').trim() : ''
    if (adminToken) {
      try {
        const admin = await verifyAdminToken(adminToken)
        return { userId: admin.viewerId, isAdmin: true, canViewManagedInstances: true }
      } catch {
        reply.code(403).send({ error: 'Forbidden: invalid admin token' })
        return null
      }
    }

    const caller = await authenticateAgent(req, reply)
    return caller ? { userId: caller.userId, isAdmin: false, canViewManagedInstances: false } : null
  }

  /** 校验 Sabio 管理员令牌，专用于破坏性管理操作。 */
  async function authenticateAdmin(req: { headers: Record<string, unknown> }, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
    const rawAuthorization = req.headers.authorization
    const authorization = Array.isArray(rawAuthorization) ? rawAuthorization[0] : rawAuthorization
    const adminToken = typeof authorization === 'string' ? authorization.replace(/^Bearer\s+/i, '').trim() : ''
    if (!adminToken) {
      reply.code(401).send({ error: 'Unauthorized: admin token required' })
      return null
    }

    try {
      return await verifyAdminToken(adminToken)
    } catch {
      reply.code(403).send({ error: 'Forbidden: invalid admin token' })
      return null
    }
  }

  // ── GET /api/workflow/ping ─────────────────────────
  app.get('/ping', async (_req, reply) => {
    return reply.send({
      ok:      true,
      service: 'wfe',
      time:    new Date().toISOString(),
    })
  })

  // ── GET /api/workflow/logs?type=out|error&page=1&pageSize=100 ─────
  app.get<{ Querystring: { type?: string; page?: string; pageSize?: string } }>(
    '/logs',
    async (req, reply) => {
      const auth = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization
      const adminToken = auth?.replace(/^Bearer\s+/i, '').trim()
      const agentToken = Array.isArray(req.headers['x-api-token']) ? req.headers['x-api-token'][0] : req.headers['x-api-token']
      if (!adminToken && !agentToken) return reply.code(401).send({ error: 'Admin or Agent token required' })
      try {
        if (adminToken) await verifyAdminToken(adminToken)
        else {
          const caller = await verifyCallerToken(agentToken!.trim())
          if (!caller || caller.kind !== 'agent') throw new Error('Agent token invalid')
        }
      } catch {
        return reply.code(403).send({ error: 'Token invalid' })
      }

      const type = req.query.type === 'error' ? 'error' : 'out'
      const page = Math.max(1, parseInt(req.query.page ?? '1', 10) || 1)
      const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize ?? '100', 10) || 100))
      const { lines, totalLines } = await readWorkflowLogs({ type, page, pageSize })
      const total = totalLines
      const pages = Math.ceil(total / pageSize)

      return reply.code(200).send({ lines, total, page, pageSize, pages })
    }
  )

  // ── POST /api/workflow/save ───────────────────────────────
  app.post<{ Body: { definition: WorkflowDefinitionInput } }>(
    '/save',
    async (req, reply) => {
      const caller = await authenticateAgent(req, reply)
      if (!caller) return
      const { definition } = req.body
      if (!definition || typeof definition !== 'object') {
        return reply.code(400).send({ error: '缺少 definition 字段' })
      }
      try {
        const result = await handleSave({ ...definition, createdBy: caller.userId })
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/start ──────────────────────────────
  app.post<{ Body: { workflowId: string; leaseIds?: string[] } }>(
    '/start',
    async (req, reply) => {
      const caller = await authenticateAgent(req, reply)
      if (!caller) return
      const { workflowId, leaseIds } = req.body
      if (!workflowId || typeof workflowId !== 'string') {
        return reply.code(400).send({ error: '缺少 workflowId 字段' })
      }
      try {
        const result = await handleStart({ workflowId, leaseIds, callerAgentId: caller.userId })
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/progress ────────────────────────────
  app.get<{ Querystring: { instanceId?: string; workflowId?: string } }>(
    '/progress',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      const { instanceId, workflowId } = req.query
      if (!instanceId && !workflowId) {
        return reply.code(400).send({ error: '需要提供 instanceId 或 workflowId' })
      }
      try {
        const result = instanceId
          ? handleProgress({ instanceId, callerAgentId: viewer.userId, isAdmin: viewer.canViewManagedInstances })
          : handleProgress({ workflowId: workflowId!, callerAgentId: viewer.userId, isAdmin: viewer.canViewManagedInstances })
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/report ─────────────────────────────
  app.post<{
    Body: {
      instanceId:     string
      submittedBy:    string
      summary:        string
      stepFeedbacks?: StepFeedback[]
    }
  }>(
    '/report',
    async (req, reply) => {
      const { instanceId, submittedBy, summary, stepFeedbacks } = req.body
      if (!instanceId) return reply.code(400).send({ error: '缺少 instanceId 字段' })
      if (!submittedBy) return reply.code(400).send({ error: '缺少 submittedBy 字段' })
      if (!summary)    return reply.code(400).send({ error: '缺少 summary 字段' })
      try {
        const result = handleReport({ instanceId, submittedBy, summary, stepFeedbacks })
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/terminate ──────────────────────────
  app.post<{ Body: { instanceId: string; reason?: string } }>(
    '/terminate',
    async (req, reply) => {
      const { instanceId, reason } = req.body
      if (!instanceId) return reply.code(400).send({ error: '缺少 instanceId 字段' })
      try {
        const result = await handleTerminate({ instanceId, reason })
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/revert ─────────────────────────────
  app.post<{ Body: { instanceId: string; targetStepId: string; reason?: string; revertedBy?: string } }>(
    '/revert',
    async (req, reply) => {
      const { instanceId, targetStepId, reason, revertedBy } = req.body
      if (!instanceId) return reply.code(400).send({ error: '缺少 instanceId 字段' })
      if (!targetStepId) return reply.code(400).send({ error: '缺少 targetStepId 字段' })
      try {
        const result = await handleRevert({ instanceId, targetStepId, reason, revertedBy })
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/instances （分页列表）────────────────
  app.get<{
    Querystring: {
      status?:      string   // 逗号分隔，如 "running,failed"
      createdBy?:   string
      createdByIn?: string   // 逗号分隔，由 Sabio person 管理后台代理注入
      workflowId?:  string
      page?:        string
      pageSize?:    string
    }
  }>(
    '/instances',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      const { status, createdBy, createdByIn, workflowId, page, pageSize } = req.query

      const statusList = status
        ? (status.split(',').filter(s => ['running', 'paused', 'completed', 'failed'].includes(s)) as ListInstancesParams['status'])
        : undefined

      const params: ListInstancesParams = {
        status:      statusList && statusList.length > 0 ? statusList : undefined,
        createdBy:   createdBy || undefined,
        createdByIn: createdByIn ? createdByIn.split(',').map(id => id.trim()).filter(Boolean) : undefined,
        workflowId:  workflowId  || undefined,
        page:        page     ? parseInt(page, 10)     : 1,
        pageSize:    pageSize ? parseInt(pageSize, 10) : 20,
      }

      return reply.send(handleListInstances({ ...params, callerAgentId: viewer.userId, isAdmin: viewer.canViewManagedInstances }))
    }
  )

  // ── POST /api/workflow/instances/:instanceId/pause ────────
  app.post<{ Params: { instanceId: string } }>(
    '/instances/:instanceId/pause',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      try {
        return reply.send(await handlePause({
          instanceId: req.params.instanceId,
          callerAgentId: viewer.userId,
          isAdmin: viewer.isAdmin,
        }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // 顺序：认证 viewer → 固定路由实例 → 传递可信身份 → 返回真实同步结果，不自动恢复。
  // callerAgentId/isAdmin 不接受 body 输入，避免客户端伪造权限。
  app.post<{ Params: { instanceId: string }; Body: { expectedWorkflowId: string; targetWorkflowId: string; reason: string; leaseIds?: string[] } }>(
    '/instances/:instanceId/upgrade',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      try {
        return reply.send(await handleUpgrade({
          expectedWorkflowId: req.body?.expectedWorkflowId,
          targetWorkflowId: req.body?.targetWorkflowId,
          reason: req.body?.reason,
          leaseIds: req.body?.leaseIds,
          instanceId: req.params.instanceId,
          callerAgentId: viewer.userId,
          isAdmin: viewer.isAdmin,
        }))
      } catch (error) {
        return reply.code(error instanceof HandlerError ? error.statusCode : 400).send({ error: error instanceof Error ? error.message : String(error) })
      }
    },
  )

  // ── POST /api/workflow/instances/:instanceId/resume ───────
  app.post<{ Params: { instanceId: string } }>(
    '/instances/:instanceId/resume',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      try {
        return reply.send(await handleResume({
          instanceId: req.params.instanceId,
          callerAgentId: viewer.userId,
          isAdmin: viewer.isAdmin,
        }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/instances/:instanceId （实例详情）────
  app.get<{ Params: { instanceId: string } }>(
    '/instances/:instanceId',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      const { instanceId } = req.params
      try {
        return reply.send(handleGetInstance({ instanceId, callerAgentId: viewer.userId, isAdmin: viewer.canViewManagedInstances }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/instances/:instanceId/steps/:stepId/history ──
  app.get<{ Params: { instanceId: string; stepId: string } }>(
    '/instances/:instanceId/steps/:stepId/history',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      const { instanceId, stepId } = req.params
      try {
        return reply.send(handleGetStepHistory({ instanceId, stepId, callerAgentId: viewer.userId, isAdmin: viewer.canViewManagedInstances }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/instances/:instanceId/steps/:stepId/teamchat-context ──
  app.get<{ Params: { instanceId: string; stepId: string } }>(
    '/instances/:instanceId/steps/:stepId/teamchat-context',
    async (req, reply) => {
      const { instanceId, stepId } = req.params
      try {
        return reply.send(await handleGetStepTeamchatContext({ instanceId, stepId }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/tasks/:instanceId/:stepId ─────────────
  app.get<{ Params: { instanceId: string; stepId: string }; Querystring: { token?: string } }>(
    '/tasks/:instanceId/:stepId',
    async (req, reply) => {
      const { instanceId, stepId } = req.params
      try {
        return reply.send(await handleGetTask({ instanceId, stepId, token: req.query.token }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/tasks/:instanceId/:stepId/submit ─────
  app.post<{
    Params: { instanceId: string; stepId: string }
    Querystring: { token?: string }
    Body: Record<string, unknown>
  }>(
    '/tasks/:instanceId/:stepId/submit',
    async (req, reply) => {
      const { instanceId, stepId } = req.params
      try {
        return reply.send(await handleSubmitTask({
          instanceId,
          stepId,
          token: req.query.token,
          body: req.body,
        }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/reviews/:instanceId/:stepId ───────────
  app.get<{ Params: { instanceId: string; stepId: string }; Querystring: { token?: string } }>(
    '/reviews/:instanceId/:stepId',
    async (req, reply) => {
      const { instanceId, stepId } = req.params
      try {
        return reply.send(await handleGetReview({ instanceId, stepId, token: req.query.token }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/reviews/:instanceId/:stepId/submit ───
  app.post<{
    Params: { instanceId: string; stepId: string }
    Querystring: { token?: string }
    Body: { asExpected?: unknown; detail?: unknown; artifacts?: unknown }
  }>(
    '/reviews/:instanceId/:stepId/submit',
    async (req, reply) => {
      const { instanceId, stepId } = req.params
      try {
        return reply.send(await handleSubmitReview({
          instanceId,
          stepId,
          token:      req.query.token,
          asExpected: req.body?.asExpected,
          detail:     req.body?.detail,
          artifacts:  req.body?.artifacts,
        }))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/definitions/:workflowId ────────────────
  // 供前端预览页按 workflowId 加载工作流定义
  app.get<{ Params: { workflowId: string } }>(
    '/definitions/:workflowId',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      const { workflowId } = req.params
      try {
        return reply.send(handleGetDefinition(workflowId, viewer.userId, viewer.canViewManagedInstances))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── DELETE /api/workflow/definitions/:workflowId ─────────────
  app.delete<{ Params: { workflowId: string }; Body: { callerAgentId: string } }>(
    '/definitions/:workflowId',
    async (req, reply) => {
      const { workflowId } = req.params
      const { callerAgentId } = req.body ?? {}
      if (!callerAgentId || typeof callerAgentId !== 'string') {
        return reply.code(400).send({ error: '缺少 callerAgentId 字段' })
      }
      try {
        const result = handleDelete({ workflowId, callerAgentId })
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/templates ──────────────────────────────
  // 保存/更新工作流模版（upsert）
  app.post<{ Body: { templateId: string; template: WorkflowTemplateJSON } }>(
    '/templates',
    async (req, reply) => {
      const caller = await authenticateAgent(req, reply)
      if (!caller) return
      const { templateId, template } = req.body
      if (!templateId || typeof templateId !== 'string') {
        return reply.code(400).send({ error: '缺少 templateId 字段' })
      }
      if (!template || typeof template !== 'object') {
        return reply.code(400).send({ error: '缺少 template 字段' })
      }
      try {
        const result = handleSaveTemplate(templateId, template, caller.userId)
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/templates ───────────────────────────────
  // 模版列表（分页）
  app.get<{
    Querystring: { page?: string; pageSize?: string }
  }>(
    '/templates',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      const { page, pageSize } = req.query
      const params: ListTemplatesParams = {
        page:      page     ? parseInt(page, 10)     : 1,
        pageSize:  pageSize ? parseInt(pageSize, 10) : 20,
      }
      return reply.send(handleListTemplates({ ...params, callerAgentId: viewer.userId, isAdmin: viewer.isAdmin }))
    }
  )

  // ── GET /api/workflow/templates/:templateId ───────────────────
  // 模版详情
  app.get<{ Params: { templateId: string } }>(
    '/templates/:templateId',
    async (req, reply) => {
      const viewer = await authenticateViewer(req, reply)
      if (!viewer) return
      const { templateId } = req.params
      try {
        return reply.send(handleGetTemplate(templateId, viewer.userId, viewer.isAdmin))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── DELETE /api/workflow/templates/:templateId ──────────────
  // 仅 Sabio 管理员可删除模版
  app.delete<{ Params: { templateId: string } }>(
    '/templates/:templateId',
    async (req, reply) => {
      const admin = await authenticateAdmin(req, reply)
      if (!admin) return
      try {
        return reply.send(handleDeleteTemplate(req.params.templateId))
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/templates/:templateId/save ─────────────
  // 基于模版 + 补全字段 → 保存为工作流定义（带校验，不启动）
  app.post<{
    Params: { templateId: string }
    Body: { overrides: Record<string, unknown> }
  }>(
    '/templates/:templateId/save',
    async (req, reply) => {
      const caller = await authenticateAgent(req, reply)
      if (!caller) return
      const { templateId } = req.params
      const { overrides } = req.body
      if (!overrides || typeof overrides !== 'object') {
        return reply.code(400).send({ error: '缺少 overrides 字段' })
      }
      try {
        const result = await handleCreateFromTemplateSave(
          templateId,
          { ...overrides, createdBy: caller.userId } as Parameters<typeof handleCreateFromTemplateSave>[1],
        )
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/templates/:templateId/start ────────────
  // 基于模版 + 补全字段 → 保存定义并直接启动
  app.post<{
    Params: { templateId: string }
    Body: { overrides: Record<string, unknown>; leaseIds?: string[] }
  }>(
    '/templates/:templateId/start',
    async (req, reply) => {
      const caller = await authenticateAgent(req, reply)
      if (!caller) return
      const { templateId } = req.params
      const { overrides, leaseIds } = req.body
      if (!overrides || typeof overrides !== 'object') {
        return reply.code(400).send({ error: '缺少 overrides 字段' })
      }
      try {
        const result = await handleCreateFromTemplateStart(
          templateId,
          { ...overrides, createdBy: caller.userId } as Parameters<typeof handleCreateFromTemplateStart>[1],
          leaseIds,
        )
        return reply.send(result)
      } catch (err) {
        if (err instanceof HandlerError) return reply.code(err.statusCode).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── GET /api/workflow/reminders （定时提醒列表）────────────────
  app.get<{
    Querystring: {
      status?:    string   // active / fired / cancelled
      creatorId?: string   // 创建者 ID 精确匹配
      keyword?:   string   // 标题/内容模糊搜索
      page?:      string
      pageSize?:  string
    }
  }>(
    '/reminders',
    async (req, reply) => {
      const { status, creatorId, keyword, page, pageSize } = req.query

      const validStatuses: ScheduledReminderStatus[] = ['active', 'fired', 'cancelled']
      const statusVal = status && validStatuses.includes(status as ScheduledReminderStatus)
        ? status as ScheduledReminderStatus
        : undefined

      const params: ListRemindersParams = {
        status:    statusVal,
        creatorId: creatorId || undefined,
        keyword:   keyword   || undefined,
        page:      page     ? parseInt(page, 10)     : 1,
        pageSize:  pageSize ? parseInt(pageSize, 10) : 20,
      }

      return reply.send(listScheduledReminders(params))
    }
  )

  // ── GET /api/workflow/reminders/:id （定时提醒详情）─────────────
  app.get<{ Params: { id: string } }>(
    '/reminders/:id',
    async (req, reply) => {
      const reminder = getScheduledReminder(req.params.id)
      if (!reminder) return reply.code(404).send({ error: `提醒不存在: ${req.params.id}` })
      return reply.send(reminder)
    }
  )

  // ── POST /api/workflow/reminders/:id/cancel （终止定时提醒）──────
  app.post<{ Params: { id: string }; Body: { viewerKind?: string | null; viewerId?: string | null } }>(
    '/reminders/:id/cancel',
    async (req, reply) => {
      const normalizedViewerKind = req.body?.viewerKind
      const normalizedViewerId = req.body?.viewerId?.trim()

      if ((normalizedViewerKind !== 'admin' && normalizedViewerKind !== 'person') || !normalizedViewerId) {
        return reply.code(403).send({ error: '只有 admin 超管或汇报对象本人可以终止定时任务' })
      }

      try {
        await verifyAdminViewer({
          viewerKind: normalizedViewerKind,
          viewerId:   normalizedViewerId,
        })
      } catch {
        return reply.code(403).send({ error: '当前管理后台身份无效，不能终止定时任务' })
      }

      if (normalizedViewerKind === 'admin') {
        try {
          return reply.send(await handleCancelReminder(req.params.id))
        } catch (err) {
          if (err instanceof ReminderError) return reply.code(400).send({ error: err.message })
          return reply.code(400).send({ error: String(err) })
        }
      }

      const reminder = getScheduledReminder(req.params.id)
      if (!reminder) return reply.code(404).send({ error: `提醒不存在: ${req.params.id}` })
      if (reminder.report_to !== normalizedViewerId) {
        return reply.code(403).send({ error: '只有 admin 超管或汇报对象本人可以终止定时任务' })
      }

      try {
        return reply.send(await handleCancelReminder(req.params.id, normalizedViewerId))
      } catch (err) {
        if (err instanceof ReminderError) return reply.code(400).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

  // ── POST /api/workflow/reminders/:id/run-once （立即触发一次）────
  app.post<{ Params: { id: string }; Body: { viewerKind?: string | null; viewerId?: string | null } }>(
    '/reminders/:id/run-once',
    async (req, reply) => {
      const normalizedViewerKind = req.body?.viewerKind
      const normalizedViewerId = req.body?.viewerId?.trim()

      if ((normalizedViewerKind !== 'admin' && normalizedViewerKind !== 'person') || !normalizedViewerId) {
        return reply.code(403).send({ error: '只有 admin 超管或汇报对象本人可以触发定时任务' })
      }

      try {
        await verifyAdminViewer({
          viewerKind: normalizedViewerKind,
          viewerId:   normalizedViewerId,
        })
      } catch {
        return reply.code(403).send({ error: '当前管理后台身份无效，不能触发定时任务' })
      }

      if (normalizedViewerKind === 'admin') {
        try {
          return reply.send(await handleRunReminderOnce(req.params.id))
        } catch (err) {
          if (err instanceof ReminderError) return reply.code(400).send({ error: err.message })
          return reply.code(400).send({ error: String(err) })
        }
      }

      const reminder = getScheduledReminder(req.params.id)
      if (!reminder) return reply.code(404).send({ error: `提醒不存在: ${req.params.id}` })
      if (reminder.report_to !== normalizedViewerId) {
        return reply.code(403).send({ error: '只有 admin 超管或汇报对象本人可以触发定时任务' })
      }

      try {
        return reply.send(await handleRunReminderOnce(req.params.id, normalizedViewerId))
      } catch (err) {
        if (err instanceof ReminderError) return reply.code(400).send({ error: err.message })
        return reply.code(400).send({ error: String(err) })
      }
    }
  )

}
