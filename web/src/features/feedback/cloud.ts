import { apiRequest } from '@/lib/api-client'
import type {
  ContactFeedback,
  FeedbackExpectedMet,
  FeedbackKind,
} from '@/features/feedback/types'

export async function listFeedback(token: string, contactId: string): Promise<ContactFeedback[]> {
  const search = new URLSearchParams({ contactId })
  const data = await apiRequest<{ items: ContactFeedback[] }>(
    `/api/v1/feedback?${search.toString()}`,
    { token },
  )
  return data.items
}

export async function createFeedback(
  token: string,
  input: {
    contactId: string
    consultationId?: string | null
    stageId?: string | null
    kind: FeedbackKind
    adopted: boolean | null
    sentText: string
    reaction: string
    expectedMet: FeedbackExpectedMet | null
    effectivePoints: string
    aiMisjudgements: string
    laterUnderstanding: string
  },
): Promise<ContactFeedback> {
  const data = await apiRequest<{ item: ContactFeedback }>('/api/v1/feedback', {
    method: 'POST',
    token,
    body: input,
  })
  return data.item
}

export async function deleteFeedback(token: string, id: string): Promise<void> {
  await apiRequest(`/api/v1/feedback/${encodeURIComponent(id)}`, { method: 'DELETE', token })
}
