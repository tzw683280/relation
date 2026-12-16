import { apiRequest } from '@/lib/api-client'

/** 长期记忆的前端类型与 API 客户端。与后端 features/memories 保持一致。 */

export type MemoryScope = 'self' | 'contact' | 'relationship'
export type MemoryStatus = 'confirmed' | 'observed' | 'inferred' | 'pending'
export type MemoryConfidence = 'high' | 'medium' | 'low'
export type MemoryCategory =
  | 'expression_style'
  | 'communication_habit'
  | 'preference'
  | 'important_event'
  | 'interaction_pattern'
  | 'relationship_change'
  | 'unmet_need'
  | 'boundary'
  | 'commitment'
  | 'other'

export const memoryScopeLabels: Record<MemoryScope, string> = {
  self: '我的画像',
  contact: '联系人画像',
  relationship: '关系记忆',
}

export const memoryStatusLabels: Record<MemoryStatus, string> = {
  confirmed: '已确认',
  observed: '长期观察',
  inferred: 'AI 推断',
  pending: '尚待确认',
}

export const memoryConfidenceLabels: Record<MemoryConfidence, string> = {
  high: '可信度较高',
  medium: '可信度中等',
  low: '待观察',
}

export const memoryCategoryLabels: Record<MemoryCategory, string> = {
  expression_style: '表达风格',
  communication_habit: '沟通习惯',
  preference: '兴趣偏好',
  important_event: '重要事件',
  interaction_pattern: '互动模式',
  relationship_change: '关系变化',
  unmet_need: '需求与期待',
  boundary: '边界与底线',
  commitment: '承诺与约定',
  other: '其他',
}

export const memoryCategoryOptions = (
  Object.keys(memoryCategoryLabels) as MemoryCategory[]
).map((value) => ({ value, label: memoryCategoryLabels[value] }))

