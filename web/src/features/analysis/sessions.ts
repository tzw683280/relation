import { apiRequest } from '@/lib/api-client'
import type {
  AnalysisMemoryEntry,
  AnalysisRequestLog,
  AnalysisSourceMessage,
  CloudReportContent,
} from '@/features/analysis/cloud-analysis'
import type { CompletionDiagnostics } from '@/features/analysis/provider'

/**
 * 关系分析会话的云端存取。
 * 进度、上下文记忆与请求记录都存在服务端，刷新或重新登录后可以继续，
 * 不依赖浏览器临时状态。
 */

/** synthesizing / saving 会持久化；刷新后仍停留在这些状态即表示上次请求被中断。 */
export type SessionStatus =
  | 'ready'
  | 'reading'
  | 'synthesizing'
  | 'saving'
  | 'paused'
  | 'stopped'
  | 'failed'
  | 'completed'

export interface AnalysisLastError {
  stage: string
  kind: string
  title: string
  detail: string
  snippet?: string
  diagnostics?: CompletionDiagnostics | null
}

export interface AnalysisSession {
  id: string
  source: 'contact' | 'file'
  contactId: string | null
  conversationId: string | null
  /** 所属分析项目；同一文件的多批分析共用。 */
  projectId: string | null
  batchIndex: number | null
  batchTotal: number | null
  fileName: string | null
  fileChecksum: string | null
  /** 该批次在原文件中的消息范围（含起、不含止）。 */
  rangeFrom: number | null
  rangeTo: number | null
  rangeFirstAt: number | null
  rangeLastAt: number | null
  title: string
  fingerprint: string
  contactName: string | null
  conversationTitle: string | null
  isGroup: boolean
  messages?: AnalysisSourceMessage[] | null
  messageTotal: number
  messageChars: number
  cursor: number
  memory: AnalysisMemoryEntry[]
  status: SessionStatus
  provider: string | null
  model: string | null
  requests: AnalysisRequestLog[]
  lastError: AnalysisLastError | null
  reportId: string | null
  /** 已生成但尚未写入报告表的草稿；仅 GET 单个任务时返回。 */
  reportDraft?: CloudReportContent | null
  createdAt: string
  updatedAt: string
}

export interface CreateSessionInput {
  source: 'contact' | 'file'
  contactId?: string | null
  conversationId?: string | null
  projectId?: string | null
  batchIndex?: number | null
  batchTotal?: number | null
  fileName?: string | null
  fileChecksum?: string | null
  rangeFrom?: number | null
  rangeTo?: number | null
  rangeFirstAt?: number | null
  rangeLastAt?: number | null
  title: string
  fingerprint: string
  contactName?: string | null
  conversationTitle?: string | null
  isGroup?: boolean
  messages?: AnalysisSourceMessage[] | null
  messageTotal: number
  messageChars: number
  provider?: string | null
  model?: string | null
}

export interface UpdateSessionInput {
  cursor?: number
  memory?: AnalysisMemoryEntry[]
  status?: SessionStatus
  provider?: string | null
  model?: string | null
  requests?: AnalysisRequestLog[]
  lastError?: AnalysisLastError | null
  reportId?: string | null
  reportDraft?: CloudReportContent | null
  messageTotal?: number
  messageChars?: number
  /** 真正发送给模型的消息 ID；服务端与已有记录做并集。 */
  analyzedMessageIds?: string[]
}

export async function listSessions(
  token: string,
  options: { contactId?: string; projectId?: string; fileChecksum?: string; limit?: number } = {},
): Promise<AnalysisSession[]> {
  const search = new URLSearchParams({ limit: String(options.limit ?? 30) })
  if (options.contactId) search.set('contactId', options.contactId)
  if (options.projectId) search.set('projectId', options.projectId)
  if (options.fileChecksum) search.set('fileChecksum', options.fileChecksum)
  const data = await apiRequest<{ items: AnalysisSession[] }>(
    `/api/v1/analysis/sessions?${search.toString()}`,
    { token },
  )
  return data.items
}

export async function createSession(
  token: string,
  input: CreateSessionInput,
): Promise<{ item: AnalysisSession; created: boolean }> {
  return apiRequest<{ item: AnalysisSession; created: boolean }>('/api/v1/analysis/sessions', {
    method: 'POST',
    token,
    body: input,
  })
}

export async function getSession(token: string, id: string): Promise<AnalysisSession> {
  const data = await apiRequest<{ item: AnalysisSession }>(
    `/api/v1/analysis/sessions/${encodeURIComponent(id)}`,
    { token },
  )
  return data.item
}

export async function updateSession(
  token: string,
  id: string,
  patch: UpdateSessionInput,
): Promise<AnalysisSession> {
  const data = await apiRequest<{ item: AnalysisSession }>(
    `/api/v1/analysis/sessions/${encodeURIComponent(id)}`,
    { method: 'PATCH', token, body: patch },
  )
  return data.item
}

export async function deleteSession(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/analysis/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  })
}
