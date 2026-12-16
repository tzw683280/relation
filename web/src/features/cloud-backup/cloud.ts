import { apiRequest } from '@/lib/api-client'
import type { CloudBackupData } from '@/features/cloud-backup/file'

/**
 * 全量数据导出/恢复 API。
 *
 * 备份文件在浏览器内用独立密码加密，密码不上传；本地优先模式下数据来自本机数据库。
 */

export interface HealthInfo {
  localMode: boolean
  service: string
  db: string
}

export async function fetchHealth(): Promise<HealthInfo> {
  const data = await apiRequest<{ localMode: boolean; service: string; db: string }>('/health')
  return { localMode: data.localMode === true, service: data.service, db: data.db }
}

export async function exportCloudData(
  token: string,
  includeMedia = false,
): Promise<CloudBackupData> {
  return apiRequest<CloudBackupData>(
    `/api/v1/backup/export${includeMedia ? '?includeMedia=1' : ''}`,
    { token },
  )
}

export interface RestoreResult {
  mode: 'merge'
  restored: Record<string, number>
  totalRecords: number
  counts: Record<string, number> | null
  safetySnapshot: string | null
}

export async function restoreCloudData(
  token: string,
  data: CloudBackupData,
  allowAccountRebind = false,
): Promise<RestoreResult> {
  return apiRequest<RestoreResult>('/api/v1/backup/restore', {
    method: 'POST',
    token,
    body: {
      schemaVersion: data.schemaVersion,
      accountId: data.accountId,
      allowAccountRebind,
      tables: data.tables,
    },
  })
}

/** 删除当前用户在本机的全部业务数据；保留 API Key（从不在业务数据库中）。 */
export async function deleteCloudData(
  token: string,
): Promise<{ deleted: Record<string, number>; totalRecords: number }> {
  return apiRequest<{ deleted: Record<string, number>; totalRecords: number }>(
    '/api/v1/backup/data',
    {
      method: 'DELETE',
      token,
      body: { confirm: '删除全部本机数据' },
    },
  )
}
