/**
 * sabio 消息监听 + 回调识别 + 格式校验
 *
 * 只处理 task / review 回调两种消息类型。
 * workflow_start / progress_query / report_submit 已迁移至 MCP / HTTP 接口。
 *
 * Agent 汇报格式（JSON，私聊引擎账号或群里 @mention 引擎账号）：
 * {
 *   instanceId: string,
 *   stepId:     string,
 *   type:       'task' | 'review',
 *
 *   // task 汇报
 *   status?:     '进行中' | '成功' | '失败',
 *   detail?:     string,
 *
 *   // review 汇报
 *   asExpected?: '是' | '否',
 *   detail?:     string,
 * }
 */

import path from 'path'
import { stripSabioMeta } from '@sanguinius/sabio-client-sdk'
import { getClient, getSelfName, getSelfId } from './client.js'
import { sendDirect, sendGroup } from './client.js'
import { isMarkerMessage, handleMarker } from './streamBuffer.js'
import { getStepState, getInstance, getDefinition } from '../db/repository.js'
import { scheduler } from '../engine/scheduler.js'
import type { WorkflowDefinitionJSON, TaskStep, ReviewStep } from '../db/schema.js'
import {
  buildCallbackSuccessMessage,
  buildStrictCallbackConfirmationHint,
  buildJsonParseErrorHint,
  buildTaskFormatErrorHint,
  buildReviewFormatErrorHint,
} from '../messages/index.js'
import { buildGenericFormatBlock } from '../messages/format-templates.js'
import { appendWfeMeta } from '../messages/wfe-meta.js'
import { Config, type CallbackRecognitionMode } from '../config.js'
import { completeReviewStep, ReviewSubmitError } from '../review/complete.js'
import { completeTaskStep, TaskSubmitError } from '../task/complete.js'

type CallbackMessageKind = 'direct' | 'group'

/**
 * 从独立的工作流协议消息中提取 JSON 正文。
 *
 * 群聊中的 @mention 必须位于消息开头，避免把自然语言里引用的回复示例
 * （例如“完成后我会按 @wfe {...} 回复”）误识别为真实回调。
 */
function extractCallbackContent(
  content: string,
  kind: CallbackMessageKind,
  selfName: string,
  selfId: string,
  mode: CallbackRecognitionMode,
): string | null {
  const rawContent = content.trim()
  const escapedName = selfName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedId = selfId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const mentionPrefix = `[*_~]*@(?:${escapedName}|${escapedId})[*_~]*\\s+([\\s\\S]+)$`
  const mentionPattern = mode === 'strict'
    ? new RegExp(`^${mentionPrefix}`, 'i')
    : new RegExp(mentionPrefix, 'i')
  const mentionMatch = rawContent.match(mentionPattern)

  if (mentionMatch) return mentionMatch[1].trim()
  if (kind === 'direct' && mode === 'strict' && rawContent.startsWith('{')) return rawContent
  if (kind === 'direct' && mode === 'loose') return rawContent
  return null
}

/**
 * strict 模式拒绝消息后，识别正文中是否仍包含一段可供发送者确认的合法 JSON 回调。
 * 这里只返回候选内容，不执行回调，避免重新引入 loose 模式的误推进问题。
 */
function extractNonStrictCallbackCandidate(
  content: string,
  kind: CallbackMessageKind,
  selfName: string,
  selfId: string,
): string | null {
  const candidate = extractCallbackContent(content, kind, selfName, selfId, 'loose')
  if (!candidate?.startsWith('{') || !candidate.endsWith('}')) return null

  try {
    const payload = JSON.parse(candidate)
    return payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? candidate : null
  } catch {
    return null
  }
}

