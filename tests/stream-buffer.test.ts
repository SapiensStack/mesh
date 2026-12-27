import { describe, expect, it } from 'vitest'
import { handleMarker } from '../src/teamchat/streamBuffer.js'

describe('流式消息传输元信息', () => {
  const groupMeta = '![](sabio://group-members/v1?groupId=group-1&memberVersion=test)'

  it.each([false, true])('群成员元信息=%s，拼接时保留正文原有空格和换行', withGroupMeta => {
    const runId = `stream-whitespace-${withGroupMeta}`
    const chunks = ['@wfe {\n', '  "type": "task",\n', '  "instanceId": "inst-stream"\n}\n']
    for (const chunk of chunks) {
      const suffix = withGroupMeta ? `\n${groupMeta}` : ''
      expect(handleMarker(`${chunk}\n\n![](sabio://stream/v1?event=content_delta&runId=${runId})${suffix}`, 'owner', 'group', 'group-1')).toBeNull()
    }
    expect(handleMarker(`![](sabio://stream/v1?event=run_completed&runId=${runId})`, 'owner', 'group', 'group-1')).toBe(chunks.join(''))
  })

  it('空增量的群成员元信息不能成为业务正文', () => {
    const runId = 'stream-empty-with-meta'
    handleMarker(`![](sabio://stream/v1?event=content_delta&runId=${runId})\n${groupMeta}`, 'owner', 'group', 'group-1')
    expect(handleMarker(`![](sabio://stream/v1?event=run_completed&runId=${runId})`, 'owner', 'group', 'group-1')).toBeNull()
  })

  it('JSON 字符串中的 Sabio 链接保留，不作为尾部传输信息删除', () => {
    const runId = 'stream-inline-meta'
    const body = JSON.stringify({ detail: groupMeta })
    handleMarker(`${body}\n\n![](sabio://stream/v1?event=content_delta&runId=${runId})\n${groupMeta}`, 'owner', 'group', 'group-1')
    expect(handleMarker(`![](sabio://stream/v1?event=run_completed&runId=${runId})`, 'owner', 'group', 'group-1')).toBe(body)
  })
})
