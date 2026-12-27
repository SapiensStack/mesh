/**
 * 流式 meta 消息缓冲器
 *
 * agno-agent 通过普通 message 通道发送 stream meta 消息，格式为：
 *   正文里的增量文本。
 *
 *   ![](sabio://stream/v1?event=content_delta&runId=...)
 *
 * workflow 只关心两种事件：
 *   - content_delta：将正文追加到对应 runId 的 buffer
 *   - run_completed：取出 buffer 拼接完整内容，交给回调处理；之后清除 buffer
 *
 * 其余事件类型（run_started / tool_call_* / run_error / reasoning_delta）一律忽略。
 */

import { findSabioMeta, stripSabioMeta } from '@sanguinius/sabio-client-sdk'

export type StreamEventType =
  | 'run_started'
  | 'run_completed'
  | 'content_delta'
  | 'tool_call_started'
  | 'tool_call_completed'
  | 'run_error'
  | 'reasoning_delta'

interface StreamMetaPayload {
  runId: string
  event: StreamEventType
}

interface BufferEntry {
  from: string
  kind: 'direct' | 'group'
  to: string
  chunks: string[]
}

/** run_id → 缓冲条目 */
const _buffers = new Map<string, BufferEntry>()

/** 判断消息内容是否为 stream meta 消息 */
export function isMarkerMessage(content: string): boolean {
  return findSabioMeta(content, 'stream', 1) !== null
}

/** 解析 stream meta 消息，失败返回 null */
function parseMarker(content: string): StreamMetaPayload | null {
  const meta = findSabioMeta(content, 'stream', 1)
  if (!meta) return null
  const { event, runId } = meta.fields
  if (!event || !runId) return null
  return { event: event as StreamEventType, runId }
}

/**
 * 处理一条 stream meta 消息。
 *
 * @returns 当收到 run_completed 且 buffer 非空时，返回拼接好的完整内容字符串；
 *          其余情况返回 null（调用方不需要做任何事）。
 */
export function handleMarker(
  content: string,
  from: string,
  kind: 'direct' | 'group',
  to: string,
): string | null {
  const marker = parseMarker(content)
  if (!marker) {
    console.warn('[streamBuffer] failed to parse stream meta, content=', content.slice(0, 120))
    return null
  }

  const { runId, event } = marker

  if (event === 'content_delta') {
    const delta = stripSabioMeta(content)
    if (!delta) return null

    let entry = _buffers.get(runId)
    if (!entry) {
      entry = { from, kind, to, chunks: [] }
      _buffers.set(runId, entry)
    }
    entry.chunks.push(delta)
    return null
  }

  if (event === 'run_completed') {
    const entry = _buffers.get(runId)
    _buffers.delete(runId)

    if (!entry || entry.chunks.length === 0) {
      console.log(`[streamBuffer] run_completed but buffer empty, runId=${runId}`)
      return null
    }

    const fullContent = entry.chunks.join('')
    console.log(`[streamBuffer] run_completed, runId=${runId} total_chunks=${entry.chunks.length} length=${fullContent.length}`)
    return fullContent
  }

  // run_started / tool_call_* / run_error / reasoning_delta —— 忽略
  return null
}
