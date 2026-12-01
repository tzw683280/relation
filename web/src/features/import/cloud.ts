import { apiRequest } from '@/lib/api-client'
import type { NormalizedMessage } from './types'

export interface CloudContact {
  id: string
  externalId: string
  displayName: string
  remark: string | null
  avatarUrl: string | null
  source: string
}

export interface CloudConversation {
  id: string
  contactId: string | null
  externalId: string | null
  title: string
  kind: string
  metadata: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface CloudMessage {
  id: string
  externalId: string | null
  conversationId: string
  contactId?: string | null
  contactName?: string | null
  senderId: string | null
  senderName: string | null
  senderIsSelf: boolean
  kind: string
  content: string | null
  sentAt: string
  metadata: Record<string, unknown>
}

export interface CloudContactOverview extends CloudContact {
  kind: 'direct' | 'group'
  conversationIds: string[]
  messageCount: number
  lastMessageAt: string | null
  reportCount: number
}

export interface CloudImportInput {
  source: 'wechat' | 'file'
  conversation: {
    externalId: string
    title: string
    kind: 'direct' | 'group'
    metadata?: Record<string, unknown>
  }
  contact: {
    externalId: string
    displayName: string
    remark?: string | null
    avatarUrl?: string | null
  } | null
  messages: NormalizedMessage[]
}

export interface CloudImportResult {
  contactId: string | null
  conversationId: string
  received: number
  imported: number
  duplicates: number
}

const CHUNK_SIZE = 500

export async function upsertContact(
  token: string,
  contact: NonNullable<CloudImportInput['contact']>,
): Promise<string> {
  const data = await apiRequest<{ item: CloudContact }>('/api/v1/contacts', {
    method: 'POST',
    token,
    body: {
      externalId: contact.externalId,
      displayName: contact.displayName,
      remark: contact.remark ?? null,
      avatarUrl: contact.avatarUrl ?? null,
      source: 'wechat',
    },
  })
  return data.item.id
}

export async function upsertConversation(
  token: string,
  conversation: CloudImportInput['conversation'],
  contactId: string | null,
): Promise<string> {
  const data = await apiRequest<{ item: CloudConversation }>('/api/v1/conversations', {
    method: 'POST',
    token,
    body: {
      externalId: conversation.externalId,
      title: conversation.title,
      kind: conversation.kind,
      contactId,
      metadata: conversation.metadata ?? {},
    },
  })
  return data.item.id
}

export async function uploadMessages(
  token: string,
  conversationId: string,
  messages: NormalizedMessage[],
): Promise<{ imported: number; duplicates: number }> {
  let imported = 0
  let received = 0
  for (let index = 0; index < messages.length; index += CHUNK_SIZE) {
    const chunk = messages.slice(index, index + CHUNK_SIZE)
    const data = await apiRequest<{ count: number; received: number }>(
      `/api/v1/messages/batch?conversationId=${encodeURIComponent(conversationId)}`,
      {
        method: 'POST',
        token,
        body: {
          messages: chunk.map((message) => ({
            externalId: message.externalId,
            senderId: message.senderId,
            senderName: message.senderName,
            senderIsSelf: message.senderIsSelf,
            kind: message.kind,
            content: message.content || null,
            sentAt: new Date(message.timestamp).toISOString(),
            metadata: {
              ...message.metadata,
              ...(message.quote ? { quote: message.quote } : {}),
              ...(message.forwardCount ? { forwardCount: message.forwardCount } : {}),
            },
          })),
        },
      },
    )
    imported += data.count
    received += data.received
  }
  return { imported, duplicates: received - imported }
}

/** 完整导入：联系人 → 会话 → 分批消息。任一步失败都会抛出，已写入部分保留可重试。 */
export async function importConversation(
  token: string,
  input: CloudImportInput,
  onProgress?: (stage: 'contact' | 'conversation' | 'messages', done: number, total: number) => void,
): Promise<CloudImportResult> {
  let contactId: string | null = null
  if (input.contact) {
    onProgress?.('contact', 0, input.messages.length)
    contactId = await upsertContact(token, input.contact)
  }
  onProgress?.('conversation', 0, input.messages.length)
  const conversationId = await upsertConversation(token, input.conversation, contactId)

  let imported = 0
  const total = input.messages.length
  for (let index = 0; index < total; index += CHUNK_SIZE) {
    const chunk = input.messages.slice(index, index + CHUNK_SIZE)
    const result = await uploadMessages(token, conversationId, chunk)
    imported += result.imported
    onProgress?.('messages', Math.min(index + chunk.length, total), total)
  }
  return {
    contactId,
    conversationId,
    received: total,
    imported,
    duplicates: total - imported,
  }
}

export async function listCloudConversations(token: string): Promise<CloudConversation[]> {
  const data = await apiRequest<{ items: CloudConversation[] }>(
    '/api/v1/conversations?limit=200',
    { token },
  )
  return data.items
}

export async function listContactOverview(token: string): Promise<CloudContactOverview[]> {
  const data = await apiRequest<{ items: CloudContactOverview[] }>('/api/v1/contacts/overview', {
    token,
  })
  return data.items
}

export async function listCloudMessages(
  token: string,
  params: { conversationId: string; limit?: number; offset?: number },
): Promise<{ items: CloudMessage[]; total: number }> {
  const search = new URLSearchParams({
    conversationId: params.conversationId,
    limit: String(params.limit ?? 200),
    offset: String(params.offset ?? 0),
  })
  const data = await apiRequest<{ items: CloudMessage[]; total: number }>(
    `/api/v1/messages?${search}`,
    { token },
  )
  return { items: data.items, total: data.total ?? data.items.length }
}

export async function deleteCloudConversation(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/conversations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  })
}
