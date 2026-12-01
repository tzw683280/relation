import type { CloudReportContent } from '@/features/analysis/cloud-analysis'

/** 沟通顾问的会话与消息结构；历史保存在本机加密库，不上传业务服务器。 */

export type AdvisorReplyStyle = 'natural' | 'gentle' | 'direct' | 'tactful'

export const advisorStyleLabels: Record<AdvisorReplyStyle, string> = {
  natural: '自然真诚',
  gentle: '温和体贴',
  direct: '坦诚直接',
  tactful: '委婉表达',
}

export interface AdvisorReply {
  style: AdvisorReplyStyle
  text: string
}

export interface AdvisorAnalysis {
  goal: string
  situation: string
  gap: string
  impact: string
  risks: string[]
  nextSteps: string[]
  uncertainty: string[]
}

export type AdvisorMessageRole = 'user' | 'assistant'

export interface AdvisorMessage {
  id: string
  role: AdvisorMessageRole
  at: number
  /** 用户输入或助手文字回应。 */
  text: string
  /** 首次分析结果；追问时通常为空。 */
  analysis?: AdvisorAnalysis | null
  /** 可复制的回复建议。 */
  replies?: AdvisorReply[]
}

export interface AdvisorFeedback {
  helpful: boolean | null
  resolved: boolean | null
  reaction: string
  note: string
}

export type AdvisorContextKind = 'report' | 'archive' | 'none'

export interface AdvisorSession {
  id: string
  /** 所属账号；本机历史按账号隔离展示。 */
  userId: string
  /** 本次咨询使用的关系背景类型。 */
  contextKind: AdvisorContextKind
  reportId: string | null
  reportTitle: string | null
  contactId: string | null
  contactName: string | null
  reportCreatedAt: string | null
  /** 使用长期关系档案时，保存当时的结构化摘要，追问时无需重新读取。 */
  archiveDigest?: string
  /** 首次问题，作为历史标题。 */
  problem: string
  /** 首次补充：对方刚发来的消息。 */
  otherMessage: string
  /** 首次补充：用户真正想表达的意思。 */
  intent: string
  createdAt: number
  updatedAt: number
  messages: AdvisorMessage[]
  feedback: AdvisorFeedback
}

export interface AdvisorReportOption {
  id: string
  title: string
  contactId: string | null
  contactName: string
  createdAt: string
  status: string
  content: CloudReportContent
}
