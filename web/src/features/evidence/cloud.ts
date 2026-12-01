import { apiRequest } from '@/lib/api-client'
import type { CloudMessage } from '@/features/import/cloud'

/** 证据回查：只返回当前用户拥有的消息，并明确列出缺失的 ID。 */
export interface EvidenceLookupResult {
  items: CloudMessage[]
  missingIds: string[]
}

export async function fetchMessagesByIds(
  token: string,
  ids: readonly string[],
): Promise<EvidenceLookupResult> {
  if (ids.length === 0) return { items: [], missingIds: [] }
  const unique = [...new Set(ids)].slice(0, 200)
  const search = new URLSearchParams({ ids: unique.join(',') })
  const data = await apiRequest<{ items: CloudMessage[]; missingIds?: string[] }>(
    `/api/v1/messages?${search.toString()}`,
    { token },
  )
  return { items: data.items, missingIds: data.missingIds ?? [] }
}
