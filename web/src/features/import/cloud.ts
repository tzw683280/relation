import { retryLocal } from '@/lib/retry'
import { apiRequest } from '@/lib/api-client'
import type { NormalizedMessage } from './types'

export interface CloudContact {
  id: string
  externalId: string
  displayName: string
  remark: string | null
  avatarUrl: string | null
  source: string
  updatedAt?: string
  metadata?: Record<string, unknown>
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
  conversationKind?: 'direct' | 'group' | null
  platform?: string | null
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
  needsReview?: boolean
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
    metadata?: Record<string, unknown>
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
  source: CloudImportInput['source'] = 'wechat',
): Promise<string> {
  const data = await apiRequest<{ item: CloudContact }>('/api/v1/contacts', {
    method: 'POST',
    token,
    body: {
      externalId: contact.externalId,
      displayName: contact.displayName,
      remark: contact.remark ?? null,
      avatarUrl: contact.avatarUrl ?? null,
      source,
      metadata: contact.metadata,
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
  onRetry?: (n: number, cause: unknown) => void,
): Promise<{ imported: number; duplicates: number }> {
  let imported = 0
  let received = 0
  for (let index = 0; index < messages.length; index += CHUNK_SIZE) {
    const chunk = messages.slice(index, index + CHUNK_SIZE)
    const data = await retryLocal(
      () =>
        apiRequest<{ count: number; received: number }>(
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
        ),
      undefined,
      onRetry,
    )
    if (
      data.received !== chunk.length ||
      !Number.isSafeInteger(data.count) ||
      data.count < 0 ||
      data.count > data.received
    )
      throw new Error('写入回执与本批消息数量不符，进度未推进，请重新核对。')
    imported += data.count
    received += data.received
  }
  return { imported, duplicates: received - imported }
}

/** 完整导入：联系人 → 会话 → 分批消息。任一步失败都会抛出，已写入部分保留可重试。 */
export async function importConversation(
  token: string,
  input: CloudImportInput,
  onProgress?: (
    stage: 'contact' | 'conversation' | 'messages',
    done: number,
    total: number,
  ) => void,
): Promise<CloudImportResult> {
  let contactId: string | null = null
  if (input.contact) {
    onProgress?.('contact', 0, input.messages.length)
    contactId = await upsertContact(token, input.contact, input.source)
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

/** 读取单个会话；会话不存在时抛出 404，用于校验任务里持久化的会话 ID 是否仍然有效。 */
export async function getCloudConversation(token: string, id: string): Promise<CloudConversation> {
  const data = await apiRequest<{ item: CloudConversation }>(
    `/api/v1/conversations/${encodeURIComponent(id)}`,
    { token },
  )
  return data.item
}

export async function listCloudConversations(
  token: string,
  platform?: 'wechat' | 'qq',
): Promise<CloudConversation[]> {
  const search = new URLSearchParams({ limit: '200' })
  if (platform) search.set('platform', platform)
  const data = await apiRequest<{ items: CloudConversation[] }>(
    `/api/v1/conversations?${search.toString()}`,
    { token },
  )
  return data.items
}

export async function listContactOverview(
  token: string,
  platform?: 'wechat' | 'qq',
  contactId?: string,
  view?: string,
): Promise<CloudContactOverview[]> {
  const search = new URLSearchParams()
  if (view) search.set('view', view)
  if (contactId) search.set('contactId', contactId)
  if (platform) search.set('platform', platform)
  const query = search.toString()
  const data = await apiRequest<{ items: CloudContactOverview[]; scoped?: boolean }>(
    `/api/v1/contacts/overview${query ? `?${query}` : ''}`,
    { token },
  )
  if (view && !data.scoped) throw new Error('请重启本机 API 以启用账号隔离')
  return data.items
}

export interface AvatarRepairResult {
  scanned: number
  missingBefore: number
  invalidReferences: number
  repaired: {
    total: number
    qqPrivate: number
    qqGroup: number
    wechatDirect: number
    wechatGroup: number
    other: number
  }
  cleared: number
  remainingMissing: number
  duplicateNameGroups: Array<{ source: string; displayName: string; count: number }>
}

/**
 * 历史联系人头像补全：只更新 avatar_url，不新增或删除联系人。
 * hints 由本机助手读取的真实头像提供，用于微信等无法从本机缓存推导的平台。
 */
export async function repairContactAvatars(
  token: string,
  platform?: 'wechat' | 'qq',
  hints?: Array<{ source?: string; externalId: string; avatarUrl: string }>,
  view?: string,
): Promise<AvatarRepairResult> {
  return apiRequest<AvatarRepairResult>('/api/v1/contacts/repair-avatars', {
    method: 'POST',
    token,
    body: {
      ...(platform ? { platform } : {}),
      view,
      ...(hints && hints.length > 0 ? { hints } : {}),
    },
  })
}

export async function listCloudMessages(
  token: string,
  params: {
    conversationId: string
    limit?: number
    offset?: number
    order?: 'asc' | 'desc'
    q?: string
    start?: string
    end?: string
  },
): Promise<{ items: CloudMessage[]; total: number }> {
  const search = new URLSearchParams({
    conversationId: params.conversationId,
    limit: String(params.limit ?? 200),
    offset: String(params.offset ?? 0),
  })
  if (params.order) search.set('order', params.order)
  if (params.q) search.set('q', params.q)
  if (params.start) search.set('start', params.start)
  if (params.end) search.set('end', params.end)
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

/**
 * 删除联系人及其关联聊天记录、报告、分析进度与待办。
 * 只按联系人 ID 在其所属用户范围内删除，不会匹配其他平台或同名联系人。
 */
export async function deleteCloudContact(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/contacts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  })
}
