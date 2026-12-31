import { retryLocal } from '@/lib/retry'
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
export async function listReports(
  token: string,
  limit = 200,
  projectId?: string,
  platform?: 'wechat' | 'qq',
  contactId?: string,
  view?: string,
): Promise<CloudReport[]> {
  return (await reportPage(token, limit, projectId, platform, contactId, 0, view)).items
}

export async function reportPage(
  token: string,
  limit: number,
  projectId?: string,
  platform?: 'wechat' | 'qq',
  contactId?: string,
  offset = 0,
  view?: string,
  reportId?: string,
) {
  const search = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 500)) })
  if (view) search.set('view', view)
  if (reportId) search.set('reportId', reportId)
  if (offset) search.set('offset', String(offset))
  if (projectId) search.set('projectId', projectId)
  if (platform) search.set('platform', platform)
  if (contactId) search.set('contactId', contactId)
  const data = await apiRequest<{ items: CloudReport[]; total?: number; scoped?: boolean }>(
    `/api/v1/reports?${search.toString()}`,
    { token },
  )
  if (view && !data.scoped) throw new Error('请重启本机 API 以启用账号隔离')
  return data
}

/** 只删除这一份报告；联系人、聊天记录与其他报告保持不变。 */
export async function deleteReport(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/reports/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  })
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
  const operationId = input.reportKind === 'integrated' ? crypto.randomUUID() : undefined
  const save = () =>
    apiRequest<{ item: CloudReport }>('/api/v1/reports', {
      method: 'POST',
      token,
      body: { status: 'completed', ...input, operationId },
    })
  const data = await (operationId ? retryLocal(save) : save())
  return data.item
}
