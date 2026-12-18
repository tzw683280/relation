import { apiRequest } from '@/lib/api-client'
import type {
  AdvisorAnalysis,
  AdvisorContextKind,
  AdvisorFeedback,
  AdvisorMessage,
  AdvisorReply,
  AdvisorSession,
} from '@/features/advisor/types'

/**
 * 旧版沟通顾问的咨询历史，按用户和联系人读取。
 * - 关联用户与联系人，刷新、重新登录或换浏览器后可以恢复；
 * - 只保存问题、AI 建议与用户反馈，不保存完整聊天记录；
 * - 按账号隔离，不能读取或覆盖他人的咨询。
 */

interface ServerConsultation {
  id: string
  contactId: string | null
  reportId: string | null
  contextKind: AdvisorContextKind
  reportTitle: string | null
  contactName: string | null
  reportCreatedAt: string | null
  title: string
  problem: string
  otherMessage: string
  intent: string
  messages: Array<Record<string, unknown>>
  feedback: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function normalizeFeedback(value: Record<string, unknown>): AdvisorFeedback {
  return {
    helpful: typeof value.helpful === 'boolean' ? value.helpful : null,
    resolved: typeof value.resolved === 'boolean' ? value.resolved : null,
    reaction: asString(value.reaction),
    note: asString(value.note),
  }
}

function normalizeMessage(value: Record<string, unknown>): AdvisorMessage | null {
  if (value.role !== 'user' && value.role !== 'assistant') return null
  const id = asString(value.id)
  if (!id) return null
  return {
    id,
    role: value.role,
    at: typeof value.at === 'number' ? value.at : new Date().getTime(),
    text: asString(value.text),
    analysis: (value.analysis ?? null) as AdvisorAnalysis | null,
    replies: (Array.isArray(value.replies) ? value.replies : []) as AdvisorReply[],
  }
}

function toSession(item: ServerConsultation, userId: string): AdvisorSession {
  return {
    id: item.id,
    userId,
    contextKind: item.contextKind ?? (item.reportId ? 'report' : 'none'),
    reportId: item.reportId,
    reportTitle: item.reportTitle,
    contactId: item.contactId,
    contactName: item.contactName,
    reportCreatedAt: item.reportCreatedAt,
    problem: item.problem,
    otherMessage: item.otherMessage ?? '',
    intent: item.intent ?? '',
    createdAt: new Date(item.createdAt).getTime(),
    updatedAt: new Date(item.updatedAt).getTime(),
    messages: (item.messages ?? [])
      .map((message) => normalizeMessage(message))
      .filter((message): message is AdvisorMessage => message !== null),
    feedback: normalizeFeedback(item.feedback ?? {}),
  }
}

export async function listAdvisorSessions(
  token: string,
  userId: string,
  contactId: string,
): Promise<AdvisorSession[]> {
  const search = new URLSearchParams()
  if (!contactId) throw new Error('缺少联系人。')
  search.set('contactId', contactId)
  const query = search.toString()
  const data = await apiRequest<{ items: ServerConsultation[] }>(
    `/api/v1/advisor${query ? `?${query}` : ''}`,
    { token },
  )
  return data.items
    .filter((item) => item.contactId === contactId)
    .map((item) => toSession(item, userId))
}

export async function getAdvisorSession(
  token: string,
  userId: string,
  id: string,
  contactId: string,
): Promise<AdvisorSession | null> {
  if (!contactId) throw new Error('缺少联系人。')
  const data = await apiRequest<{ item: ServerConsultation }>(
    `/api/v1/advisor/${encodeURIComponent(id)}?contactId=${encodeURIComponent(contactId)}`,
    { token },
  )
  if (data.item.contactId !== contactId) throw new Error('咨询记录与联系人不匹配。')
  return toSession(data.item, userId)
}

export async function saveAdvisorSession(
  token: string,
  session: AdvisorSession,
): Promise<AdvisorSession> {
  if (!session.contactId) throw new Error('缺少联系人。')
  const data = await apiRequest<{ item: ServerConsultation }>(
    `/api/v1/advisor/${encodeURIComponent(session.id)}`,
    {
      method: 'PUT',
      token,
      body: {
        contactId: session.contactId,
        reportId: session.reportId,
        contextKind: session.contextKind,
        reportTitle: session.reportTitle,
        contactName: session.contactName,
        reportCreatedAt: session.reportCreatedAt,
        title: session.problem.slice(0, 120) || '沟通咨询',
        problem: session.problem,
        otherMessage: session.otherMessage,
        intent: session.intent,
        messages: session.messages,
        feedback: session.feedback,
        createdAt: new Date(session.createdAt).toISOString(),
      },
    },
  )
  if (data.item.contactId !== session.contactId) throw new Error('咨询记录与联系人不匹配。')
  return toSession(data.item, session.userId)
}

export async function deleteAdvisorSession(
  token: string,
  id: string,
  contactId: string,
): Promise<void> {
  if (!contactId) throw new Error('缺少联系人。')
  await apiRequest(
    `/api/v1/advisor/${encodeURIComponent(id)}?contactId=${encodeURIComponent(contactId)}`,
    { method: 'DELETE', token },
  )
}
