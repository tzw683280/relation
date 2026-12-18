import { describe, expect, it } from 'vitest'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { DAY_MS } from '@/features/archive/signals'
import {
  buildRelationSnapshot,
  buildStyleSnapshot,
  collectRelationHistory,
  collectStyleHistory,
  METRIC_VERSION,
  readRelationSnapshot,
  readStyleSnapshot,
} from '@/features/archive/snapshots'
import type { ArchiveBaseline, ArchiveStageRecord } from '@/features/archive/types'

const BASE = Date.UTC(2026, 2, 1, 9)

function message(
  id: string,
  day: number,
  offsetMinutes: number,
  senderIsSelf: boolean,
  text: string,
): AnalysisSourceMessage {
  return {
    id,
    externalId: null,
    sender: senderIsSelf ? '我' : '对方',
    senderIsSelf,
    timestamp: BASE + day * DAY_MS + offsetMinutes * 60_000,
    timeLabel: `2026-03-${String(day + 1).padStart(2, '0')} 09:00`,
    text,
    kind: 'text',
  }
}

function messagesOf(days: number): AnalysisSourceMessage[] {
  const messages: AnalysisSourceMessage[] = []
  for (let day = 0; day < days; day += 1) {
    messages.push(message(`self-${day}`, day, 0, true, '今天的方案写完了，晚上一起吃饭'))
    messages.push(message(`contact-${day}`, day, 20, false, '好的，辛苦了，注意休息'))
  }
  return messages
}

function baselineOf(overrides: Partial<ArchiveBaseline> = {}): ArchiveBaseline {
  return {
    version: 1,
    contactName: '测试联系人',
    createdAt: '2026-03-01T09:00:00.000Z',
    sourceReportId: null,
    analyzedMessages: 0,
    firstAt: BASE,
    lastAt: BASE + 9 * DAY_MS + 20 * 60_000,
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
    createdAt: '2026-03-11T09:00:00.000Z',
    ...overrides,
  }
}

