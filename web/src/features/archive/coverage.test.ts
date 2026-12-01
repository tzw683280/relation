import { describe, expect, it } from 'vitest'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { splitCoverage } from '@/features/archive/coverage'

function message(id: string): AnalysisSourceMessage {
  return {
    id,
    externalId: null,
    sender: '对方',
    senderIsSelf: false,
    timestamp: null,
    timeLabel: '',
    text: id,
  }
}

const messages = ['m1', 'm2', 'm3', 'm4', 'm5'].map(message)

describe('档案覆盖拆分', () => {
  it('只有确认分析过的消息才被排除，待确认消息默认不重复分析', () => {
    const split = splitCoverage(
      messages,
      { analyzed: ['m1', 'm2'], uncertain: ['m3'] },
      false,
    )
    expect(split.analyzed.has('m1')).toBe(true)
    expect(split.pending.map((item) => item.id)).toEqual(['m4', 'm5'])
    expect(split.uncertainMessages.map((item) => item.id)).toEqual(['m3'])
    expect(split.toAnalyze.map((item) => item.id)).toEqual(['m4', 'm5'])
  })

  it('用户明确勾选后，待确认历史消息才进入分析批次', () => {
    const split = splitCoverage(
      messages,
      { analyzed: ['m1'], uncertain: ['m2', 'm3'] },
      true,
    )
    expect(split.toAnalyze.map((item) => item.id)).toEqual(['m2', 'm3', 'm4', 'm5'])
  })

  it('旧报告只有时间范围、没有任何精确 ID 时，不会把消息标记为已分析', () => {
    const split = splitCoverage(
      messages,
      { analyzed: [], uncertain: ['m1', 'm2', 'm3', 'm4', 'm5'] },
      false,
    )
    expect(split.analyzed.size).toBe(0)
    expect(split.pending).toEqual([])
    expect(split.toAnalyze).toEqual([])
    expect(split.uncertainMessages).toHaveLength(5)
  })

  it('同一消息同时出现在确认与待确认时以确认为准，不重复分析', () => {
    const split = splitCoverage(messages, { analyzed: ['m1'], uncertain: ['m1'] }, true)
    expect(split.toAnalyze.map((item) => item.id)).toEqual(['m2', 'm3', 'm4', 'm5'])
    expect(split.uncertainMessages).toEqual([])
  })

  it('重叠批次只排除已确认的部分，其余消息仍会进入分析', () => {
    const first = splitCoverage(
      messages,
      { analyzed: ['m1', 'm2', 'm3'], uncertain: [] },
      false,
    )
    expect(first.toAnalyze.map((item) => item.id)).toEqual(['m4', 'm5'])
    // 第二批与第一批重叠 m2、m3，只分析新增的 m4、m5。
    const second = splitCoverage(
      messages,
      { analyzed: ['m1', 'm2', 'm3', 'm4'], uncertain: [] },
      false,
    )
    expect(second.toAnalyze.map((item) => item.id)).toEqual(['m5'])
  })
})
