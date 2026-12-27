/**
 * MCP 工具注册
 *
 * 所有工具直接调用 handler 业务函数，不走 HTTP 网络请求。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod/v3'
import {
  handleSave, handleDelete, handleStart, handleProgress, handleReport, handleTerminate,
  handleRevert, handlePause, handleResume, handleUpgrade,
  handleListInstances, handleGetInstance, handleGetStepHistory,
  handleSaveTemplate, handleGetTemplate, handleListTemplates,
  handleCreateFromTemplateSave,
  handleCreateFromTemplateStart,
  HandlerError,
} from '../http/handlers/workflow.js'
import { handleCreateReminder, handleListReminders, handleCancelReminder, ReminderError } from '../reminder/service.js'
import { getCallerAgentId } from './context.js'
import type { WorkflowDefinitionInput, WorkflowTemplateJSON } from '../db/schema.js'

export function registerMcpTools(server: McpServer): void {

  // ── ping ───────────────────────────────────────────────
  server.tool(
    'ping',
    'WFE 服务连通性测试。返回服务名称和当前时间，用于验证 MCP 配置是否正确。',
    {},
    async () => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true, service: 'wfe', time: new Date().toISOString() }) }]
    })
  )

  // ── workflow_save ─────────────────────────────────────────
  server.tool(
    'workflow_save',
    '保存工作流定义到数据库。创建人（createdBy）从鉴权身份自动获取；workflowId 未提供时由 WFE 自动生成，已存在时报错（不允许覆盖）。保存成功后应将预览链接发给需求方 review，通过后再调用 workflow_start 启动。',
    {
      definition: z.record(z.unknown()).describe('工作流定义 JSON；workflowId 可省略并由 WFE 自动生成'),
    },
    async ({ definition }) => {
      try {
        const callerAgentId = requireCallerAgentId()
        const def = { ...definition, createdBy: callerAgentId } as WorkflowDefinitionInput
        const result = await handleSave(def)
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_delete ──────────────────────────────────────────
  server.tool(
    'workflow_delete',
    '删除已保存的工作流定义。只有创建者可以删除，且存在运行中实例时不允许删除。',
    {
      workflowId: z.string().describe('要删除的工作流 ID'),
    },
    async ({ workflowId }) => {
      try {
        const result = handleDelete({ workflowId, callerAgentId: getCallerAgentId() })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_start ────────────────────────────────────────
  server.tool(
    'workflow_start',
    '按 workflowId 启动已保存的工作流实例。使用临时 agent 时传 leaseIds，WFE 会在调度前绑定租约。',
    {
      workflowId: z.string().describe('已保存的工作流 ID'),
      leaseIds: z.array(z.string()).optional().describe('本次工作流使用的临时 agent leaseId 列表'),
    },
    async ({ workflowId, leaseIds }) => {
      try {
        const result = await handleStart({ workflowId, leaseIds, callerAgentId: requireCallerAgentId() })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_progress ─────────────────────────────────────
  server.tool(
    'workflow_progress',
    '查询工作流实例进展。instanceId 和 workflowId 二选一；传 workflowId 时自动查找最新 running 实例。',
    {
      instanceId: z.string().optional().describe('工作流实例 ID'),
      workflowId: z.string().optional().describe('工作流 ID（自动查找最新 running 实例）'),
    },
    async ({ instanceId, workflowId }) => {
      if (!instanceId && !workflowId) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: '需要提供 instanceId 或 workflowId' }) }],
          isError: true,
        }
      }
      try {
        const callerAgentId = requireCallerAgentId()
        const result = instanceId
          ? handleProgress({ instanceId, callerAgentId, readScope: 'all' })
          : handleProgress({ workflowId: workflowId!, callerAgentId, readScope: 'all' })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_report ───────────────────────────────────────
  server.tool(
    'workflow_report',
    '提交汇报记录。汇报人身份从鉴权自动获取。汇报人整理进展和上级意见后调用，写入 report.md。',
    {
      instanceId:    z.string().describe('工作流实例 ID'),
      summary:       z.string().describe('整体汇报内容（含进展摘要 + 上级整体意见）'),
      stepFeedbacks: z.array(z.object({
        stepId:  z.string().describe('节点 ID'),
        content: z.string().describe('该节点的上级指导意见'),
      })).optional().describe('针对具体节点的上级指导意见列表'),
    },
    async ({ instanceId, summary, stepFeedbacks }) => {
      try {
        const result = handleReport({ instanceId, submittedBy: getCallerAgentId(), summary, stepFeedbacks })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_terminate ────────────────────────────────────
  server.tool(
    'workflow_terminate',
    '终止一个 running 或 paused 工作流实例。将实例状态标记为 failed，同时停止定时汇报。',
    {
      instanceId: z.string().describe('要终止的工作流实例 ID'),
      reason:     z.string().optional().describe('终止原因（可选）'),
    },
    async ({ instanceId, reason }) => {
      try {
        const result = await handleTerminate({ instanceId, reason })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_revert ───────────────────────────────────────
  server.tool(
    'workflow_revert',
    '将 running 工作流实例 revert 到任一已到达过的目标节点，并从该节点重新开始调度。revert 会暂停目标节点下游仍处于 dispatched/running 的节点，历史记录保留。',
    {
      instanceId:   z.string().describe('工作流实例 ID'),
      targetStepId: z.string().describe('要 revert 到的目标节点 ID，必须是该实例中已到达过的节点'),
      reason:       z.string().optional().describe('revert 原因（可选）'),
      revertedBy:   z.string().optional().describe('操作人账号（可选）'),
    },
    async ({ instanceId, targetStepId, reason, revertedBy }) => {
      try {
        const result = await handleRevert({ instanceId, targetStepId, reason, revertedBy })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_pause / workflow_resume ─────────────────────
  server.tool(
    'workflow_pause',
    '暂停当前调用者创建的 running 工作流实例，并暂停所有活跃节点。',
    { instanceId: z.string().describe('要暂停的工作流实例 ID') },
    async ({ instanceId }) => {
      try {
        const result = await handlePause({ instanceId, callerAgentId: requireCallerAgentId() })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  server.tool(
    'workflow_resume',
    '恢复当前调用者创建的 paused 工作流实例，并重新派发当前可执行节点。',
    { instanceId: z.string().describe('要恢复的工作流实例 ID') },
    async ({ instanceId }) => {
      try {
        const result = await handleResume({ instanceId, callerAgentId: requireCallerAgentId() })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  server.tool(
    'workflow_upgrade',
    '暂停后将原实例升级到已保存的新定义，保留历史与恢复位置；同步成功后需显式 workflow_resume。失败使用相同参数重试。',
    {
      instanceId: z.string().describe('要升级的原工作流实例 ID；须先调用 workflow_pause 暂停，升级保留原实例及执行历史，不创建新实例'),
      expectedWorkflowId: z.string().describe('本次升级预期的旧工作流定义 ID，从暂停后的 workflow_get_instance 结果获取；用于防止覆盖其他升级，重试时仍传首次请求的旧 ID'),
      targetWorkflowId: z.string().describe('已通过 workflow_save 独立保存并经需求方确认的新工作流定义 ID；必须不同于旧 ID，已执行节点的 ID 和内容及本轮待继续节点须保留；重试时不变'),
      reason: z.string().min(1).describe('必填升级原因，说明调整范围及本轮、后续循环的生效位置；写入升级记录和进度文件，重试时保持原值'),
      leaseIds: z.array(z.string().min(1)).optional().describe('本次新增临时 owner 的 ready 租约 ID 列表，无新增临时成员时省略；租约须有效且 owner 匹配，由引擎追加绑定原实例并在实例结束时统一回收；重试须提供与首次请求相同的租约集合'),
    },
    async params => {
      try {
        // 先取可信调用身份，再复用 handler；部分同步失败仍返回实际状态，但标记工具错误。
        // 调用方应原参数重试，不能因已切换定义就直接恢复或新建实例。
        const result = await handleUpgrade({ ...params, callerAgentId: requireCallerAgentId() })
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.upgrade.synced }
      } catch (error) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }], isError: true }
      }
    },
  )

  // ── workflow_list_instances ───────────────────────────────
  server.tool(
    'workflow_list_instances',
    '查询工作流实例列表，不限创建者，支持按状态、workflowId 过滤和分页。',
    {
      status:     z.array(z.enum(['running', 'paused', 'completed', 'failed'])).optional().describe('状态过滤，不传则查询全部'),
      workflowId: z.string().optional().describe('workflowId 模糊过滤'),
      page:       z.number().optional().describe('页码，默认 1'),
      pageSize:   z.number().optional().describe('每页条数，默认 20'),
    },
    async ({ status, workflowId, page, pageSize }) => {
      try {
        const result = handleListInstances({ status, workflowId, page, pageSize, callerAgentId: requireCallerAgentId(), readScope: 'all' })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_get_instance ─────────────────────────────────
  server.tool(
    'workflow_get_instance',
    '查询工作流实例详情，包括实例信息、工作流定义和各节点当前状态。',
    {
      instanceId: z.string().describe('工作流实例 ID'),
    },
    async ({ instanceId }) => {
      try {
        const result = handleGetInstance({ instanceId, callerAgentId: requireCallerAgentId(), readScope: 'all' })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_step_history ─────────────────────────────────
  server.tool(
    'workflow_step_history',
    '查询指定节点的完整执行历史（包括循环回跳的多轮执行记录）。',
    {
      instanceId: z.string().describe('工作流实例 ID'),
      stepId:     z.string().describe('节点 ID'),
    },
    async ({ instanceId, stepId }) => {
      try {
        const result = handleGetStepHistory({ instanceId, stepId, callerAgentId: requireCallerAgentId(), readScope: 'all' })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_template_save ────────────────────────────────
  server.tool(
    'workflow_template_save',
    '保存或更新工作流模版（upsert）。模版是工作流定义的草稿，字段全部可选，不做 DAG 校验。可预先定义流程骨架（步骤顺序和类型），将运行时才确定的字段（如 owner、workflowId）留空，由调用方在 workflow_create_from_template 或 workflow_start_from_template 时补全。',
    {
      templateId: z.string().describe('模版 ID，唯一标识，upsert 时作为主键'),
      template: z.record(z.unknown()).describe('模版 JSON（WorkflowTemplateJSON），字段全部可选，不含 templateId'),
    },
    async ({ templateId, template }) => {
      try {
        const callerAgentId = requireCallerAgentId()
        const result = handleSaveTemplate(templateId, template as WorkflowTemplateJSON, callerAgentId)
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_template_get ─────────────────────────────────
  server.tool(
    'workflow_template_get',
    '查询当前调用者创建或 system 公共工作流模版的详情。AI 可先查看模版内容，了解流程骨架，再决定需要补全哪些字段后调用 workflow_create_from_template 或 workflow_start_from_template。',
    {
      templateId: z.string().describe('模版 ID'),
    },
    async ({ templateId }) => {
      try {
        const result = handleGetTemplate(templateId, requireCallerAgentId())
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_template_list ────────────────────────────────
  server.tool(
    'workflow_template_list',
    '列出当前调用者创建的工作流模版和 system 公共模版，支持分页。',
    {
      page:      z.number().optional().describe('页码，默认 1'),
      pageSize:  z.number().optional().describe('每页条数，默认 20'),
    },
    async ({ page, pageSize }) => {
      try {
        const result = handleListTemplates({ page, pageSize, callerAgentId: requireCallerAgentId() })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_create_from_template ─────────────────────────
  server.tool(
    'workflow_create_from_template',
    '基于模版 + 补全字段，生成完整工作流定义并保存（不启动）。创建人（createdBy）从鉴权身份自动获取。保存成功后将预览链接发给需求方 review，确认后再调用 workflow_start 启动。overrides 中的字段优先级高于模版，steps 按 step.id 逐节点 merge。',
    {
      templateId: z.string().describe('模版 ID'),
      overrides:  z.record(z.unknown()).describe('补全字段（WorkflowDefinitionJSON 的部分或全部字段）；workflowId 可省略并由 WFE 自动生成，requirementFrom 必填'),
    },
    async ({ templateId, overrides }) => {
      try {
        const merged = { ...overrides, createdBy: requireCallerAgentId() }
        const result = await handleCreateFromTemplateSave(
          templateId,
          merged as Parameters<typeof handleCreateFromTemplateSave>[1],
        )
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── workflow_start_from_template ──────────────────────────
  server.tool(
    'workflow_start_from_template',
    '基于模版 + 补全字段，生成完整工作流定义，保存并直接启动。创建人（createdBy）从鉴权身份自动获取。返回 instanceId。overrides 中的字段优先级高于模版，steps 按 step.id 逐节点 merge；使用临时 agent 时传 leaseIds。',
    {
      templateId: z.string().describe('模版 ID'),
      overrides:  z.record(z.unknown()).describe('补全字段（WorkflowDefinitionJSON 的部分或全部字段）；workflowId 可省略并由 WFE 自动生成，requirementFrom 必填'),
      leaseIds:   z.array(z.string()).optional().describe('本次工作流使用的临时 agent leaseId 列表'),
    },
    async ({ templateId, overrides, leaseIds }) => {
      try {
        const merged = { ...overrides, createdBy: requireCallerAgentId() }
        const result = await handleCreateFromTemplateStart(
          templateId,
          merged as Parameters<typeof handleCreateFromTemplateStart>[1],
          leaseIds,
        )
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof HandlerError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── reminder_create ──────────────────────────────────────────
  server.tool(
    'reminder_create',
    '创建定时提醒。支持一次性提醒（指定时间或延迟分钟数）和周期性提醒（cron 表达式）。创建者身份从鉴权自动获取，到时间后 WFE 会通过 IM 向创建者发送提醒消息。如果是代替某个用户创建的提醒任务，请通过 report_to 指定任务结果应汇报给谁。',
    {
      title:          z.string().describe('提醒标题'),
      content:        z.string().optional().describe('提醒正文，触发时发送'),
      schedule_type:  z.enum(['once', 'recurring']).describe('提醒类型：once 一次性 / recurring 周期性'),
      trigger_at:     z.string().optional().describe('一次性提醒的触发时间，ISO 8601 格式，如 "2026-08-23T09:00:00+08:00"'),
      delay_minutes:  z.number().optional().describe('一次性提醒的延迟分钟数，与 trigger_at 二选一'),
      cron_expr:      z.string().optional().describe('周期性提醒的 cron 表达式，如 "0 9 * * 1-5"（工作日每天 9 点）'),
      max_fires:      z.number().optional().describe('周期性提醒的最大触发次数，不填则不限'),
      context:        z.record(z.unknown()).optional().describe('自由 JSON 上下文，触发时原样回传'),
      report_to:      z.string().describe('提醒触发后应向谁汇报任务结果（用户 ID）。agent 必须填入发起请求的用户 ID'),
    },
    async ({ title, content, schedule_type, trigger_at, delay_minutes, cron_expr, max_fires, context, report_to }) => {
      try {
        const result = await handleCreateReminder({
          creatorId:    getCallerAgentId(),
          title,
          content,
          scheduleType: schedule_type,
          triggerAt:    trigger_at,
          delayMinutes: delay_minutes,
          cronExpr:     cron_expr,
          maxFires:     max_fires,
          context:      context as Record<string, unknown> | undefined,
          reportTo:     report_to,
        })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof ReminderError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── reminder_list ────────────────────────────────────────────
  server.tool(
    'reminder_list',
    '查询当前用户的定时提醒列表，支持按状态过滤。',
    {
      status:     z.enum(['active', 'fired', 'cancelled']).optional().describe('状态过滤，默认 active'),
      page:       z.number().optional().describe('页码，默认 1'),
      page_size:  z.number().optional().describe('每页条数，默认 20'),
    },
    async ({ status, page, page_size }) => {
      try {
        const result = handleListReminders({
          status:    status ?? 'active',
          creatorId: getCallerAgentId(),
          page,
          pageSize:  page_size,
        })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

  // ── reminder_cancel ──────────────────────────────────────────
  server.tool(
    'reminder_cancel',
    '取消一个活跃的定时提醒。只有创建者或汇报对象才能取消 active 状态的提醒。',
    {
      id: z.string().describe('提醒 ID'),
    },
    async ({ id }) => {
      try {
        const result = await handleCancelReminder(id, getCallerAgentId())
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (err) {
        const msg = err instanceof ReminderError ? err.message : String(err)
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true }
      }
    }
  )

}

/** 需要 Agent 身份的 MCP 工具统一使用稳定错误码。 */
function requireCallerAgentId(): string {
  const callerAgentId = getCallerAgentId()
  if (!callerAgentId) throw new HandlerError('MCP_AGENT_IDENTITY_REQUIRED', 403)
  return callerAgentId
}