describe('关系 / 风格快照', () => {
  it('快照保存六维、样本量、证据消息 ID 与指标版本', () => {
    const messages = messagesOf(12)
    const snapshot = buildRelationSnapshot(messages, {
      from: BASE,
      to: BASE + 9 * DAY_MS + 20 * 60_000,
      label: '初始基线（报告范围）',
      derived: false,
    })
    expect(snapshot.metricVersion).toBe(METRIC_VERSION)
    expect(snapshot.dimensions).toHaveLength(6)
    expect(snapshot.window.textMessages).toBe(20)
    for (const dimension of snapshot.dimensions) {
      expect(dimension.sample).toBeGreaterThan(0)
      expect(Array.isArray(dimension.evidenceIds)).toBe(true)
    }
    const emotion = snapshot.dimensions.find((item) => item.key === 'emotion')
    expect(
      emotion?.evidenceIds.every((id) => id.startsWith('contact-') || id.startsWith('self-')),
    ).toBe(true)
  })

  it('基线快照优先使用已保存结果，旧阶段标注为回溯计算', () => {
    const messages = messagesOf(30)
    const baseline = baselineOf()
    const baselineSnapshot = buildRelationSnapshot(messages, {
      from: BASE,
      to: baseline.lastAt,
      label: '初始基线（报告范围）',
      derived: false,
    })
    baseline.metricSnapshot = baselineSnapshot

    const stage1 = stageOf({
      id: 'stage-1',
      stageIndex: 1,
      messageIds: messages
        .filter((item) => item.id.endsWith('-12') || item.id.endsWith('-13'))
        .map((item) => item.id),
      rangeStart: new Date(BASE + 12 * DAY_MS).toISOString(),
      rangeEnd: new Date(BASE + 13 * DAY_MS + 20 * 60_000).toISOString(),
    })
    const stage2 = stageOf({
      id: 'stage-2',
      stageIndex: 2,
      messageIds: messages
        .filter((item) => !item.id.match(/-([0-9]|1[01])$/))
        .map((item) => item.id),
      rangeStart: new Date(BASE + 20 * DAY_MS).toISOString(),
      rangeEnd: new Date(BASE + 29 * DAY_MS + 20 * 60_000).toISOString(),
    })
    stage2.changeSummary = {
      metricSnapshot: buildRelationSnapshot(messages, {
        from: BASE + 20 * DAY_MS,
        to: BASE + 29 * DAY_MS + 20 * 60_000,
        label: '阶段 2（已分析新增消息）',
        derived: false,
      }),
    }

    const history = collectRelationHistory(messages, baseline, [stage1, stage2])
    expect(history.map((point) => point.id)).toEqual(['baseline', 'stage-1', 'stage-2'])
    expect(history[0]?.source).toBe('saved')
    expect(history[1]?.source).toBe('derived')
    expect(history[2]?.source).toBe('saved')
    expect(history[0]?.metrics).toHaveLength(6)
    expect(history[1]?.metrics).toHaveLength(6)

    // 新阶段出现后，旧阶段快照仍然保留。
    const laterHistory = collectRelationHistory(messages, baseline, [
      stage1,
      stage2,
      stageOf({ id: 'stage-3', stageIndex: 3 }),
    ])
    expect(laterHistory.some((point) => point.id === 'stage-1')).toBe(true)
    expect(laterHistory.some((point) => point.id === 'stage-2')).toBe(true)
  })

  it('baseline 类型阶段不重复计入历史阶段', () => {
    const messages = messagesOf(10)
    const baseline = baselineOf()
    const baselineStage = stageOf({
      id: 'stage-baseline',
      stageIndex: 1,
      kind: 'baseline',
      rangeStart: new Date(BASE).toISOString(),
      rangeEnd: new Date(BASE + 9 * DAY_MS + 20 * 60_000).toISOString(),
    })
    const history = collectRelationHistory(messages, baseline, [baselineStage])
    expect(history.map((point) => point.id)).toEqual(['baseline'])

    const styleHistory = collectStyleHistory(messages, baseline, [baselineStage], 'contact-1')
    expect(styleHistory.some((point) => point.id === 'style-stage-baseline')).toBe(false)
  })

  it('没有新消息时不虚构“当前最新”点位', () => {
    const messages = messagesOf(10)
    const baseline = baselineOf()
    const history = collectRelationHistory(messages, baseline, [])
    expect(history.map((point) => point.id)).toEqual(['baseline'])
  })

  it('双方风格快照按发送者分别保存证据', () => {
    const messages = messagesOf(12)
    const snapshot = buildStyleSnapshot(messages, {
      contactId: 'contact-1',
      stageId: null,
      window: {
        from: null,
        to: BASE + 11 * DAY_MS + 20 * 60_000,
        label: '初始基线时段',
        derived: false,
      },
    })
    expect(snapshot.kind).toBe('style')
    expect(snapshot.contactId).toBe('contact-1')
    expect(snapshot.metricVersion).toBe(METRIC_VERSION)
    expect(snapshot.self.textMessages).toBe(12)
    expect(snapshot.contact.textMessages).toBe(12)

    const selfCare = snapshot.self.dimensions.find((item) => item.key === 'care')
    const contactCare = snapshot.contact.dimensions.find((item) => item.key === 'care')
    expect(selfCare?.value).toBe(0)
    expect(contactCare?.value).toBe(100)
    expect(contactCare?.evidenceIds.every((id) => id.startsWith('contact-'))).toBe(true)
  })

  it('风格历史包含基线、阶段与当前累计，旧版本仍可追踪', () => {
    const messages = messagesOf(30)
    const baseline = baselineOf()
    baseline.styleSnapshot = buildStyleSnapshot(messages, {
      contactId: 'contact-1',
      stageId: null,
      window: { from: null, to: baseline.lastAt, label: '初始基线时段', derived: false },
    })
    const stage2 = stageOf({
      id: 'stage-2',
      stageIndex: 2,
      messageIds: messages
        .filter((item) => !item.id.match(/-([0-9]|1[01])$/))
        .map((item) => item.id),
      rangeEnd: new Date(BASE + 29 * DAY_MS + 20 * 60_000).toISOString(),
    })
    stage2.changeSummary = {
      styleSnapshot: buildStyleSnapshot(messages, {
        contactId: 'contact-1',
        stageId: 'stage-2',
        window: {
          from: null,
          to: BASE + 29 * DAY_MS + 20 * 60_000,
          label: '截至阶段 2',
          derived: false,
        },
      }),
    }

    const history = collectStyleHistory(messages, baseline, [stage2], 'contact-1')
    expect(history.map((point) => point.id)).toEqual([
      'style-baseline',
      'style-stage-2',
      'style-live',
    ])
    expect(history[0]?.source).toBe('saved')
    expect(history[1]?.source).toBe('saved')
    expect(history[2]?.source).toBe('live')
    expect(history[1]?.comparison.contact.sample.textMessages).toBe(30)
    expect(history[1]?.comparison.self.sample.textMessages).toBe(30)
  })

  it('损坏或不完整的快照不会被当作有效快照', () => {
    expect(readRelationSnapshot(null)).toBeNull()
    expect(readRelationSnapshot({ kind: 'relation', metricVersion: 1 })).toBeNull()
    expect(
      readRelationSnapshot({
        kind: 'relation',
        metricVersion: 1,
        generatedAt: '2026-03-01T00:00:00.000Z',
        window: { from: null, to: null, textMessages: 0, label: 'x', derived: true },
        dimensions: [{ key: 'initiative', value: 12 }],
      }),
    ).toBeNull()
    expect(readStyleSnapshot({ kind: 'style' })).toBeNull()
  })
})
