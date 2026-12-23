import { z } from 'zod'
import { messageKinds, type NormalizedMessage } from './types'
import {
  importConversation,
  listContactOverview,
  uploadMessages,
  getCloudConversation,
} from './cloud'

const id = z.string().trim().min(1).max(200)
const row = z.object({
  formatVersion: z.literal('relation.chat.v1'),
  platform: z.enum(['wechat', 'qq', 'file']),
  accountId: id.nullable(),
  conversationId: id,
  conversation: z.string().trim().min(1).max(200),
  conversationKind: z.enum(['direct', 'group']),
  externalId: id,
  messageId: id.nullish(),
  sender: z.string().max(200),
  senderId: id.nullish(),
  senderIsSelf: z.boolean(),
  time: z.iso.datetime({ offset: true }),
  content: z.string().nullable(),
  type: z.string().max(50),
  quote: z.object({ text: z.string(), senderName: z.string().nullable() }).nullish(),
  replyTo: id.nullish(),
  originalType: z.union([z.string(), z.number()]).nullish(),
})

export function readChatFile(text: string, _jsonl?: boolean) {
  const body = text.replace(/^\uFEFF/, '').trim()
  let raw: unknown
  try {
    const parsed: unknown = JSON.parse(body)
    // 按内容判断完整 JSON 与 JSONL，避免仅凭扩展名误判。
    raw =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'messages' in parsed
        ? parsed.messages
        : [parsed]
  } catch {
    raw = body
      .split(/\r?\n/)
      .filter((s) => s.trim())
      .map((s) => JSON.parse(s) as unknown)
  }
  const rows = z.array(row).min(1).parse(raw)
  const head = rows[0]!
  const messages: NormalizedMessage[] = rows.map((r) => {
    if (
      r.conversationId !== head.conversationId ||
      r.platform !== head.platform ||
      r.accountId !== head.accountId ||
      r.conversationKind !== head.conversationKind
    )
      throw Error('文件混合了多个来源或会话，请分别导入。')
    const kind = z.enum(messageKinds).safeParse(r.type)
    return {
      externalId: r.externalId,
      senderId: r.senderId ?? null,
      senderName: r.sender || '未知发送者',
      senderIsSelf: r.senderIsSelf,
      kind: kind.success ? kind.data : 'other',
      timestamp: Date.parse(r.time),
      content: r.content ?? '',
      quote: r.quote,
      metadata: {
        sourceMessageId: r.messageId,
        sourceReplyId: r.replyTo,
        originalType: r.originalType ?? r.type,
      },
    }
  })
  return { head, messages }
}

export async function saveChatFile(
  token: string,
  { head: h, messages }: ReturnType<typeof readChatFile>,
) {
  const contacts = await listContactOverview(token)
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify([h.platform, h.accountId, h.conversationId, h.conversationKind]),
    ),
  )
  const key =
    h.platform === 'file' && /^file:[a-f0-9]{64}$/.test(h.conversationId)
      ? h.conversationId
      : 'file:' + Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('')
  const existing =
    contacts.find((c) => c.source === 'file' && c.externalId === key) ??
    contacts.find(
      (c) =>
        c.source === h.platform &&
        c.externalId === h.conversationId &&
        h.accountId &&
        (h.platform === 'qq'
          ? c.externalId.startsWith('qq:' + h.accountId + ':')
          : h.platform === 'wechat' &&
            (c.externalId.startsWith('wx:' + h.accountId + ':') ||
              (!c.externalId.startsWith('wx:') && c.metadata?.accountWxid === h.accountId))),
    )
  if (existing) {
    if (
      existing.needsReview ||
      existing.conversationIds.length !== 1 ||
      existing.kind !== h.conversationKind
    )
      throw Error('原会话归属有待核对，已停止回导。')
    const conversation = await getCloudConversation(token, existing.conversationIds[0]!)
    if (
      conversation.contactId !== existing.id ||
      conversation.externalId !== existing.externalId ||
      conversation.kind !== h.conversationKind
    )
      throw Error('原会话已变化，请重新核对。')
    for (const m of messages) {
      if (existing.source === 'wechat') m.metadata.sessionId = existing.externalId
      if (existing.source === 'qq') m.metadata.accountUin = h.accountId
    }
    return uploadMessages(token, conversation.id, messages)
  }
  return importConversation(token, {
    source: 'file',
    contact: { externalId: key, displayName: h.conversation },
    conversation: {
      externalId: key,
      title: h.conversation,
      kind: h.conversationKind,
      metadata: { source: 'file', originPlatform: h.platform, originKey: h.conversationId },
    },
    messages,
  })
}