export interface MemoryEntry {
  id: string
  scope: MemoryScope
  contactId: string | null
  category: MemoryCategory
  categoryLabel: string
  content: string
  detail: string | null
  status: MemoryStatus
  statusLabel: string
  confidence: MemoryConfidence
  confidenceLabel: string
  origin: 'ai' | 'user' | 'import'
  sourceKind: string | null
  sourceId: string | null
  evidenceMessageIds: string[]
  observedAt: string
  confirmedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MemoryProfileItem {
  evidenceCount?: number
  id: string
  content: string
  status: MemoryStatus
  confidence: MemoryConfidence
  updatedAt: string
}

export interface MemoryProfileSection {
  category: MemoryCategory
  label: string
  total: number
  items: MemoryProfileItem[]
}

export interface MemoryProfile {
  scope: MemoryScope
  contactId: string | null
  total: number
  confirmed: number
  pending: number
  headline: string
  sections: MemoryProfileSection[]
  pendingItems: Array<{ id: string; content: string; category: MemoryCategory }>
  updatedAt: string
}

export interface MemoryProfileResult {
  scope: MemoryScope
  profile: MemoryProfile | null
  version: number
}

export interface MemoryContext {
  text: string
  count: number
  selfCount: number
  contactCount: number
}

export interface PendingMemoryMessage {
  id: string
  sender: string
  senderIsSelf: boolean
  text: string
  sentAt: string
}

export interface MemoryCandidate {
  scope: MemoryScope
  category: MemoryCategory
  content: string
  detail?: string | null
  status?: MemoryStatus
  confidence?: MemoryConfidence
  evidenceMessageIds?: string[]
}

export interface ApplyMemoryUpdateResult {
  duplicate: boolean
  created: number
  updated: number
  skipped: number
  pending: number
}

export interface MemoryVersion {
  id: string
  version: number
  content: string
  detail: string | null
  category: MemoryCategory
  status: MemoryStatus
  confidence: MemoryConfidence
  origin: 'ai' | 'user' | 'import'
  evidenceMessageIds: string[]
  changedBy: 'ai' | 'user' | 'system'
  changeReason: string | null
  createdAt: string
}

function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export async function listMemories(
  token: string,
  params: {
    scope?: MemoryScope
    contactId?: string | null
    status?: MemoryStatus
    category?: MemoryCategory
    limit?: number
    offset?: number
  } = {},
  signal?: AbortSignal,
): Promise<{ items: MemoryEntry[]; total: number }> {
  return apiRequest(`/api/v1/memories${query(params)}`, { token, signal })
}

export async function fetchProfiles(
  token: string,
  contactId?: string | null,
  signal?: AbortSignal,
): Promise<MemoryProfileResult[]> {
  const data = await apiRequest<{ profiles: MemoryProfileResult[] }>(
    `/api/v1/memories/profiles${query({ contactId })}`,
    { token, signal },
  )
  return data.profiles
}

export async function fetchTimeline(
  token: string,
  contactId?: string | null,
  limit = 160,
  signal?: AbortSignal,
): Promise<MemoryEntry[]> {
  const data = await apiRequest<{ items: MemoryEntry[] }>(
    `/api/v1/memories/timeline${query({ contactId, limit })}`,
    { token, signal },
  )
  return data.items
}

export async function fetchMemoryContext(
  token: string,
  params: {
    kind: 'analysis' | 'advisor' | 'todos' | 'general'
    contactId?: string | null
    maxChars?: number
  },
  signal?: AbortSignal,
): Promise<MemoryContext> {
  return apiRequest(`/api/v1/memories/context${query(params)}`, { token, signal })
}

export async function fetchPendingMessages(
  token: string,
  contactId: string,
  limit = 60,
  signal?: AbortSignal,
  messageIds?: readonly string[],
): Promise<{ items: PendingMemoryMessage[]; remaining: number }> {
  return apiRequest(
    `/api/v1/memories/pending-messages${query({ contactId, limit, messageIds: messageIds?.join(',') })}`,
    { token, signal },
  )
}

export async function applyMemoryUpdate(
  token: string,
  payload: {
    contactId: string | null
    sourceKind: string
    sourceId: string
    candidates: MemoryCandidate[]
    coveredMessageIds: string[]
  },
  signal?: AbortSignal,
): Promise<ApplyMemoryUpdateResult> {
  return apiRequest('/api/v1/memories/update', {
    method: 'POST',
    token,
    body: payload,
    signal,
  })
}

export async function createMemory(
  token: string,
  payload: {
    scope: MemoryScope
    contactId: string | null
    category: MemoryCategory
    content: string
    detail?: string | null
    status?: MemoryStatus
    confidence?: MemoryConfidence
    evidenceMessageIds?: string[]
  },
): Promise<MemoryEntry> {
  const data = await apiRequest<{ memory: MemoryEntry }>('/api/v1/memories', {
    method: 'POST',
    token,
    body: payload,
  })
  return data.memory
}

export async function patchMemory(
  token: string,
  memoryId: string,
  payload: Partial<{
    category: MemoryCategory
    content: string
    detail: string | null
    status: MemoryStatus
    confidence: MemoryConfidence
    evidenceMessageIds: string[]
  }>,
): Promise<MemoryEntry> {
  const data = await apiRequest<{ memory: MemoryEntry }>(`/api/v1/memories/${memoryId}`, {
    method: 'PATCH',
    token,
    body: payload,
  })
  return data.memory
}

export async function confirmMemory(token: string, memoryId: string): Promise<MemoryEntry> {
  const data = await apiRequest<{ memory: MemoryEntry }>(
    `/api/v1/memories/${memoryId}/confirm`,
    { method: 'POST', token, body: {} },
  )
  return data.memory
}

export async function deleteMemory(token: string, memoryId: string): Promise<void> {
  await apiRequest(`/api/v1/memories/${memoryId}`, { method: 'DELETE', token })
}

export async function reprofileMemories(
  token: string,
  contactId: string | null,
): Promise<void> {
  await apiRequest('/api/v1/memories/reprofile', {
    method: 'POST',
    token,
    body: { contactId },
  })
}

export async function fetchMemoryVersions(
  token: string,
  memoryId: string,
): Promise<MemoryVersion[]> {
  const data = await apiRequest<{ items: MemoryVersion[] }>(
    `/api/v1/memories/${memoryId}/versions`,
    { token },
  )
  return data.items
}
