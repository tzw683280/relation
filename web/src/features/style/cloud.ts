import { apiRequest } from '@/lib/api-client'
import type {
  ContactStyleRecord,
  LegacyStyleRecord,
  StyleProfile,
  StyleSource,
  StyleVersionRecord,
} from '@/features/style/types'

/** 人物表达风格档案的云端读写：刷新、重新登录或换浏览器后仍可恢复。 */

export async function loadStyle(
  token: string,
  contactId: string,
): Promise<{
  item: ContactStyleRecord | null
  versions: StyleVersionRecord[]
  coveredCount: number
  legacyProfiles: LegacyStyleRecord[]
}> {
  const search = new URLSearchParams({ contactId })
  const data = await apiRequest<{
    item: ContactStyleRecord | null
    versions: StyleVersionRecord[]
    coveredCount: number
    legacyProfiles?: LegacyStyleRecord[]
  }>(`/api/v1/styles?${search.toString()}`, { token })
  return { ...data, legacyProfiles: data.legacyProfiles ?? [] }
}

export async function loadStyleCoverage(token: string, contactId: string): Promise<string[]> {
  const data = await apiRequest<{ messageIds: string[] }>(
    `/api/v1/styles/${encodeURIComponent(contactId)}/coverage`,
    { token },
  )
  return data.messageIds
}

/**
 * 保存一次风格分析结果：档案、版本快照与本次覆盖消息在同一事务内写入。
 * 只有保存成功后，本批消息才算真正参与过风格分析。
 */
export async function saveStyle(
  token: string,
  contactId: string,
  input: {
    contactName: string
    profile: StyleProfile
    source: StyleSource
    provider: string | null
    model: string | null
    coveredMessageIds: string[]
  },
): Promise<{ item: ContactStyleRecord; covered: number }> {
  return apiRequest<{ item: ContactStyleRecord; covered: number }>(
    `/api/v1/styles/${encodeURIComponent(contactId)}`,
    { method: 'PUT', token, body: input },
  )
}
