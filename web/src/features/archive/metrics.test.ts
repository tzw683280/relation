import { describe, expect, it } from 'vitest'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import type { ArchiveBaseline, ArchiveStageRecord } from '@/features/archive/types'
import { DAY_MS } from '@/features/archive/signals'
import {
  buildRadarComparison,
  computeDimensionMetrics,
  directionOf,
  RADAR_DIMENSION_DEFINITIONS,
} from '@/features/archive/metrics'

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
    timeLabel: `2026-01-${String(5 + dayOffset).padStart(2, '0')} ${String(hour).padStart(2, '0')}:00`,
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

describe('六维指标', () => {
  it('互动频率按跨过的自然日计算，即使会话持续不到 24 小时', () => {
    const midnight = new Date(2026, 0, 6).getTime()
    const messages = Array.from({ length: 12 }, (_, index) => ({
      ...message(`night-${index}`, 0, 0, index % 2 === 0, '晚安'),
      timestamp: midnight + (index - 6) * 60_000,
    }))
    const frequency = computeDimensionMetrics(messages).find(({ key }) => key === 'frequency')
    expect(frequency?.sample.spanDays).toBe(2)
    expect(frequency?.value).toBe(100)
  })

  it('始终返回固定六个维度，且数值在 0-100 之间', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let day = 0; day < 6; day += 1) {
      for (let hour = 9; hour < 15; hour += 1) {
        messages.push(
          message(`m-${day}-${hour}`, day, hour, hour % 2 === 0, '今天工作有点累，你呢？'),
        )
      }
    }
    const metrics = computeDimensionMetrics(messages)
    expect(metrics.map((item) => item.key)).toEqual(
      RADAR_DIMENSION_DEFINITIONS.map((item) => item.key),
    )
    for (const metric of metrics) {
      expect(metric.value).not.toBeNull()
      expect(metric.value).toBeGreaterThanOrEqual(0)
      expect(metric.value).toBeLessThanOrEqual(100)
    }
  })

  it('样本不足时返回证据不足，而不是 0', () => {
    const metrics = computeDimensionMetrics([
      message('a', 0, 9, false, '在吗'),
      message('b', 0, 10, true, '在'),
    ])
    for (const metric of metrics) {
      expect(metric.value).toBeNull()
      expect(metric.confidence).toBe('none')
      expect(metric.evidence).toEqual([])
    }
  })

  it('样本充足但没有冲突信号时，冲突维度为真实的 0，而不是证据不足', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let index = 0; index < 30; index += 1) {
      messages.push(
        message(
          `m-${index}`,
          Math.floor(index / 5),
          9 + (index % 5),
          index % 2 === 0,
          '今天吃了面',
        ),
      )
    }
    const conflict = computeDimensionMetrics(messages).find((item) => item.key === 'conflict')
    expect(conflict?.value).toBe(0)
    expect(conflict?.confidence).not.toBe('none')
  })

  it('方向判断使用固定阈值，无法比较时返回 unknown', () => {
    expect(directionOf(60, 40)).toBe('up')
    expect(directionOf(30, 50)).toBe('down')
    expect(directionOf(41, 40)).toBe('stable')
    expect(directionOf(null, 40)).toBe('unknown')
  })
})

describe('基线 / 当前阶段对比', () => {
  it('基线使用报告范围，当前阶段使用最近完成阶段，证据不跨窗口', () => {
    const messages: AnalysisSourceMessage[] = []
    const baselineDays = 10
    for (let day = 0; day < baselineDays; day += 1) {
      messages.push(message(`base-${day}`, day, 10, day % 3 === 0, '最近还好'))
    }
    for (let day = 20; day < 30; day += 1) {
      for (let hour = 9; hour < 15; hour += 1) {
        messages.push(message(`new-${day}-${hour}`, day, hour, hour % 2 === 0, '想你，今天好累'))
      }
    }
    const baseline = baselineOf({
      firstAt: BASE,
      lastAt: BASE + (baselineDays - 1) * DAY_MS + 10 * 3_600_000,
      analyzedMessages: baselineDays,
    })
    const stage = stageOf({
      rangeStart: new Date(BASE + 20 * DAY_MS).toISOString(),
      rangeEnd: new Date(BASE + 29 * DAY_MS + 20 * 3_600_000).toISOString(),
      messageIds: messages.filter((item) => item.id.startsWith('new-')).map((item) => item.id),
    })

    const comparison = buildRadarComparison(messages, baseline, [stage])
    expect(comparison.baselineWindow.derived).toBe(false)
    expect(comparison.currentWindow.derived).toBe(false)
    expect(comparison.baseline).toHaveLength(6)
    expect(comparison.current).toHaveLength(6)

    const emotion = comparison.current.find((item) => item.key === 'emotion')
    expect(emotion?.direction).toBe('up')
    expect(emotion?.evidence.every((item) => item.messageId.startsWith('new-'))).toBe(true)

    const baseFrequency = comparison.baseline.find((item) => item.key === 'frequency')
    expect(baseFrequency?.evidence.every((item) => item.messageId.startsWith('base-'))).toBe(true)
  })

  it('没有阶段时使用基线之后的消息；没有新增消息则当前维度为证据不足', () => {
    const messages = [message('base-1', 0, 9, false, '早'), message('base-2', 0, 10, true, '早')]
    const baseline = baselineOf({
      firstAt: BASE,
      lastAt: BASE + 3_600_000,
      analyzedMessages: 2,
    })
    const comparison = buildRadarComparison(messages, baseline, [])
    expect(comparison.currentWindow.derived).toBe(true)
    expect(comparison.current.every((item) => item.value === null)).toBe(true)
  })
})
