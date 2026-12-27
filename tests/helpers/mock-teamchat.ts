/**
 * Mock teamchat：拦截 sendDirect，记录所有发出的消息
 */

export interface SentMessage {
  to:      string
  content: string
}

const sentMessages: SentMessage[] = []

export function resetMessages() {
  sentMessages.length = 0
}

/** 替换 sendDirect 时使用此实现 */
export async function mockSendDirect(to: string, content: string): Promise<void> {
  sentMessages.push({ to, content })
}

/** 替换 sendGroup 时使用此实现 */
export async function mockSendGroup(to: string, content: string): Promise<void> {
  sentMessages.push({ to, content })
}

/** 获取所有已发出的消息 */
export function getSentMessages(): SentMessage[] {
  return [...sentMessages]
}

/** 获取发给某人的消息 */
export function getMessagesTo(to: string): SentMessage[] {
  return sentMessages.filter(m => m.to === to)
}

/** 最后一条发给某人的消息 */
export function lastMessageTo(to: string): SentMessage | undefined {
  const msgs = getMessagesTo(to)
  return msgs[msgs.length - 1]
}

/** 清空并返回快照 */
export function flushMessages(): SentMessage[] {
  return sentMessages.splice(0)
}
