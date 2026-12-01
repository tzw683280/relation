/**
 * 人物表达风格档案：一个人通常怎样表达，而不是两个人如何互动。
 * 所有特征都必须能回到真实聊天消息；证据不足的内容单独标注，不做人格定性。
 */

export type StyleBasis = 'observed' | 'inferred'
export type StyleConfidence = 'high' | 'medium' | 'low'

export interface StyleTrait {
  text: string
  /** observed：聊天中可直接观察到；inferred：样本有限时的谨慎推测。 */
  basis: StyleBasis
  /** 出现频率或样本数量的文字描述，不展示虚构百分比。 */
  frequency: string
  /** 适用场景，例如「日常闲聊」「认真讨论」「情绪波动时」。 */
  scenario: string
  /** 代表性原始消息 ID。 */
  evidenceIds: string[]
  confidence: StyleConfidence
  /** 该特征最近一次被新证据更新的时间。 */
  updatedAt?: string
}

export interface StyleStability {
  /** 长期稳定特征。 */
  stable: string[]
  /** 只在特定情境下出现。 */
  situational: string[]
  /** 出现频率较高的特征。 */
  frequent: string[]
  /** 证据不足、暂不下结论。 */
  insufficient: string[]
}

export interface StyleProfile {
  version: 1
  summary: string
  /** 语言习惯：常用词、口头禅、句长、节奏、标点、表情使用。 */
  language: StyleTrait[]
  /** 沟通风格：日常表达、幽默、关心、情绪、主动开启话题、回应习惯。 */
  communication: StyleTrait[]
  stability: StyleStability
  unknown: string[]
  updatedAt: string
}

export interface StyleSource {
  /** 已确认参与风格分析的消息总数。 */
  analyzedMessages: number
  firstAt: number | null
  lastAt: number | null
  /** 累计批次数量。 */
  batches: number
  note: string
}

export interface ContactStyleRecord {
  id: string
  contactId: string
  contactName: string
  profile: StyleProfile
  source: StyleSource
  version: number
  provider: string | null
  model: string | null
  createdAt: string
  updatedAt: string
}

/** 旧版本地 Persona 档案迁移后的只读记录，不覆盖新版风格档案。 */
export interface LegacyStyleRecord {
  id: string
  contactName: string
  profile: Record<string, unknown>
  source: Record<string, unknown>
  legacyUpdatedAt: string | null
  importedAt: string
}

export interface StyleVersionRecord {
  version: number
  profile: StyleProfile
  source: StyleSource
  provider: string | null
  model: string | null
  createdAt: string
}

export const styleBasisLabels: Record<StyleBasis, string> = {
  observed: '观察',
  inferred: '推测',
}

export const styleConfidenceLabels: Record<StyleConfidence, string> = {
  high: '较可信',
  medium: '一般',
  low: '较低',
}

export function emptyStyleProfile(): StyleProfile {
  return {
    version: 1,
    summary: '',
    language: [],
    communication: [],
    stability: { stable: [], situational: [], frequent: [], insufficient: [] },
    unknown: [],
    updatedAt: new Date().toISOString(),
  }
}
