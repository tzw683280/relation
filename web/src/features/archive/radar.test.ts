import { describe, expect, it } from 'vitest'

import { buildRadar, evidenceIdsOfReport } from '@/features/archive/radar'
import type {
  ArchiveBaseline,
  ArchiveStageRecord,
  BaselineDimensions,
} from '@/features/archive/types'

const baseline = {
  version: 1,
  contactName: '小A',
  createdAt: '2026-01-01T00:00:00.000Z',
  sourceReportId: 'r1',
  analyzedMessages: 100,
  firstAt: 1,
  lastAt: 2,
  interaction: ['互动较稳定'],
  initiative: ['对方偶尔主动'],
  style: [],
  emotion: ['情绪表达克制'],
  needs: ['希望更多回应'],
  mismatches: [],
  events: [],
  currentState: '整体稳定',
  evidenceIds: ['overall-1'],
  limitations: [],
} as ArchiveBaseline

function dimensions(items: BaselineDimensions['items']): BaselineDimensions {
  return {
    sourceReportId: 'r1',
    generatedAt: '2026-01-01T00:00:00.000Z',
    note: '测试',
    items,
    overallEvidenceIds: ['overall-1'],
  }
}

describe('关系雷达维度证据', () => {
  it('基线维度有独立证据时只展示该维度证据', () => {
    const radar = buildRadar(
      baseline,
      dimensions([
        {
          key: 'initiative',
          label: '交流主动性',
          status: 'mapped',
          conclusions: [
            {
              text: '对方更常先发消息',
              judgement: 'fact',
              evidenceIds: ['m1'],
              insufficient: false,
              sourceReportId: 'r1',
            },
          ],
          evidenceIds: ['m1', 'm2'],
          note: '',
        },
      ]),
      [],
    )
    const initiative = radar.find((row) => row.key === 'initiative')
    expect(initiative?.evidenceScope).toBe('dimension')
    expect(initiative?.evidenceIds).toEqual(['m1', 'm2'])
    expect(initiative?.summary).toContain('对方更常先发消息')
  })

  it('无法可靠拆分时明确使用整体证据，不冒充维度证据', () => {
    const radar = buildRadar(
      baseline,
      dimensions([
        {
          key: 'care',
          label: '关心与回应',
          status: 'unmapped',
          conclusions: [],
          evidenceIds: [],
          note: '报告没有明确对应分区',
        },
      ]),
      [],
    )
    const care = radar.find((row) => row.key === 'care')
    expect(care?.evidenceScope).toBe('overall')
    expect(care?.evidenceIds).toEqual(['overall-1'])
    expect(care?.note).toBe('报告没有明确对应分区')
  })

  it('阶段结果优先于基线维度，并保留阶段证据', () => {
    const stages = [
      {
        id: 's1',
        stageIndex: 1,
        status: 'completed',
        changeSummary: {
          dimensions: [
            {
              key: 'emotion',
              label: '情绪表达',
              status: 'changed',
              summary: '近期情绪表达更直接',
              evidenceIds: ['m3'],
            },
          ],
        },
      },
    ] as unknown as ArchiveStageRecord[]
    const radar = buildRadar(baseline, null, stages)
    const emotion = radar.find((row) => row.key === 'emotion')
    expect(emotion?.source).toBe('阶段 1')
    expect(emotion?.evidenceScope).toBe('dimension')
    expect(emotion?.evidenceIds).toEqual(['m3'])
  })

  it('没有逐维度证据的旧基线保留整体证据并明确说明', () => {
    const radar = buildRadar(baseline, null, [])
    const initiative = radar.find((row) => row.key === 'initiative')
    expect(initiative?.evidenceScope).toBe('overall')
    expect(initiative?.evidenceIds).toEqual(['overall-1'])
    expect(initiative?.note).toContain('旧基线')
  })
})

describe('孤儿报告证据提取', () => {
  it('只提取真实结构中的 messageId', () => {
    expect(
      evidenceIdsOfReport({
        sections: [
          {
            claims: [
              { evidence: [{ messageId: 'a' }, { messageId: 'b' }] },
              { evidence: [{ messageId: 'a' }] },
            ],
          },
        ],
      }),
    ).toEqual(['a', 'b'])
    expect(evidenceIdsOfReport({ sections: [] })).toEqual([])
    expect(evidenceIdsOfReport(null)).toEqual([])
  })
})
