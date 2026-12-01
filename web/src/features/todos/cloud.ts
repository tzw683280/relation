import { apiRequest } from '@/lib/api-client'
import type { CloudMessage } from '@/features/import/cloud'
import type {
  ScanBatch,
  ScanCandidate,
  ScanCandidateInput,
  ScanCheckpoint,
  ScanEstimate,
  ScanRange,
  ScanTarget,
  Todo,
  TodoCategory,
  TodoCounts,
  TodoFilter,
  TodoStatus,
} from '@/features/todos/types'

/** 待办与扫描的 API 封装；所有请求都携带当前用户令牌，由后端按 user_id 隔离。 */

export async function loadTodoCounts(token: string): Promise<TodoCounts> {
  return apiRequest<TodoCounts>('/api/v1/todos/counts', { token })
}

export async function listTodos(
  token: string,
  params: { status?: TodoFilter; category?: TodoCategory; contactId?: string } = {},
): Promise<Todo[]> {
  const search = new URLSearchParams()
  if (params.status && params.status !== 'all') search.set('status', params.status)
  if (params.category) search.set('category', params.category)
  if (params.contactId) search.set('contactId', params.contactId)
  search.set('limit', '500')
  const data = await apiRequest<{ items: Todo[] }>(`/api/v1/todos?${search.toString()}`, { token })
  return data.items
}

export async function createTodo(
  token: string,
  input: {
    title: string
    description?: string
    dueAt?: string | null
    category?: TodoCategory
    note?: string | null
  },
): Promise<Todo> {
  const data = await apiRequest<{ item: Todo }>('/api/v1/todos', {
    method: 'POST',
    token,
    body: input,
  })
  return data.item
}

export async function updateTodo(
  token: string,
  id: string,
  patch: {
    title?: string
    description?: string
    dueAt?: string | null
    category?: TodoCategory
    note?: string | null
    status?: TodoStatus
  },
): Promise<Todo> {
  const data = await apiRequest<{ item: Todo }>(`/api/v1/todos/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    token,
    body: patch,
  })
  return data.item
}

export async function deleteTodo(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/todos/${encodeURIComponent(id)}`, { method: 'DELETE', token })
}

export async function listScanTargets(token: string): Promise<ScanTarget[]> {
  const data = await apiRequest<{ items: ScanTarget[] }>('/api/v1/todos/targets', { token })
  return data.items
}

export async function estimateScan(
  token: string,
  input: { targets: Array<{ conversationId: string }>; range: ScanRange },
): Promise<ScanEstimate> {
  return apiRequest<ScanEstimate>('/api/v1/todos/scan/estimate', {
    method: 'POST',
    token,
    body: input,
  })
}

export async function createScanBatch(
  token: string,
  input: {
    targets: Array<{
      conversationId: string
      contactId: string | null
      name: string
      kind: 'group' | 'direct'
      messageCount: number
    }>
    range: ScanRange
    provider: string | null
    model: string | null
    messageCount: number
  },
): Promise<ScanBatch> {
  const data = await apiRequest<{ item: ScanBatch }>('/api/v1/todos/scans', {
    method: 'POST',
    token,
    body: input,
  })
  return data.item
}

export async function updateScanBatch(
  token: string,
  id: string,
  patch: {
    status: 'running' | 'paused' | 'stopped' | 'completed' | 'failed' | 'cancelled'
    error?: string | null
    candidateCount?: number
    checkpoint?: ScanCheckpoint
  },
): Promise<ScanBatch> {
  const data = await apiRequest<{ item: ScanBatch }>(
    `/api/v1/todos/scans/${encodeURIComponent(id)}`,
    { method: 'PATCH', token, body: patch },
  )
  return data.item
}

export async function saveScanCandidates(
  token: string,
  scanId: string,
  items: ScanCandidateInput[],
): Promise<{ inserted: number; duplicates: number; skipped: number }> {
  return apiRequest<{ inserted: number; duplicates: number; skipped: number }>(
    `/api/v1/todos/scans/${encodeURIComponent(scanId)}/candidates`,
    { method: 'POST', token, body: { items } },
  )
}

export async function listScanBatches(token: string, limit = 30): Promise<ScanBatch[]> {
  const data = await apiRequest<{ items: ScanBatch[] }>(
    `/api/v1/todos/scans?limit=${encodeURIComponent(String(limit))}`,
    { token },
  )
  return data.items
}

export async function listPendingCandidates(token: string): Promise<ScanCandidate[]> {
  const data = await apiRequest<{ items: ScanCandidate[] }>('/api/v1/todos/candidates?status=pending', {
    token,
  })
  return data.items
}

export async function ignoreCandidate(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/todos/candidates/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    token,
    body: { status: 'ignored' },
  })
}

export async function acceptCandidates(
  token: string,
  items: Array<{
    candidateId: string
    title?: string
    description?: string
    dueAt?: string | null
    category?: TodoCategory
    note?: string | null
  }>,
): Promise<{
  accepted: Array<{ candidateId: string; todoId: string; existing: boolean }>
  skipped: Array<{ candidateId: string; reason: string }>
}> {
  return apiRequest<{
    accepted: Array<{ candidateId: string; todoId: string; existing: boolean }>
    skipped: Array<{ candidateId: string; reason: string }>
  }>('/api/v1/todos/candidates/accept', {
    method: 'POST',
    token,
    body: { items },
  })
}

/** 证据回查：沿用现有消息接口，只返回当前用户真实拥有的消息。 */
export async function loadEvidenceMessages(
  token: string,
  ids: string[],
): Promise<{ items: CloudMessage[]; missingIds: string[] }> {
  const unique = [...new Set(ids)].slice(0, 200)
  if (unique.length === 0) return { items: [], missingIds: [] }
  const data = await apiRequest<{ items: CloudMessage[]; missingIds: string[] }>(
    `/api/v1/messages?ids=${unique.map(encodeURIComponent).join(',')}`,
    { token },
  )
  return { items: data.items, missingIds: data.missingIds ?? [] }
}
