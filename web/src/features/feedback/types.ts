/** 用户现实沟通反馈的数据结构。source 固定为 user，代表用户主观提供，不是聊天记录事实。 */

export type FeedbackKind = 'advisor_outcome' | 'correction' | 'note'
export type FeedbackExpectedMet = 'achieved' | 'partial' | 'not_achieved' | 'unknown'

export interface ContactFeedback {
  id: string
  source: 'user'
  contactId: string
  consultationId: string | null
  stageId: string | null
  kind: FeedbackKind
  adopted: boolean | null
  sentText: string
  reaction: string
  expectedMet: FeedbackExpectedMet | null
  effectivePoints: string
  aiMisjudgements: string
  laterUnderstanding: string
  createdAt: string
}

export const feedbackKindLabels: Record<FeedbackKind, string> = {
  advisor_outcome: '顾问建议的实际结果',
  correction: '对 AI 判断的修正',
  note: '其他补充',
}

export const expectedMetLabels: Record<FeedbackExpectedMet, string> = {
  achieved: '达到预期',
  partial: '部分达到',
  not_achieved: '没有达到',
  unknown: '还不确定',
}
