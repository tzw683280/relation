import { describe, expect, it } from 'vitest'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import {
  chunkStyleMessages,
  mergeStyleProfile,
  parseStyleResponse,
  STYLE_BATCH_MESSAGES,
} from '@/features/style/prompt'
import { emptyStyleProfile, type StyleProfile } from '@/features/style/types'

function message(id: string, text: string, timestamp: number | null = null): AnalysisSourceMessage {
  return {
    id,
    externalId: id,
    sender: '对方',
    senderIsSelf: false,
    timestamp,
    timeLabel: timestamp === null ? '时间未知' : new Date(timestamp).toISOString(),
    text,
  }
}

describe('人物风格分批', () => {
  it('按时间顺序连续分批，不随机抽样', () => {
    const messages = Array.from({ length: STYLE_BATCH_MESSAGES + 5 }, (_, index) =>
      message(`m-${index}`, `第 ${index} 条消息`),
    )
    const batches = chunkStyleMessages(messages)
    expect(batches.length).toBeGreaterThan(1)
    expect(batches.every((batch) => batch.length <= STYLE_BATCH_MESSAGES)).toBe(true)
    // 批次拼接后顺序与原始消息完全一致，不跳消息、不重复。
    expect(batches.flat().map((item) => item.id)).toEqual(messages.map((item) => item.id))
  })

  it('空输入不会产生空批次', () => {
    expect(chunkStyleMessages([])).toEqual([])
  })
})

describe('人物风格结果解析', () => {
  const valid = new Set(['m-1', 'm-2'])

  it('只保留本批真实消息 ID 作为证据', () => {
    const parsed = parseStyleResponse(
      JSON.stringify({
        summary: '表达简短直接。',
        language: [
          {
            text: '常用“哈哈”回应',
            basis: 'observed',
            frequency: '多次出现',
            scenario: '日常闲聊',
            confidence: 'high',
            evidenceIds: ['m-1', 'not-exist'],
          },
        ],
        communication: [],
        stability: { stable: ['回复速度稳定'], insufficient: ['对陌生话题的表达'] },
        unknown: ['压力很大的表达方式'],
      }),
      valid,
    )
    expect(parsed.language).toHaveLength(1)
    expect(parsed.language[0]?.evidenceIds).toEqual(['m-1'])
    expect(parsed.language[0]?.confidence).toBe('high')
    expect(parsed.stability.stable).toEqual(['回复速度稳定'])
    expect(parsed.unknown).toEqual(['压力很大的表达方式'])
  })

  it('没有可用特征时明确失败，不保存空档案', () => {
    expect(() => parseStyleResponse('{}', valid)).toThrow()
    expect(() => parseStyleResponse('不是 JSON', valid)).toThrow()
  })
})

describe('人物风格增量合并', () => {
  const previous: StyleProfile = {
    ...emptyStyleProfile(),
    summary: '日常表达简短。',
    language: [
      {
        text: '常用“哈哈”回应',
        basis: 'observed',
        frequency: '多次出现',
        scenario: '日常闲聊',
        evidenceIds: ['m-1'],
        confidence: 'medium',
      },
    ],
    stability: { stable: ['回复速度稳定'], situational: [], frequent: [], insufficient: [] },
  }

  it('稳定特征保留，新证据只做补充', () => {
    const merged = mergeStyleProfile(
      previous,
      {
        summary: '新批次摘要',
        language: [
          {
            text: '常用“哈哈”回应',
            basis: 'observed',
            frequency: '',
            scenario: '',
            evidenceIds: ['m-9'],
            confidence: 'high',
          },
          {
            text: '认真讨论时会写长句',
            basis: 'inferred',
            frequency: '样本中约 2 条',
            scenario: '认真讨论',
            evidenceIds: ['m-9'],
            confidence: 'low',
          },
        ],
        communication: [],
        stability: {
          stable: ['认真讨论时更完整'],
          situational: [],
          frequent: [],
          insufficient: [],
        },
        unknown: [],
      },
      '2026-11-26T00:00:00.000Z',
    )

    expect(merged.summary).toBe('日常表达简短。')
    expect(merged.language).toHaveLength(2)
    expect(merged.language[0]?.evidenceIds).toEqual(['m-1', 'm-9'])
    expect(merged.language[0]?.frequency).toBe('多次出现')
    expect(merged.stability.stable).toEqual(['回复速度稳定', '认真讨论时更完整'])
    expect(merged.updatedAt).toBe('2026-11-26T00:00:00.000Z')
  })

  it('首次建档时直接使用本批摘要', () => {
    const merged = mergeStyleProfile(
      null,
      {
        summary: '表达温和，常主动关心对方。',
        language: [],
        communication: [
          {
            text: '常用“你吃饭了吗”表达关心',
            basis: 'observed',
            frequency: '多次出现',
            scenario: '日常关心',
            evidenceIds: ['m-1'],
            confidence: 'high',
          },
        ],
        stability: { stable: [], situational: [], frequent: [], insufficient: [] },
        unknown: [],
      },
      '2026-11-26T00:00:00.000Z',
    )
    expect(merged.summary).toBe('表达温和，常主动关心对方。')
    expect(merged.communication).toHaveLength(1)
    expect(merged.language).toHaveLength(0)
  })
})
