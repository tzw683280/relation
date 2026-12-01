import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'

/** 档案覆盖拆分：只有 confirmed 才能视为已分析。 */
export interface CoverageInput {
  analyzed: readonly string[]
  uncertain: readonly string[]
}

export interface CoverageSplit {
  /** 确认真正分析过的消息 ID。 */
  analyzed: Set<string>
  /** 历史情况无法确认的消息 ID。 */
  uncertain: Set<string>
  /** 从未分析、也没有历史疑点的消息。 */
  pending: AnalysisSourceMessage[]
  /** 历史无法确认的消息（按时间顺序）。 */
  uncertainMessages: AnalysisSourceMessage[]
  /** 本次实际要发送的消息：默认不包含待确认历史消息。 */
  toAnalyze: AnalysisSourceMessage[]
}

/**
 * 把消息分成三类：
 * 1. analyzed：有精确依据，绝不重复分析；
 * 2. uncertain：历史报告缺少消息清单，默认不重复分析，由用户明确勾选后才纳入；
 * 3. pending：从未分析，按正常新增处理。
 */
export function splitCoverage(
  messages: readonly AnalysisSourceMessage[],
  coverage: CoverageInput,
  includeUncertain: boolean,
): CoverageSplit {
  const analyzed = new Set(coverage.analyzed)
  const uncertain = new Set(coverage.uncertain)
  const pending: AnalysisSourceMessage[] = []
  const uncertainMessages: AnalysisSourceMessage[] = []
  const toAnalyze: AnalysisSourceMessage[] = []

  for (const message of messages) {
    if (analyzed.has(message.id)) continue
    if (uncertain.has(message.id)) {
      uncertainMessages.push(message)
      if (includeUncertain) toAnalyze.push(message)
      continue
    }
    pending.push(message)
    toAnalyze.push(message)
  }

  return {
    analyzed,
    uncertain,
    pending,
    uncertainMessages,
    toAnalyze,
  }
}
