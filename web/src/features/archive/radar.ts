import type {
  ArchiveBaseline,
  ArchiveDimension,
  ArchiveStageRecord,
  BaselineDimensionEvidence,
  BaselineDimensions,
  DimensionStatus,
} from './types'

/** 六个固定维度；数值只用文字状态，不展示虚构评分或百分比。 */
const RADAR_DIMENSIONS: ReadonlyArray<{
  key: string
  label: string
  baselineLabel: string
}> = [
  { key: 'initiative', label: '交流主动性', baselineLabel: '主动与回应' },
  { key: 'frequency', label: '互动频率与回应', baselineLabel: '互动模式' },
  { key: 'emotion', label: '情绪表达', baselineLabel: '情绪表达' },
  { key: 'care', label: '关心与回应', baselineLabel: '互动模式' },
  { key: 'conflict', label: '矛盾与冲突', baselineLabel: '需求错位' },
  { key: 'needs', label: '双方需求与表达方式', baselineLabel: '双方需求' },
]

export type EvidenceScope = 'dimension' | 'overall' | 'none'

export interface RadarRow {
  key: string
  label: string
  status: DimensionStatus
  summary: string
  evidenceIds: string[]
  evidenceScope: EvidenceScope
  source: string
  note: string
}

function baselineLinesOf(baseline: ArchiveBaseline, baselineLabel: string): string[] {
  if (baselineLabel === '主动与回应') return baseline.initiative
  if (baselineLabel === '情绪表达') return baseline.emotion
  if (baselineLabel === '互动模式') return baseline.interaction
  if (baselineLabel === '需求错位') return baseline.mismatches
  return baseline.needs
}

function findBaselineDimension(
  dimensions: BaselineDimensions | null,
  key: string,
): BaselineDimensionEvidence | null {
  return dimensions?.items.find((item) => item.key === key) ?? null
}

export function buildRadar(
  baseline: ArchiveBaseline,
  baselineDimensions: BaselineDimensions | null,
  stages: ArchiveStageRecord[],
): RadarRow[] {
  const completed = stages.filter((stage) => stage.status === 'completed')
  return RADAR_DIMENSIONS.map((dimension) => {
    let observed: ArchiveDimension | null = null
    let source = ''
    for (let index = completed.length - 1; index >= 0; index -= 1) {
      const stage = completed[index]
      if (!stage) continue
      const found = stage.changeSummary?.dimensions?.find((item) => item.key === dimension.key)
      if (found) {
        observed = found
        source = `阶段 ${stage.stageIndex}`
        break
      }
    }
    if (observed) {
      return {
        key: dimension.key,
        label: dimension.label,
        status: observed.status,
        summary: observed.summary || '模型未给出进一步解释',
        evidenceIds: observed.evidenceIds,
        evidenceScope: observed.evidenceIds.length > 0 ? 'dimension' : 'none',
        source,
        note: '',
      }
    }

    const baselineLines = baselineLinesOf(baseline, dimension.baselineLabel)
    // 旧基线没有逐维度结构时，只能把已保存的整份报告证据作为整体证据展示。
    const overallEvidence = baselineDimensions
      ? baselineDimensions.overallEvidenceIds
      : baseline.evidenceIds
    const dimensionEvidence = findBaselineDimension(baselineDimensions, dimension.key)
    if (dimensionEvidence) {
      const summary =
        dimensionEvidence.conclusions
          .slice(0, 2)
          .map((item) => item.text)
          .join('；') ||
        baselineLines.slice(0, 2).join('；') ||
        '基线没有针对该维度的明确观察。'
      const status: DimensionStatus =
        dimensionEvidence.status === 'mapped' ? 'stable' : 'insufficient'
      const hasDimensionEvidence = dimensionEvidence.evidenceIds.length > 0
      return {
        key: dimension.key,
        label: dimension.label,
        status,
        summary,
        evidenceIds: hasDimensionEvidence ? dimensionEvidence.evidenceIds : overallEvidence,
        evidenceScope: hasDimensionEvidence
          ? 'dimension'
          : overallEvidence.length > 0
            ? 'overall'
            : 'none',
        source: hasDimensionEvidence ? '基线 · 维度证据' : '基线',
        note:
          dimensionEvidence.note ||
          (hasDimensionEvidence
            ? ''
            : dimensionEvidence.status === 'unmapped'
              ? '旧基线只保存整份报告证据，无法可靠拆分到该维度。'
              : ''),
      }
    }

    if (baselineLines.length === 0) {
      return {
        key: dimension.key,
        label: dimension.label,
        status: 'insufficient',
        summary: '基线阶段没有针对该维度的明确观察，目前也无法从新增消息中确认。',
        evidenceIds: overallEvidence,
        evidenceScope: overallEvidence.length > 0 ? 'overall' : 'none',
        source: '基线',
        note: '旧基线未保存逐维度证据。',
      }
    }
    return {
      key: dimension.key,
      label: dimension.label,
      status: 'stable',
      summary: baselineLines.slice(0, 2).join('；'),
      evidenceIds: overallEvidence,
      evidenceScope: overallEvidence.length > 0 ? 'overall' : 'none',
      source: '基线',
      note:
        overallEvidence.length > 0
          ? '旧基线只能回查整份报告证据，不能证明它只属于该维度。'
          : '旧基线没有可回查的原始消息证据。',
    }
  })
}

/** 从已保存报告中读取证据消息 ID，用于判断孤儿报告是否能安全关联到阶段。 */
export function evidenceIdsOfReport(content: unknown): string[] {
  if (!content || typeof content !== 'object') return []
  const sections = (content as Record<string, unknown>).sections
  if (!Array.isArray(sections)) return []
  const ids = new Set<string>()
  for (const section of sections) {
    if (!section || typeof section !== 'object') continue
    const claims = (section as Record<string, unknown>).claims
    if (!Array.isArray(claims)) continue
    for (const claim of claims) {
      if (!claim || typeof claim !== 'object') continue
      const evidence = (claim as Record<string, unknown>).evidence
      if (!Array.isArray(evidence)) continue
      for (const item of evidence) {
        if (!item || typeof item !== 'object') continue
        const id = (item as Record<string, unknown>).messageId
        if (typeof id === 'string' && id) ids.add(id)
      }
    }
  }
  return [...ids]
}
