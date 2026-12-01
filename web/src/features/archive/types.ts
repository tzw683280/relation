/** 关系档案与阶段变化的前端数据结构。 */

export type ChangeLevel = 'none' | 'minor' | 'partial' | 'significant'
export type DimensionStatus = 'stable' | 'changed' | 'insufficient'

export interface ArchiveBaseline {
  version: 1
  contactName: string
  createdAt: string
  sourceReportId: string | null
  analyzedMessages: number
  firstAt: number | null
  lastAt: number | null
  /** 互动模式（事实/推测分开记录）。 */
  interaction: string[]
  /** 交流主动性与回应方式。 */
  initiative: string[]
  /** 表达习惯、句长与语气。 */
  style: string[]
  /** 情绪表达特征。 */
  emotion: string[]
  /** 双方需求。 */
  needs: string[]
  /** 需求与表达的错位。 */
  mismatches: string[]
  events: Array<{ title: string; time: string; summary: string }>
  /** 当前关系状态（来自首次报告的总览）。 */
  currentState: string
  /** 报告中可回查的原始消息 ID。 */
  evidenceIds: string[]
  limitations: string[]
  /**
   * 基线创建时保存的六维关系互动快照；旧基线可能没有该字段。
   * 结构由 archive/snapshots.ts 定义并在读取时校验，避免把任意 JSON 当作快照。
   */
  metricSnapshot?: unknown
  /** 基线创建时保存的双方表达风格快照；旧基线可能没有该字段。 */
  styleSnapshot?: unknown
}

export interface ArchiveDimension {
  key: string
  label: string
  status: DimensionStatus
  summary: string
  evidenceIds: string[]
}

/** 初始基线的逐维度证据；旧基线可能没有，只能回退到整份报告证据。 */
export interface BaselineDimensionConclusion {
  text: string
  judgement: 'fact' | 'inference' | 'insufficient_evidence'
  evidenceIds: string[]
  insufficient: boolean
  sourceReportId: string | null
}

export interface BaselineDimensionEvidence {
  key: string
  label: string
  status: 'mapped' | 'partial' | 'unmapped'
  conclusions: BaselineDimensionConclusion[]
  evidenceIds: string[]
  note: string
}

export interface BaselineDimensions {
  sourceReportId: string | null
  generatedAt: string
  note: string
  items: BaselineDimensionEvidence[]
  overallEvidenceIds: string[]
}

export type ArchiveEventType =
  | 'development'
  | 'interaction'
  | 'emotion'
  | 'need'
  | 'conflict'
  | 'turning'

export interface ArchiveEvent {
  title: string
  at: number | null
  summary: string
  evidenceIds: string[]
  confidence: 'high' | 'medium' | 'low'
  /** 新版本模型输出的事件类型；旧数据没有该字段时由前端按文本推断。 */
  type?: ArchiveEventType
  /** 事件影响倾向，仅用于展示分类，不代表关系好坏评分。 */
  impact?: 'positive' | 'negative' | 'neutral'
  /** 事件覆盖的结束时间；单点事件为 null。 */
  rangeEnd?: number | null
  /** 是否为重要转折；中等事件为 false。 */
  important?: boolean
}

export interface StageReportSection {
  key: string
  title: string
  claims: Array<{
    conclusion: string
    judgement: 'fact' | 'inference' | 'insufficient_evidence'
    note?: string
    evidenceIds: string[]
  }>
}

export interface StageReportDraft {
  headline: string
  overview: string
  sections: StageReportSection[]
  suggestions: string[]
}

export interface ArchiveChangeResult {
  level: ChangeLevel
  summary: string
  dimensions: ArchiveDimension[]
  events: ArchiveEvent[]
  uncertainty: string[]
  stageReport: StageReportDraft | null
  /** 本次模型调用的耗时与用量，用于生成报告时保留真实统计。 */
  meta?: {
    latencyMs: number
    usage: { promptTokens: number; completionTokens: number } | null
  }
  /** 阶段完成时保存的关系六维快照（结构见 archive/snapshots.ts）。 */
  metricSnapshot?: unknown
  /** 阶段完成时保存的双方表达风格快照（结构见 archive/snapshots.ts）。 */
  styleSnapshot?: unknown
}

export interface ArchiveState {
  level: ChangeLevel
  summary: string
  updatedAt: string
}

export interface ArchiveRecord {
  id: string
  contactId: string
  contactName: string
  baseline: ArchiveBaseline | null
  baselineReportId: string | null
  baselineAt: string | null
  baselineDimensions: BaselineDimensions | null
  currentState: ArchiveState | null
  createdAt: string
  updatedAt: string
}

export interface ArchiveStageRecord {
  id: string
  archiveId: string
  contactId: string
  stageIndex: number
  kind: 'baseline' | 'incremental' | 'integrated'
  rangeStart: string | null
  rangeEnd: string | null
  messageCount: number
  duplicateCount: number
  changeLevel: ChangeLevel
  changeSummary: Partial<ArchiveChangeResult> | null
  reportId: string | null
  provider: string | null
  model: string | null
  status: 'pending' | 'completed' | 'failed'
  batchKey: string | null
  /** 本阶段实际分析的消息 ID（完成时据此写入覆盖）。 */
  messageIds: string[]
  /** 已生成但可能尚未关联报告的阶段报告正文。 */
  reportContent: unknown
  lastError: string | null
  /** manual_evidence_verified：人工关联孤儿报告时由服务端校验后写入。 */
  reportLinkSource: string | null
  createdAt: string
}

/** 有报告但没有阶段关联的历史资产；必须保留，不强行归属。 */
export interface ArchiveOrphanReport {
  id: string
  title: string
  content: unknown
  reportKind: string
  createdAt: string
}

export const changeLevelLabels: Record<ChangeLevel, string> = {
  none: '没有变化',
  minor: '变化较小',
  partial: '局部变化',
  significant: '显著变化',
}

export const dimensionStatusLabels: Record<DimensionStatus, string> = {
  stable: '稳定',
  changed: '出现变化',
  insufficient: '证据不足',
}