export function startListening(): void {
  const client = getClient()

  client.on('message', async (msg) => {
    // 处理私聊和群消息：私聊直接处理，群消息需要 @wfe mention
    if (msg.kind !== 'direct' && msg.kind !== 'group') return
    // 过滤自己发出的消息，防止死循环
    if (msg.from === getSelfId()) return

    // ── stream meta 消息处理 ───────────────────────────────────
    // stream meta 消息是 agno-agent 发出的流式事件（sabio://stream/v1）
    // 只有收到 run_completed 时 handleMarker 才会返回拼接好的完整内容，
    // 其余事件（content_delta 追加缓冲、其他类型忽略）均返回 null
    if (isMarkerMessage(msg.content)) {
      const fullContent = handleMarker(msg.content, msg.from, msg.kind as 'direct' | 'group', msg.to)
      if (fullContent === null) return
      // run_completed：用拼接好的内容替换 msg.content，继续走下面的回调解析逻辑
      msg = { ...msg, content: fullContent }
    } else {
      msg = { ...msg, content: stripSabioMeta(msg.content) }
    }

    // 回调必须是独立协议消息；正文中间引用的 @wfe JSON 示例不能触发流程推进。
    const selfName = getSelfName()
    const selfId   = getSelfId()
    const recognitionMode = Config.callbackRecognition.mode
    const rawContent = extractCallbackContent(msg.content, msg.kind, selfName, selfId, recognitionMode)
    if (rawContent === null) {
      // strict 模式下仅提示可解析的疑似回调；普通聊天仍静默忽略。
      const candidate = recognitionMode === 'strict'
        ? extractNonStrictCallbackCandidate(msg.content, msg.kind, selfName, selfId)
        : null
      if (candidate) {
        const hint = appendWfeMeta(
          buildStrictCallbackConfirmationHint({ selfName, json: candidate }),
          { type: 'other', event: 'error', instanceId: '', stepId: '', selfName },
        )
        console.log(`[callback] non-strict callback candidate rejected from=${msg.from} kind=${msg.kind}`)
        if (msg.kind === 'group') {
          await sendGroup(msg.to, `@${msg.from} ${hint}`)
        } else {
          await sendDirect(msg.from, hint)
        }
        return
      }
      console.log(`[callback] message ignored (recognition=${recognitionMode}) from=${msg.from} kind=${msg.kind} rawContent=${msg.content.trim().slice(0, 120)}`)
      return
    }

    // TODO: 目前只支持 JSON 格式的消息；后续可以支持自然语言指令（如直接发文字汇报）
    if (!rawContent.startsWith('{') || !rawContent.endsWith('}')) {
      console.log(`[callback] message not JSON from=${msg.from} kind=${msg.kind} content=${rawContent.slice(0, 80)}`)
      const hint = `[wfe] 消息格式错误：内容不是 JSON 对象，请按以下格式回复：\n\n${buildGenericFormatBlock(selfName)}`
      if (msg.kind === 'group') {
        await sendGroup(msg.to, `@${msg.from} ${appendWfeMeta(hint, { type: 'other', event: 'error', instanceId: '', stepId: '', selfName })}`)
      } else {
        await sendDirect(msg.from, appendWfeMeta(hint, { type: 'other', event: 'error', instanceId: '', stepId: '', selfName }))
      }
      return
    }

    // 尝试解析 JSON
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(rawContent)
    } catch {
      console.error(`[callback] JSON parse error from=${msg.from} kind=${msg.kind} content=${rawContent.slice(0, 120)}`)
      const selfName = getSelfName()

      // 尝试用正则从损坏内容里提取 instanceId/stepId，推断节点类型给出精确格式提示
      const instanceIdMatch = rawContent.match(/"instanceId"\s*:\s*"([^"]+)"/)
      const stepIdMatch     = rawContent.match(/"stepId"\s*:\s*"([^"]+)"/)
      const instanceId = instanceIdMatch?.[1]
      const stepId     = stepIdMatch?.[1]

      let precise: { instanceId: string; stepId: string; stepType: 'task' | 'review' | 'unknown'; taskProgressPath?: string } | undefined
      if (instanceId && stepId) {
        const state = getStepState(instanceId, stepId)
        if (state && ['dispatched', 'running'].includes(state.status)) {
          const inst = getInstance(instanceId)
          const defRowData = inst ? getDefinition(inst.workflow_id) : null
          const definition = defRowData ? JSON.parse(defRowData.definition) : null
          const step = definition?.steps?.find((s: { id: string; type: string }) => s.id === stepId)
          const stepType: 'task' | 'review' | 'unknown' =
            step?.type === 'task' ? 'task' : step?.type === 'review' ? 'review' : 'unknown'
          const taskProgressPath = stepType !== 'unknown'
            ? path.join(Config.taskLibraryPath, instanceId, stepId, 'progress.md')
            : undefined
          precise = { instanceId, stepId, stepType, taskProgressPath }
        } else {
          precise = { instanceId, stepId, stepType: 'unknown' }
        }
      }

      const errMsg = appendWfeMeta(
        buildJsonParseErrorHint({ selfName, selfId, precise }),
        precise
          ? {
              type: precise.stepType === 'review' ? 'review' : precise.stepType === 'task' ? 'task' : 'other',
              event: 'error',
              instanceId: precise.instanceId,
              stepId: precise.stepId,
              selfName,
            }
          : { type: 'other', event: 'error', instanceId: instanceId ?? '', stepId: stepId ?? '', selfName },
      )
      if (msg.kind === 'group') {
        await sendGroup(msg.to, `@${msg.from} ${errMsg}`)
      } else {
        await sendDirect(msg.from, errMsg)
      }
      return
    }

    // 统一回复函数
    const reply = async (text: string) => {
      if (msg.kind === 'group') {
        await sendGroup(msg.to, `@${msg.from} ${text}`)
      } else {
        await sendDirect(msg.from, text)
      }
    }

    const { type } = payload
    const { instanceId, stepId } = payload
    if (!type || !instanceId || !stepId) {
      const missing = ['type', 'instanceId', 'stepId'].filter(k => !payload[k]).join(', ')
      console.log(`[callback] missing required fields: ${missing} from=${msg.from}`)
      await reply(appendWfeMeta(`[wfe] 消息缺少必填字段：**${missing}**，请按以下格式回复：\n\n${buildGenericFormatBlock(selfName)}`, {
        type: 'other',
        event: 'error',
        instanceId: (instanceId as string) ?? '',
        stepId: (stepId as string) ?? '',
        selfName,
      }))
      return
    }

    const state = getStepState(instanceId as string, stepId as string)
    if (!state || !['dispatched', 'running'].includes(state.status)) {
      const statusDesc = state ? `当前状态：${state.status}` : '节点不存在'
      console.log(`[callback] ignored: ${instanceId}/${stepId} status=${state?.status ?? 'not found'} | payload=${JSON.stringify(payload).slice(0, 200)}`)
      await reply(appendWfeMeta(`[wfe] 节点 \`${stepId}\` 不在等待回复状态（${statusDesc}），可能已完成或尚未开始，无需重复提交。`, {
        type: 'other',
        event: 'error',
        instanceId: instanceId as string,
        stepId: stepId as string,
        selfName,
      }))
      return
    }

    // owner 校验：只接受节点负责人发来的回调
    const inst    = getInstance(instanceId as string)
    const defRow  = inst ? getDefinition(inst.workflow_id) : null
    const definition: WorkflowDefinitionJSON | null = defRow ? JSON.parse(defRow.definition) : null
    const step    = definition?.steps?.find(s => s.id === stepId)
    const owner   = (step as { owner?: string } | undefined)?.owner
    if (!owner || msg.from !== owner) {
      console.log(`[callback] ignored: sender=${msg.from} is not owner=${owner ?? 'unknown'} for ${instanceId}/${stepId}`)
      await reply(appendWfeMeta(`[wfe] 你不是节点 \`${stepId}\` 的负责人，无法提交回复。`, {
        type: 'other',
        event: 'error',
        instanceId: instanceId as string,
        stepId: stepId as string,
        selfName,
      }))
      return
    }

    if (type === 'task') {
      await handleTaskCallback(msg.from, instanceId as string, stepId as string, payload, msg.kind as 'direct' | 'group', msg.to)
    } else if (type === 'review') {
      await handleReviewCallback(msg.from, instanceId as string, stepId as string, payload, msg.kind as 'direct' | 'group', msg.to)
    } else {
      console.log(`[callback] unknown type='${type}' from=${msg.from} | payload=${JSON.stringify(payload).slice(0, 200)}`)
      await reply(appendWfeMeta(`[wfe] 不支持的 type=\`${type}\`，目前只支持 \`task\` / \`review\`。`, {
        type: 'other',
        event: 'error',
        instanceId: instanceId as string,
        stepId: stepId as string,
        selfName,
      }))
    }
  })

  console.log('[callback] listening for agent callbacks')
}

