import { apiRequest } from '@/lib/api-client'

/** 分析项目：同一份文件的多批分析（或多个文件）归属于同一个项目。 */
export interface AnalysisProject {
  id: string
  title: string
  contactId: string | null
  fileChecksum: string | null
  createdAt: string
  updatedAt: string
}

export async function listProjects(token: string, limit = 50): Promise<AnalysisProject[]> {
  const data = await apiRequest<{ items: AnalysisProject[] }>(
    `/api/v1/analysis/projects?limit=${Math.min(Math.max(limit, 1), 100)}`,
    { token },
  )
  return data.items
}

/** 带文件校验值时后端会复用同一项目，重复上传不会产生重复项目。 */
export async function createProject(
  token: string,
  input: { title: string; fileChecksum?: string | null; contactId?: string | null },
): Promise<{ item: AnalysisProject; created: boolean }> {
  return apiRequest<{ item: AnalysisProject; created: boolean }>('/api/v1/analysis/projects', {
    method: 'POST',
    token,
    body: input,
  })
}

export async function deleteProject(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/analysis/projects/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  })
}
