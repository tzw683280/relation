import { apiRequest } from '@/lib/api-client'

export interface CloudReport {
  id: string
  contactId: string | null
  conversationId: string | null
  projectId: string | null
  title: string
  content: unknown
  modelProvider: string | null
  modelName: string | null
  status: string
  reportKind: 'single' | 'integrated'
  sourceReportIds: string[] | null
  createdAt: string
  updatedAt: string
}

/** 读取当前登录用户云端保存的关系分析报告；content 为当时保存的完整报告。 */
export async function listReports(token: string, limit = 200, projectId?: string): Promise<CloudReport[]> {
  const search = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 500)) })
  if (projectId) search.set('projectId', projectId)
  const data = await apiRequest<{ items: CloudReport[] }>(
    `/api/v1/reports?${search.toString()}`,
    { token },
  )
  return data.items
}

export interface SaveReportInput {
  projectId?: string | null
  contactId?: string | null
  conversationId?: string | null
  title: string
  content: unknown
  modelProvider?: string | null
  modelName?: string | null
  reportKind?: 'single' | 'integrated'
  sourceReportIds?: string[] | null
}

/** 保存整合报告；原始批次报告保持独立，不会被删除或覆盖。 */
export async function saveReport(token: string, input: SaveReportInput): Promise<CloudReport> {
  const data = await apiRequest<{ item: CloudReport }>('/api/v1/reports', {
    method: 'POST',
    token,
    body: { status: 'completed', ...input },
  })
  return data.item
}
