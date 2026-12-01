import { describe, expect, it } from 'vitest'

import {
  deriveBaselineDimensions,
  extractReportEvidenceIds,
} from './baseline-dimensions.js'

const report = {
  version: 2,
  sections: [
    {
      key: 'interaction',
      title: '日常互动模式',
      claims: [
        {
          conclusion: '近一个月多数话题由用户主动发起，对方通常当天回复。',
          judgement: 'fact',
          evidence: [{ messageId: '11111111-1111-4111-8111-111111111111' }],
        },
      ],
    },
    {
      key: 'emotion',
      title: '情绪表达特点',
      claims: [
        {
          conclusion: '对方更习惯用简短句子表达情绪。',
          judgement: 'inference',
          evidence: [{ messageId: '22222222-2222-4222-8222-222222222222' }],
        },
      ],
    },
    {
      key: 'conflicts',
      title: '矛盾、误解与潜在问题',
      claims: [
        {
          conclusion: '目前样本不足以判断冲突模式。',
          judgement: 'insufficient_evidence',
          evidence: [],
        },
      ],
    },
    {
      key: 'needs',
      title: '需求与期待',
      claims: [
        {
          conclusion: '一方更希望得到及时回应，另一方习惯集中回复。',
          judgement: 'inference',
          evidence: [{ messageId: '33333333-3333-4333-8333-333333333333' }],
        },
      ],
    },
  ],
}

const valid = new Set([
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
])

describe('基线逐维度证据', () => {
  it('只把明确对应分区的 claim 分配给维度，并保留事实/推测', () => {
    const result = deriveBaselineDimensions(report, {
      sourceReportId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      validMessageIds: valid,
    })

    const initiative = result.items.find((item) => item.key === 'initiative')
    expect(initiative?.status).toBe('mapped')
    expect(initiative?.evidenceIds).toEqual(['11111111-1111-4111-8111-111111111111'])
    expect(initiative?.conclusions[0]?.judgement).toBe('fact')

    const frequency = result.items.find((item) => item.key === 'frequency')
    expect(frequency?.status).toBe('mapped')
    expect(frequency?.evidenceIds).toHaveLength(1)

    const emotion = result.items.find((item) => item.key === 'emotion')
    expect(emotion?.status).toBe('mapped')
    expect(emotion?.conclusions[0]?.judgement).toBe('inference')

    const care = result.items.find((item) => item.key === 'care')
    expect(care?.status).toBe('unmapped')
    expect(care?.evidenceIds).toEqual([])

    const conflict = result.items.find((item) => item.key === 'conflict')
    expect(conflict?.status).toBe('partial')
    expect(conflict?.conclusions[0]?.insufficient).toBe(true)

    const needs = result.items.find((item) => item.key === 'needs')
    expect(needs?.status).toBe('mapped')
    expect(needs?.evidenceIds).toEqual(['33333333-3333-4333-8333-333333333333'])
  })

  it('过滤不属于该联系人的证据，不把无效 ID 展示为有效证据', () => {
    const result = deriveBaselineDimensions(report, {
      sourceReportId: null,
      validMessageIds: new Set(['11111111-1111-4111-8111-111111111111']),
    })
    const emotion = result.items.find((item) => item.key === 'emotion')
    expect(emotion?.evidenceIds).toEqual([])
    expect(emotion?.status).toBe('partial')
    expect(emotion?.note).toContain('证据消息不存在')

    const needs = result.items.find((item) => item.key === 'needs')
    expect(needs?.evidenceIds).toEqual([])
    expect(result.overallEvidenceIds).toEqual(['11111111-1111-4111-8111-111111111111'])
  })

  it('旧报告没有可识别分区时保留整体证据，不强行拆分', () => {
    const result = deriveBaselineDimensions(
      { version: 1, summary: '旧版报告' },
      {
        sourceReportId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        fallbackOverallEvidenceIds: ['44444444-4444-4444-8444-444444444444'],
      },
    )
    expect(result.items.every((item) => item.status === 'unmapped')).toBe(true)
    expect(result.overallEvidenceIds).toEqual(['44444444-4444-4444-8444-444444444444'])
    expect(result.note).toContain('无法可靠拆分')
  })

  it('提取报告中全部证据 ID，供孤儿报告关联校验', () => {
    expect(extractReportEvidenceIds(report)).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ])
    expect(extractReportEvidenceIds({ sections: {} })).toEqual([])
  })
})
