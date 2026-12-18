import { describe, expect, it } from 'vitest'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import type { ArchiveBaseline, ArchiveStageRecord } from '@/features/archive/types'
import { DAY_MS } from '@/features/archive/signals'
import { buildTimeline } from '@/features/archive/timeline'

const BASE = Date.UTC(2026, 0, 5, 10)

function message(
  id: string,
  dayOffset: number,
  hour: number,
  senderIsSelf: boolean,
  text: string,
): AnalysisSourceMessage {
  const timestamp = BASE + dayOffset * DAY_MS + hour * 3_600_000
  return {
    id,
    externalId: null,
    sender: senderIsSelf ? '我' : '对方',
    senderIsSelf,
    timestamp,
    timeLabel: `第 ${dayOffset + 1} 天`,
    text,
    kind: 'text',
  }
}

function baselineOf(overrides: Partial<ArchiveBaseline> = {}): ArchiveBaseline {
  return {
    version: 1,
    contactName: '测试联系人',
    createdAt: '2026-01-05T10:00:00.000Z',
    sourceReportId: null,
    analyzedMessages: 0,
    firstAt: null,
    lastAt: null,
    interaction: [],
    initiative: [],
    style: [],
    emotion: [],
    needs: [],
    mismatches: [],
    events: [],
    currentState: '',
    evidenceIds: [],
    limitations: [],
    ...overrides,
  }
}

function stageOf(overrides: Partial<ArchiveStageRecord> = {}): ArchiveStageRecord {
  return {
    id: 'stage-1',
    archiveId: 'archive-1',
    contactId: 'contact-1',
    stageIndex: 1,
    kind: 'incremental',
    rangeStart: null,
    rangeEnd: null,
    messageCount: 0,
    duplicateCount: 0,
    changeLevel: 'partial',
    changeSummary: null,
    reportId: null,
    provider: null,
    model: null,
    status: 'completed',
    batchKey: null,
    messageIds: [],
    reportContent: null,
    lastError: null,
    reportLinkSource: null,
    createdAt: '2026-01-20T10:00:00.000Z',
    ...overrides,
  }
}

function richMessages(): AnalysisSourceMessage[] {
  const messages: AnalysisSourceMessage[] = []
  for (let day = 0; day < 5; day += 1) {
    for (let index = 0; index < 9; index += 1) {
      messages.push(
        message(
          `dev-${day}-${index}`,
          day,
          9 + index,
          index % 2 === 0,
          '今天上班有点忙，晚上吃了面',
        ),
      )
    }
  }
  messages.push(
    message('c-1', 14, 20, true, '你是不是生气了'),
    message('c-2', 14, 21, false, '没有，就是有点不满'),
    message('c-3', 14, 22, true, '对不起，是我误会了'),
    message('n-1', 21, 22, false, '最近有点想你，想见面'),
    message('n-2', 22, 9, false, '有空吗，想聊聊'),
    message('n-3', 23, 10, true, '当然，晚上陪你'),
  )
  for (let index = 0; index < 4; index += 1) {
    messages.push(message(`resume-${index}`, 60, 10 + index, index % 2 === 0, '好久没联系了'))
  }
  return messages
}

describe('关系事件时间线', () => {
  it('即使没有重大转折，也能识别发展、冲突、需求与停联恢复事件', () => {
    const messages = richMessages()
    const events = buildTimeline({ messages, stages: [], baseline: baselineOf() })
    const types = new Set(events.map((event) => event.type))
    expect(types.has('development')).toBe(true)
    expect(types.has('conflict')).toBe(true)
    expect(types.has('need')).toBe(true)
    expect(types.has('turning')).toBe(true)

    const ids = new Set(messages.map((item) => item.id))
    for (const event of events) {
      expect(event.evidenceIds.length).toBeGreaterThan(0)
      expect(event.evidenceIds.every((id) => ids.has(id))).toBe(true)
      expect(event.summary.length).toBeGreaterThan(0)
    }
    expect(events.some((event) => event.important)).toBe(true)
  })

  it('消息太少时不生成虚构事件', () => {
    const messages = [
      message('a', 0, 9, false, '早'),
      message('b', 0, 10, true, '早'),
      message('c', 1, 10, true, '在忙'),
    ]
    expect(buildTimeline({ messages, stages: [], baseline: baselineOf() })).toEqual([])
  })

  it('合并阶段报告的模型事件，并保留可回查证据', () => {
    const messages = richMessages()
    const stage = stageOf({
      rangeStart: new Date(BASE + 14 * DAY_MS).toISOString(),
      rangeEnd: new Date(BASE + 15 * DAY_MS).toISOString(),
      changeLevel: 'significant',
      changeSummary: {
        level: 'significant',
        summary: '出现一次明显分歧并修复',
        dimensions: [],
        events: [
          {
            title: '一次分歧后主动修复',
            at: BASE + 14 * DAY_MS + 22 * 3_600_000,
            summary: '双方在同一晚解释并道歉。',
            evidenceIds: ['c-1', 'c-3'],
            confidence: 'high',
            type: 'conflict',
            impact: 'neutral',
            important: true,
          },
        ],
      },
    })
    const events = buildTimeline({ messages, stages: [stage], baseline: baselineOf() })
    const stageEvent = events.find((event) => event.source === 'stage')
    expect(stageEvent?.title).toBe('一次分歧后主动修复')
    expect(stageEvent?.type).toBe('conflict')
    expect(stageEvent?.important).toBe(true)
    expect(stageEvent?.evidenceIds).toEqual(['c-1', 'c-3'])
    expect(stageEvent?.stageId).toBe('stage-1')
  })

  it('初始基线事件在缺少消息 ID 时明确标记，不伪造证据', () => {
    const baseline = baselineOf({
      events: [{ title: '第一次深入聊天', time: '2025-12', summary: '开始聊到家庭。' }],
    })
    const events = buildTimeline({ messages: richMessages(), stages: [], baseline })
    const baselineEvent = events.find((event) => event.source === 'baseline')
    expect(baselineEvent?.evidenceIds).toEqual([])
    expect(baselineEvent?.confidence).toBe('low')
    expect(baselineEvent?.changeNote).toContain('未随报告保存')
  })
})
