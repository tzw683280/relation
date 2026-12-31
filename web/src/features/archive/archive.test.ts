import { describe, expect, it } from 'vitest'

import type { CloudReportContent } from '@/features/analysis/cloud-analysis'
import { buildBaseline } from '@/features/archive/baseline'
import { extractJsonObject, parseChangeResponse } from '@/features/archive/prompt'

function report(): CloudReportContent {
  return {
    version: 2,
    headline: '整体稳定、回应积极',
    overview: '双方日常互动频繁，回应较及时。',
    sections: [
      {
        key: 'interaction',
        title: '日常互动模式',
        claims: [
          {
            id: 'i1',
            conclusion: '对方经常主动发起话题',
            judgement: 'fact',
            evidence: [
              {
                messageId: 'm1',
                externalId: 'e1',
                sender: '对方',
                timestamp: 1,
                timeLabel: '2026-01-01 10:00',
                text: '在吗',
              },
            ],
          },
        ],
      },
      {
        key: 'needs',
        title: '需求与期待',
        claims: [
          {
            id: 'n1',
            conclusion: '希望获得更多情绪回应',
            judgement: 'inference',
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
            conclusion: '一次长谈后交流变多',
            judgement: 'inference',
            evidence: [
              {
                messageId: 'm2',
                externalId: null,
                sender: '我',
                timestamp: 2,
                timeLabel: '2026-02-01 20:00',
                text: '聊聊吧',
              },
            ],
          },
        ],
      },
    ],
    limitations: ['记录仅覆盖两个月'],
    segments: [],
    droppedClaims: 0,
    scope: {
      contactId: 'c1',
      contactName: '小A',
      conversationId: 'v1',
      conversationTitle: '单聊',
      isGroup: false,
      totalMessages: 120,
      analyzedMessages: 120,
      firstAt: 1,
      lastAt: 2,
    },
    model: {
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      model: 'deepseek-flash',
      latencyMs: 1000,
      generatedAt: 3,
      mode: 'live',
    },
  }
}

describe('从首次报告提取基线', () => {
  it('区分事实与推测，并保留可回查证据', () => {
    const baseline = buildBaseline(report(), { contactName: '小A', reportId: 'r1' })
    expect(baseline.interaction[0]).toContain('事实')
    expect(baseline.needs[0]).toContain('推测')
    expect(baseline.evidenceIds).toEqual(expect.arrayContaining(['m1', 'm2']))
    expect(baseline.events[0]?.time).toBe('2026-02-01 20:00')
    expect(baseline.currentState).toContain('整体稳定')
    expect(baseline.sourceReportId).toBe('r1')
  })

  it('报告没有对应分区时保持为空，不编造内容', () => {
    const empty = { ...report(), sections: [] }
    const baseline = buildBaseline(empty, { contactName: '小A', reportId: null })
    expect(baseline.interaction).toEqual([])
    expect(baseline.events).toEqual([])
    expect(baseline.evidenceIds).toEqual([])
  })
})

describe('变化结果解析', () => {
  const valid = new Set(['m1', 'm2'])

  it('丢弃不在本次新增消息中的证据 ID', () => {
    const raw = `\`\`\`json
{"level":"partial","summary":"主动性上升","dimensions":[{"key":"initiative","label":"主动性","status":"changed","summary":"对方更常先发消息","evidenceIds":["m1","fake"]}],"events":[],"uncertainty":[],"stageReport":null}
\`\`\``
    const result = parseChangeResponse(raw, valid)
    expect(result.level).toBe('partial')
    expect(result.dimensions[0]?.evidenceIds).toEqual(['m1'])
  })

  it('没有明显变化时不保留阶段报告', () => {
    const raw = JSON.stringify({
      level: 'none',
      summary: '没有明显变化',
      dimensions: [],
      events: [],
      uncertainty: ['样本较少'],
      stageReport: { headline: 'x', overview: 'y', sections: [], suggestions: [] },
    })
    const result = parseChangeResponse(raw, valid)
    expect(result.stageReport).toBeNull()
    expect(result.uncertainty).toEqual(['样本较少'])
  })

  it('细微但值得保存的变化可以保留阶段报告', () => {
    const raw = JSON.stringify({
      level: 'minor',
      summary: '出现一次明确确认',
      dimensions: [],
      events: [],
      uncertainty: [],
      stageReport: {
        headline: '关系确认',
        overview: '双方确认了关系',
        sections: [],
        suggestions: [],
      },
    })
    const result = parseChangeResponse(raw, valid)
    expect(result.stageReport?.headline).toBe('关系确认')
  })

  it('显著变化时保留阶段报告与建议', () => {
    const raw = JSON.stringify({
      level: 'significant',
      summary: '出现持续变化',
      dimensions: [],
      events: [],
      uncertainty: [],
      stageReport: {
        headline: '阶段变化',
        overview: '互动明显减少',
        sections: [
          {
            key: 'interaction',
            title: '互动',
            claims: [{ conclusion: '回应变慢', judgement: 'fact', evidenceIds: ['m2'] }],
          },
        ],
        suggestions: ['直接表达感受'],
      },
    })
    const result = parseChangeResponse(raw, valid)
    expect(result.stageReport?.sections[0]?.claims[0]?.evidenceIds).toEqual(['m2'])
    expect(result.stageReport?.suggestions).toEqual(['直接表达感受'])
  })

  it('兼容前后多余文字', () => {
    const parsed = extractJsonObject('结果如下：{"level":"none","summary":"无变化"} 完毕')
    expect(parsed).toMatchObject({ level: 'none' })
  })
})
