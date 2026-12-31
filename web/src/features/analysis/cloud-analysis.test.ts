import { describe, expect, it } from 'vitest'

import {
  collectEvidenceIds,
  normalizeClaim,
  normalizeRadar,
  normalizeReportOutput,
  resolveClaims,
  type AnalysisSourceMessage,
} from '@/features/analysis/cloud-analysis'
import { restoreReportForDisplay } from '@/features/analysis/report-restore'

function message(id: string, externalId: string | null = null): AnalysisSourceMessage {
  return {
    id,
    externalId,
    sender: '对方',
    senderIsSelf: false,
    timestamp: 1,
    timeLabel: '2026-01-01 10:00',
    text: '我们在一起吧',
  }
}

describe('证据映射与报告归一化', () => {
  it('能从夹带文字中提取消息 ID', () => {
    expect(collectEvidenceIds('见 [aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee] 与 m-2')).toEqual(
      expect.arrayContaining(['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'm-2']),
    )
  })

  it('缺少引用时不再把结论标成证据不足', () => {
    const claim = normalizeClaim({ conclusion: '双方确认了恋爱关系' }, 'overview', 0)
    expect(claim?.judgement).toBe('inference')
    expect(claim?.evidenceMessageIds).toEqual([])
  })

  it('报告不再按单分区 6 条截断结论', () => {
    const draft = normalizeReportOutput({
      headline: '标题',
      overview: '概况',
      sections: [
        {
          key: 'overview',
          claims: Array.from({ length: 8 }, (_, index) => ({
            conclusion: `判断 ${index + 1}`,
            judgement: 'inference',
          })),
        },
      ],
    })
    expect(draft.sections.get('overview')).toHaveLength(8)
    expect(draft.droppedByLimit).toBe(0)
  })

  it('最终绑定使用完整消息集合，外部 ID 也能回查', () => {
    const source = message('internal-1', 'wx-99')
    const map = new Map<string, AnalysisSourceMessage>([
      [source.id, source],
      [source.externalId as string, source],
    ])
    const result = resolveClaims(
      [
        {
          id: 'c1',
          conclusion: '对方提出在一起',
          judgement: 'fact',
          evidenceMessageIds: ['wx-99'],
        },
      ],
      map,
    )
    expect(result.claims[0]?.evidence[0]?.messageId).toBe('internal-1')
    expect(result.claims[0]?.evidence[0]?.text).toBe('我们在一起吧')
  })

  it('雷达分数按关系状态归一化，无法判断时保留空值', () => {
    const radar = normalizeRadar([
      { key: 'activity', score: 72, reason: '近期联系稳定' },
      { key: '信任与开放度', score: null, reason: '缺少直接谈及信任的内容' },
    ])
    expect(radar.find((item) => item.key === 'activity')?.score).toBe(72)
    expect(radar.find((item) => item.key === 'trust')?.score).toBeNull()
  })
})

describe('旧报告本地恢复展示', () => {
  it('恢复被占位文案替换的概况，并展示原先被折叠的观察', () => {
    const restored = restoreReportForDisplay({
      version: 2,
      headline: '小A · 关系分析',
      overview: '本次记录暂不足以确认关系结论。可查看各维度中保留的待核实观察和本次分析的局限。',
      sections: [
        {
          key: 'overview',
          title: '双方关系概况',
          claims: [
            {
              id: 'overview-insufficient',
              conclusion: '双方关系概况：当前聊天记录不足以得出可靠结论。',
              judgement: 'insufficient_evidence',
              evidence: [],
            },
          ],
        },
        {
          key: 'turning_points',
          title: '重要关系转折点',
          claims: [
            {
              id: 't1',
              conclusion: '双方已经确认恋爱关系',
              judgement: 'insufficient_evidence',
              evidence: [],
            },
          ],
        },
      ],
      limitations: [],
      segments: [],
      droppedClaims: 3,
      scope: {
        contactId: 'c1',
        contactName: '小A',
        conversationId: 'v1',
        conversationTitle: '单聊',
        isGroup: false,
        totalMessages: 20,
        analyzedMessages: 20,
        firstAt: 1,
        lastAt: 2,
      },
      model: {
        providerId: 'deepseek',
        providerName: 'DeepSeek',
        model: 'deepseek-flash',
        latencyMs: 1,
        generatedAt: 3,
        mode: 'live',
      },
    })
    expect(restored.overview).toContain('双方已经确认恋爱关系')
    expect(restored.sections).toHaveLength(1)
    expect(restored.sections[0]?.claims[0]?.judgement).toBe('inference')
  })
})
