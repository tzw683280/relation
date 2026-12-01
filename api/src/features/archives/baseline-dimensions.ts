/**
 * 初始基线的逐维度证据。
 *
 * 只读取已经保存的报告结构与证据 ID，不调用模型，也不把整份报告的证据
 * 无依据地分配给所有维度。无法可靠映射的维度会明确标记为 unmapped。
 */

export type BaselineDimensionKey =
  | 'initiative'
  | 'frequency'
  | 'emotion'
  | 'care'
  | 'conflict'
  | 'needs'

export type BaselineJudgement = 'fact' | 'inference' | 'insufficient_evidence'

export interface BaselineDimensionConclusion {
  text: string
  judgement: BaselineJudgement
  evidenceIds: string[]
  insufficient: boolean
  sourceReportId: string | null
}

export interface BaselineDimensionEvidence {
  key: BaselineDimensionKey
  label: string
  status: 'mapped' | 'partial' | 'unmapped'
  conclusions: BaselineDimensionConclusion[]
  evidenceIds: string[]
  note: string
}

export interface BaselineDimensionsPayload {
  sourceReportId: string | null
  generatedAt: string
  note: string
  items: BaselineDimensionEvidence[]
  overallEvidenceIds: string[]
}

interface ClaimLike {
  conclusion: string
  judgement: BaselineJudgement
  evidenceIds: string[]
}

interface SectionLike {
  key: string
  claims: ClaimLike[]
}

interface DimensionRule {
  key: BaselineDimensionKey
  label: string
  sections: string[]
  keyword?: RegExp
  extra?: { sections: string[]; keyword: RegExp }
}

const DIMENSION_RULES: readonly DimensionRule[] = [
  {
    key: 'initiative',
    label: '交流主动性',
    sections: ['interaction', 'communication'],
    keyword: /主动|发起|先开口|回应|回复|已读|冷淡|热情/,
  },
  { key: 'frequency', label: '互动频率与回应', sections: ['interaction'] },
  { key: 'emotion', label: '情绪表达', sections: ['emotion'] },
  {
    key: 'care',
    label: '关心与回应',
    sections: ['communication', 'interaction'],
    keyword: /关心|照顾|支持|安慰|陪伴|回应/,
  },
  { key: 'conflict', label: '矛盾与冲突', sections: ['conflicts'] },
  {
    key: 'needs',
    label: '双方需求与表达方式',
    sections: ['needs', 'investment'],
    extra: { sections: ['conflicts'], keyword: /错位|不一致|误解|需求/ },
  },
]

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeJudgement(value: unknown): BaselineJudgement {
  return value === 'fact' || value === 'inference' || value === 'insufficient_evidence'
    ? value
    : 'inference'
}

function evidenceIdsOf(claim: Record<string, unknown>): string[] {
  const raw = claim.evidence
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item) {
      ids.push(item)
      continue
    }
    const record = asRecord(item)
    const id = asString(record?.messageId ?? record?.message_id ?? record?.id)
    if (id) ids.push(id)
  }
  return [...new Set(ids)]
}

function normalizeClaim(value: unknown): ClaimLike | null {
  const record = asRecord(value)
  if (!record) return null
  const conclusion = asString(record.conclusion ?? record.text ?? record.content)
  if (!conclusion) return null
  return {
    conclusion,
    judgement: normalizeJudgement(record.judgement ?? record.type),
    evidenceIds: evidenceIdsOf(record),
  }
}

/** 兼容 sections 数组与对象映射；无法识别时返回空数组。 */
function readSections(content: unknown): SectionLike[] {
  const root = asRecord(content)
  if (!root) return []
  const rawSections = root.sections
  const sections: SectionLike[] = []

  if (Array.isArray(rawSections)) {
    for (const item of rawSections) {
      const record = asRecord(item)
      if (!record) continue
      const key = asString(record.key)
      if (!key) continue
      const rawClaims = record.claims
      const claims = Array.isArray(rawClaims)
        ? rawClaims.map((claim) => normalizeClaim(claim))
        : []
      sections.push({
        key,
        claims: claims.filter((claim): claim is ClaimLike => claim !== null),
      })
    }
    return sections
  }

  const mapped = asRecord(rawSections)
  if (mapped) {
    for (const [key, value] of Object.entries(mapped)) {
      const claims = Array.isArray(value)
        ? value.map((claim) => normalizeClaim(claim))
        : []
      sections.push({
        key,
        claims: claims.filter((claim): claim is ClaimLike => claim !== null),
      })
    }
  }
  return sections
}

