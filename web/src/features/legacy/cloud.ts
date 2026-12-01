import { apiRequest } from '@/lib/api-client'

import type { LegacyAdvisorSession, LegacyPersonaProfile } from './detect'

/**
 * 旧本地数据迁移云端。
 * 只有用户在迁移对话框中明确勾选并确认后才会调用；
 * 本机原始记录不会因为调用成功而被删除。
 */

export interface LegacyImportResultItem {
  legacyId: string
  status: 'imported' | 'existing' | 'skipped_unlinked' | 'unsupported' | 'failed'
  targetId: string | null
  contactId: string | null
  reason: string
}

export interface LegacyImportResponse {
  items: LegacyImportResultItem[]
  imported: number
  existing: number
  failed: number
}

export interface LegacyImportCounts {
  summary: Record<string, Record<string, number>>
}

function toIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString()
}

export async function importLegacyPersonaStyles(
  token: string,
  items: Array<{ record: LegacyPersonaProfile; contactId: string }>,
): Promise<LegacyImportResponse> {
  return apiRequest<LegacyImportResponse>('/api/v1/legacy-imports/persona-styles', {
    method: 'POST',
    token,
    body: {
      items: items.map(({ record, contactId }) => ({
        legacyId: record.legacyId,
        contactId,
        contactName: record.contactName,
        profile: record.profile,
        source: record.source,
        legacyUpdatedAt: toIso(record.legacyUpdatedAt),
      })),
    },
  })
}

export async function importLegacyAdvisorHistory(
  token: string,
  items: Array<{ record: LegacyAdvisorSession; contactId: string | null }>,
): Promise<LegacyImportResponse> {
  return apiRequest<LegacyImportResponse>('/api/v1/legacy-imports/advisor-history', {
    method: 'POST',
    token,
    body: {
      items: items.map(({ record, contactId }) => ({
        legacyId: record.legacyId,
        contactId,
        contactName: record.contactName,
        reportId: record.reportId,
        contextKind: record.contextKind,
        problem: record.problem,
        otherMessage: record.otherMessage,
        intent: record.intent,
        messages: record.messages,
        feedback: record.feedback,
        createdAt: toIso(record.createdAt),
        updatedAt: toIso(record.updatedAt),
      })),
    },
  })
}

export async function loadLegacyImportCounts(token: string): Promise<LegacyImportCounts> {
  return apiRequest<LegacyImportCounts>('/api/v1/legacy-imports/status', { token })
}
