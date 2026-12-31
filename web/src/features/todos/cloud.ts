import { apiRequest } from '@/lib/api-client'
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

export async function loadTodoCounts(
  token: string,
  platform?: 'wechat' | 'qq',
  contactId?: string,
  view?: string,
): Promise<TodoCounts> {
  const search = new URLSearchParams()
  if (view) search.set('view', view)
  if (contactId) search.set('contactId', contactId)
  if (platform) search.set('platform', platform)
  const query = search.toString()
  return apiRequest<TodoCounts>(`/api/v1/todos/counts${query ? `?${query}` : ''}`, { token })
}

async function allPages<T extends { id: string }>(
  token: string,
  path: string,
  search: URLSearchParams,
) {
  const rows: T[] = []
  search.set('limit', '500')
  for (;;) {
    search.set('offset', String(rows.length))
    const { items } = await apiRequest<{ items: T[] }>(`${path}?${search}`, { token })
    if (rows.length && items.length && items[0]?.id === rows[0]?.id)
      throw new Error('分页数据异常，请重新启动本机服务后刷新。')
    rows.push(...items)
    if (items.length < 500) return rows
  }
}

export async function listTodos(
  token: string,
  params: {
    status?: TodoFilter
    category?: TodoCategory
    contactId?: string
    platform?: 'wechat' | 'qq'
    view?: string
  } = {},
): Promise<Todo[]> {
  const search = new URLSearchParams()
  if (params.status && params.status !== 'all') search.set('status', params.status)
  if (params.category) search.set('category', params.category)
  if (params.contactId) search.set('contactId', params.contactId)
  if (params.platform) search.set('platform', params.platform)
  if (params.view) search.set('view', params.view)
  return allPages<Todo>(token, '/api/v1/todos', search)
}

export async function createTodo(
  token: string,
  input: {
    contactId?: string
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

export async function listScanTargets(
  token: string,
  platform?: 'wechat' | 'qq',
  contactId?: string,
  view?: string,
): Promise<ScanTarget[]> {
  const search = new URLSearchParams()
  if (view) search.set('view', view)
  if (contactId) search.set('contactId', contactId)
  if (platform) search.set('platform', platform)
  const query = search.toString()
  const data = await apiRequest<{ items: ScanTarget[] }>(
    `/api/v1/todos/targets${query ? `?${query}` : ''}`,
    { token },
  )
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

export async function listScanBatches(
  token: string,
  limit = 30,
  contactId?: string,
  platform?: 'wechat' | 'qq',
  view?: string,
): Promise<ScanBatch[]> {
  const search = new URLSearchParams({ limit: String(limit) })
  if (contactId) search.set('contactId', contactId)
  if (platform) search.set('platform', platform)
  if (view) search.set('view', view)
  const data = await apiRequest<{ items: ScanBatch[] }>(
    '/api/v1/todos/scans?' + search.toString(),
    { token },
  )
  return data.items
}

export async function listPendingCandidates(
  token: string,
  platform?: 'wechat' | 'qq',
  contactId?: string,
  view?: string,
): Promise<ScanCandidate[]> {
  const search = new URLSearchParams({ status: 'pending' })
  if (view) search.set('view', view)
  if (contactId) search.set('contactId', contactId)
  if (platform) search.set('platform', platform)
  return allPages<ScanCandidate>(token, '/api/v1/todos/candidates', search)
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