async function handleTaskCallback(
  from: string,
  instanceId: string,
  stepId: string,
  payload: Record<string, unknown>,
  msgKind: 'direct' | 'group',
  msgTo: string
): Promise<void> {
  const selfName = getSelfName()
  const taskProgressPath = path.join(Config.taskLibraryPath, instanceId, stepId, 'progress.md')

  const replyErr = async (errMsg: string) => {
    if (msgKind === 'group') {
      await sendGroup(msgTo, `@${from} ${errMsg}`)
    } else {
      await sendDirect(from, errMsg)
    }
  }

  /** 仅在节点回复处理完成且调度器成功接管后发送成功回执。 */
  const replySuccess = async () => {
    const message = buildCallbackSuccessMessage({ instanceId, stepId, stepType: 'task', selfName })
    if (msgKind === 'group') {
      await sendGroup(msgTo, `@${from} ${message}`)
    } else {
      await sendDirect(from, message)
    }
  }

  try {
    const output = completeTaskStep({
      instanceId,
      stepId,
      status: payload.status,
      detail: payload.detail,
      fields: payload,
      artifacts: payload.artifacts,
    })
    if (output.status === '进行中') {
      // 进行中：只更新状态为 running + 保存输出，不 resolve callback，继续挂起等待下一条汇报
      console.log(`[callback] task running (in-progress): ${instanceId}/${stepId}`)
      return
    }

    console.log(`[callback] task completed: ${instanceId}/${stepId}`)
    scheduler.resolveCallback(instanceId, stepId)
    await replySuccess()
  } catch (err) {
    console.log(`[callback] task format error from=${from}: ${err instanceof Error ? err.message : String(err)} | payload=${JSON.stringify(payload).slice(0, 200)}`)
    if (err instanceof TaskSubmitError) {
      if (err.code === 'missing_fields') {
        await replyErr(appendWfeMeta(buildTaskFormatErrorHint({ kind: 'missing_fields', taskProgressPath }), {
          type: 'task',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        return
      }
      if (err.code === 'invalid_status') {
        await replyErr(appendWfeMeta(buildTaskFormatErrorHint({ kind: 'invalid_status', taskProgressPath }), {
          type: 'task',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        return
      }
      if (err.code === 'detail_too_long') {
        await replyErr(appendWfeMeta(buildTaskFormatErrorHint({ kind: 'detail_too_long', taskProgressPath, detailLength: String(payload.detail ?? '').length }), {
          type: 'task',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        return
      }
      if (err.code === 'invalid_detail' || err.code === 'failure_not_allowed') {
        await replyErr(appendWfeMeta(`[wfe] ${err.message}`, {
          type: 'task',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        return
      }
      if (err.code === 'missing_extra_field') {
        await replyErr(appendWfeMeta(`[wfe] ${err.message}`, {
          type: 'task',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        return
      }
    }
    await replyErr(appendWfeMeta(`[wfe] 任务汇报处理失败：${err instanceof Error ? err.message : String(err)}`, {
      type: 'task',
      event: 'error',
      instanceId,
      stepId,
      selfName,
    }))
  }
}

async function handleReviewCallback(
  from: string,
  instanceId: string,
  stepId: string,
  payload: Record<string, unknown>,
  msgKind: 'direct' | 'group',
  msgTo: string
): Promise<void> {
  const selfName = getSelfName()
  const { asExpected, detail } = payload

  const replyErr = async (errMsg: string) => {
    if (msgKind === 'group') {
      await sendGroup(msgTo, `@${from} ${errMsg}`)
    } else {
      await sendDirect(from, errMsg)
    }
  }

  /** 仅在节点回复处理完成且调度器成功接管后发送成功回执。 */
  const replySuccess = async () => {
    const message = buildCallbackSuccessMessage({ instanceId, stepId, stepType: 'review', selfName })
    if (msgKind === 'group') {
      await sendGroup(msgTo, `@${from} ${message}`)
    } else {
      await sendDirect(from, message)
    }
  }

  try {
    completeReviewStep({ instanceId, stepId, asExpected, detail, artifacts: payload.artifacts })
  } catch (err) {
    const taskProgressPath = path.join(Config.taskLibraryPath, instanceId, stepId, 'progress.md')
    console.log(`[callback] review format error from=${from}: ${err instanceof Error ? err.message : String(err)} | payload=${JSON.stringify(payload).slice(0, 200)}`)
    if (!(err instanceof ReviewSubmitError)) {
      await replyErr(appendWfeMeta(`[wfe] ${err instanceof Error ? err.message : String(err)}`, {
        type: 'review',
        event: 'error',
        instanceId,
        stepId,
        selfName,
      }))
      return
    }

    switch (err.code) {
      case 'missing_fields':
        await replyErr(appendWfeMeta(buildReviewFormatErrorHint({ kind: 'missing_fields', taskProgressPath }), {
          type: 'review',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        break
      case 'invalid_detail':
        await replyErr(appendWfeMeta(`[wfe] ${err.message}`, {
          type: 'review',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        break
      case 'invalid_as_expected':
        await replyErr(appendWfeMeta(buildReviewFormatErrorHint({ kind: 'invalid_as_expected', taskProgressPath }), {
          type: 'review',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        break
      case 'detail_too_long':
        await replyErr(appendWfeMeta(buildReviewFormatErrorHint({ kind: 'detail_too_long', taskProgressPath, detailLength: String(detail ?? '').length }), {
          type: 'review',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        break
      default:
        await replyErr(appendWfeMeta(`[wfe] ${err.message}`, {
          type: 'review',
          event: 'error',
          instanceId,
          stepId,
          selfName,
        }))
        break
    }
    return
  }

  scheduler.resolveCallback(instanceId, stepId)
  await replySuccess()
}
