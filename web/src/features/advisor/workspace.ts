import { apiRequest } from '@/lib/api-client'

export const categories = {
  background: '人物背景',
  need: '用户需求',
  attitude: '感情与态度',
  communication: '相处方式',
  recent: '近期对话',
} as const
export const operations = {
  add: '新增',
  supplement: '补充',
  changed: '发生变化',
  refuted: '已被否定',
  conflict: '存在分歧',
  continued: '持续有效',
} as const
export type Change = { operation?: keyof typeof operations; target?: string | null }
export type MemoryCategory = keyof typeof categories
export const certainties = {
  user_fact: '用户确认',
  user_feeling: '用户感受',
  self_report: '用户自述',
  report_fact: '报告中的事实',
  inference: '推断或待核实',
  advice: '顾问建议',
} as const
export type Certainty = keyof typeof certainties
export type EditableCertainty = 'user_fact' | 'user_feeling' | 'inference'

export interface MemoryEntry {
  id: string
  category: MemoryCategory
  certainty: Certainty
  text: string
  source: 'report' | 'user' | 'advisor'
  operation?: keyof typeof operations
  status?: 'current' | 'changed' | 'refuted' | 'conflict'
  previousId?: string
  reportTitle?: string
  updatedAt?: number
  at: number
}

export interface AdvisorChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  at: number
  turnId: string
  feedback?: { helpful: boolean; note: string }
}

export interface AdvisorWorkspace {
  contactId: string
  identity: { name: string; platform: string }
  initializedAt: number | null
  chatId: string
  chats: Array<{ id: string; title: string; at: number | null }>
  summary: string[]
  digest: string
  refreshDigest: boolean
  revision: string | null
  report: {
    id: string | null
    title: string
    origin: 'saved' | 'upload'
    brief: string
    period?: string
  } | null
  entries: MemoryEntry[]
  messages: AdvisorChatMessage[]
  recap: string
  recapBatch: Pick<AdvisorChatMessage, 'role' | 'text'>[]
  before: number | null
  contextAfter: number
}

export interface MemoryProposal extends Change {
  category: Exclude<MemoryCategory, 'background'>
  kind: 'self_report' | 'user_feeling' | 'inference'
  quote: string
  text: string
}

export type ReportSource =
  | { kind: 'report'; reportId: string }
  | { kind: 'upload'; title: string; format: 'json' | 'text'; content: string }
  | { kind: 'current' }
export type PreparedReport = {
  contactId: string
  revision: string | null
  report: NonNullable<AdvisorWorkspace['report']>
  material: Array<{ text: string; fact: boolean }>
  fingerprint: string
}
export type AdvisorAction =
  | {
      kind: 'merge'
      source: ReportSource
      fingerprint: string
      brief: string
      findings: Array<
        Change & {
          category: MemoryCategory
          text: string
          reference: number
          certainty: 'report_fact' | 'inference'
        }
      >
    }
  | { kind: 'newChat' }
  | { kind: 'openChat'; chatId: string }
  | {
      kind: 'turn'
      chatId: string
      id: string
      question: string
      answer: string
      proposals: MemoryProposal[]
      recap?: string
      digest?: string
    }
  | { kind: 'feedback'; id: string; turnId: string; helpful: boolean; note: string }
  | {
      kind: 'memory'
      id?: string
      category: MemoryCategory
      certainty: EditableCertainty
      text: string
    }
  | { kind: 'delete'; id: string }
  | { kind: 'clear' }

function pathFor(contactId: string) {
  if (!contactId) throw new Error('请先选择联系人。')
  return `/api/v1/advisor/workspace/${encodeURIComponent(contactId)}`
}

export function checkContact<T extends { contactId: string }>(item: T, contactId: string): T {
  if (!contactId || item.contactId !== contactId) throw new Error('联系人已切换，请重新载入。')
  return item
}

export type AdvisorReportOption = { id: string; title: string; createdAt: string }

export async function listAdvisorReports(token: string, contactId: string) {
  const result = await apiRequest<{ contactId: string; items: AdvisorReportOption[] }>(
    `${pathFor(contactId)}/reports`,
    { token },
  )
  return checkContact(result, contactId).items
}

export async function prepareAdvisorReport(
  token: string,
  contactId: string,
  revision: string | null,
  source: ReportSource,
) {
  const result = await apiRequest<PreparedReport>(`${pathFor(contactId)}/prepare`, {
    method: 'POST',
    token,
    body: { contactId, revision, source },
  })
  return checkContact(result, contactId)
}

export async function getAdvisorWorkspace(
  token: string,
  contactId: string,
  before?: number,
): Promise<AdvisorWorkspace> {
  const data = await apiRequest<{ item: AdvisorWorkspace }>(
    `${pathFor(contactId)}${before === undefined ? '' : `?before=${before}`}`,
    { token },
  )
  return checkContact(data.item, contactId)
}

export async function updateAdvisorWorkspace(
  token: string,
  contactId: string,
  revision: string | null,
  action: AdvisorAction,
): Promise<AdvisorWorkspace> {
  const data = await apiRequest<{ item: AdvisorWorkspace }>(pathFor(contactId), {
    method: 'POST',
    token,
    body: { contactId, revision, action },
  })
  return checkContact(data.item, contactId)
}
