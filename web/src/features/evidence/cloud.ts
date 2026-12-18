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
  contactId?: string | null,
  conversationId?: string | null,
): Promise<EvidenceLookupResult> {
  if (ids.length === 0) return { items: [], missingIds: [] }
  const all = [...new Set(ids)]
  const unique = all.filter((id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
  if (!unique.length) return { items: [], missingIds: all }
  if (unique.length > 150) {
    const result: EvidenceLookupResult = {
      items: [],
      missingIds: all.filter((id) => !unique.includes(id)),
    }
    for (let i = 0; i < unique.length; i += 150) {
      const part = await fetchMessagesByIds(
        token,
        unique.slice(i, i + 150),
        contactId,
        conversationId,
      )
      result.items.push(...part.items)
      result.missingIds.push(...part.missingIds)
    }
    result.items.sort((a, b) => a.sentAt.localeCompare(b.sentAt))
    return result
  }
  const search = new URLSearchParams({ ids: unique.join(',') })
  if (contactId) search.set('contactId', contactId)
  if (conversationId) search.set('conversationId', conversationId)
  const data = await apiRequest<{ items: CloudMessage[]; missingIds?: string[] }>(
    `/api/v1/messages?${search.toString()}`,
    { token },
  )
  const items = data.items.filter(
    (item) =>
      (!contactId || item.contactId === contactId) &&
      (!conversationId || item.conversationId === conversationId),
  )
  const found = new Set(items.map((m) => m.id))
  return { items, missingIds: all.filter((id) => !found.has(id)) }
}