function collectAllEvidence(sections: SectionLike[]): string[] {
  const ids = new Set<string>()
  for (const section of sections) {
    for (const claim of section.claims) {
      for (const id of claim.evidenceIds) ids.add(id)
    }
  }
  return [...ids]
}

function applyValidity(claim: ClaimLike, validMessageIds?: Set<string>): {
  claim: ClaimLike
  dropped: boolean
} {
  if (!validMessageIds) return { claim, dropped: false }
  const filtered = claim.evidenceIds.filter((id) => validMessageIds.has(id))
  return {
    claim: { ...claim, evidenceIds: filtered },
    dropped: filtered.length !== claim.evidenceIds.length,
  }
}

function matchesRule(rule: DimensionRule, sectionKey: string, claim: ClaimLike): boolean {
  const inPrimary = rule.sections.includes(sectionKey)
  const inExtra = rule.extra?.sections.includes(sectionKey) ?? false
  if (!inPrimary && !inExtra) return false
  const keyword = inExtra && rule.extra ? rule.extra.keyword : rule.keyword
  if (!keyword) return true
  return keyword.test(claim.conclusion)
}

export interface DeriveBaselineOptions {
  sourceReportId: string | null
  /** 当前用户 + 当前联系人的真实消息 ID；提供后会过滤无效证据。 */
  validMessageIds?: Set<string>
  /** 旧基线保存的整份报告证据，作为无法拆分时的整体证据。 */
  fallbackOverallEvidenceIds?: string[]
}

export function deriveBaselineDimensions(
  content: unknown,
  options: DeriveBaselineOptions,
): BaselineDimensionsPayload {
  const sections = readSections(content)
  const allEvidence = collectAllEvidence(sections)
  const overallSource = allEvidence.length > 0 ? allEvidence : (options.fallbackOverallEvidenceIds ?? [])
  const overallEvidenceIds = options.validMessageIds
    ? overallSource.filter((id) => options.validMessageIds?.has(id))
    : overallSource

  const items = DIMENSION_RULES.map((rule): BaselineDimensionEvidence => {
    const matched: ClaimLike[] = []
    let droppedEvidence = false
    for (const section of sections) {
      for (const claim of section.claims) {
        if (!matchesRule(rule, section.key, claim)) continue
        const checked = applyValidity(claim, options.validMessageIds)
        droppedEvidence = droppedEvidence || checked.dropped
        matched.push(checked.claim)
      }
    }

    if (matched.length === 0) {
      return {
        key: rule.key,
        label: rule.label,
        status: 'unmapped',
        conclusions: [],
        evidenceIds: [],
        note: '这份报告没有提供可可靠对应到该维度的结论与证据，不把整份报告证据强行分配。',
      }
    }

    const conclusions = matched.map((claim) => ({
      text: claim.conclusion,
      judgement: claim.judgement,
      evidenceIds: claim.evidenceIds,
      insufficient: claim.judgement === 'insufficient_evidence' || claim.evidenceIds.length === 0,
      sourceReportId: options.sourceReportId,
    }))
    const evidenceIds = [...new Set(matched.flatMap((claim) => claim.evidenceIds))]
    const supported = conclusions.some((item) => !item.insufficient)
    const notes: string[] = []
    if (!supported) notes.push('相关结论证据不足，暂不能确认。')
    if (droppedEvidence) notes.push('部分证据消息不存在或不属于该联系人，已忽略。')

    return {
      key: rule.key,
      label: rule.label,
      status: supported ? 'mapped' : 'partial',
      conclusions,
      evidenceIds,
      note: notes.join(' '),
    }
  })

  const note =
    sections.length === 0
      ? '旧报告缺少可识别的分区结构，已保留整份报告证据，无法可靠拆分到维度。'
      : overallEvidenceIds.length === 0
        ? '报告中暂无可回查的原始消息证据。'
        : '维度证据只来自与维度明确对应的报告分区或表述；其余证据仅作为整份报告证据保留。'

  return {
    sourceReportId: options.sourceReportId,
    generatedAt: new Date().toISOString(),
    note,
    items,
    overallEvidenceIds,
  }
}

/** 提取报告中全部可回查的原始消息 ID，供孤儿报告人工关联时校验。 */
export function extractReportEvidenceIds(content: unknown): string[] {
  return collectAllEvidence(readSections(content))
}
