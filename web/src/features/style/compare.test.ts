import { describe, expect, it } from 'vitest'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { DAY_MS } from '@/features/archive/signals'
import { computeStyleComparison, STYLE_DIMENSION_DEFINITIONS } from '@/features/style/compare'

const BASE = Date.UTC(2026, 1, 2, 9)

function message(
  id: string,
  dayOffset: number,
  offsetMinutes: number,
  senderIsSelf: boolean,
  text: string,
): AnalysisSourceMessage {
  const timestamp = BASE + dayOffset * DAY_MS + offsetMinutes * 60_000
  return {
    id,
    externalId: null,
    sender: senderIsSelf ? '我' : '对方',
    senderIsSelf,
    timestamp,
    timeLabel: `2026-02-${String(2 + dayOffset).padStart(2, '0')} 09:00`,
    text,
    kind: 'text',
  }
}

describe('双方表达风格对比', () => {
  it('严格按发送者拆分，双方各自统计自己的消息', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let day = 0; day < 12; day += 1) {
      messages.push(message(`self-${day}`, day, 0, true, '今天的会议安排好了，下午继续写方案'))
      messages.push(message(`contact-${day}`, day, 30, false, '你还好吗，记得注意休息'))
    }
    const comparison = computeStyleComparison(messages)

    expect(comparison.self.sample.textMessages).toBe(12)
    expect(comparison.contact.sample.textMessages).toBe(12)
    expect(comparison.self.metrics.map((item) => item.key)).toEqual(
      STYLE_DIMENSION_DEFINITIONS.map((item) => item.key),
    )

    expect(comparison.self.metrics.find((item) => item.key === 'initiative')?.value).toBe(100)
    expect(comparison.contact.metrics.find((item) => item.key === 'initiative')?.value).toBe(0)

    expect(comparison.contact.metrics.find((item) => item.key === 'care')?.value).toBe(100)
    expect(comparison.self.metrics.find((item) => item.key === 'care')?.value).toBe(0)

    // 对方 30 分钟内接续，自己隔天才回应。
    expect(comparison.contact.metrics.find((item) => item.key === 'rhythm')?.value).toBe(100)
    expect(comparison.self.metrics.find((item) => item.key === 'rhythm')?.value).toBe(0)
  })

  it('只引用本方的消息作为证据，不混入另一方', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let day = 0; day < 12; day += 1) {
      messages.push(message(`self-${day}`, day, 0, true, '今天有点累，但还好'))
      messages.push(message(`contact-${day}`, day, 20, false, '辛苦啦，早点休息，别熬夜'))
    }
    const comparison = computeStyleComparison(messages)
    const contactCare = comparison.contact.metrics.find((item) => item.key === 'care')
    expect(contactCare?.evidence.length).toBeGreaterThan(0)
    expect(contactCare?.evidence.every((item) => item.messageId.startsWith('contact-'))).toBe(true)

    const selfEvidenceIds = comparison.self.metrics.flatMap((item) =>
      item.evidence.map((evidence) => evidence.messageId),
    )
    expect(selfEvidenceIds.every((id) => id.startsWith('self-'))).toBe(true)
  })

  it('一方样本不足时该方维度显示证据不足，而不是 0', () => {
    const messages: AnalysisSourceMessage[] = [
      message('contact-1', 0, 0, false, '在吗'),
      message('contact-2', 0, 5, false, '今天有空吗'),
      message('contact-3', 0, 9, false, '想聊会天'),
    ]
    for (let index = 0; index < 14; index += 1) {
      messages.push(
        message(`self-${index}`, index, 10, true, index % 2 === 0 ? '在的，刚忙完' : '晚点联系你'),
      )
    }
    const comparison = computeStyleComparison(messages)
    const contactDirectness = comparison.contact.metrics.find((item) => item.key === 'directness')
    const selfDirectness = comparison.self.metrics.find((item) => item.key === 'directness')

    expect(contactDirectness?.value).toBeNull()
    expect(contactDirectness?.confidence).toBe('none')
    expect(selfDirectness?.value).not.toBeNull()
  })

  it('所有量化维度都在 0-100，且丰富度抽样不会超出范围', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let index = 0; index < 800; index += 1) {
      messages.push(
        message(
          `self-${index}`,
          Math.floor(index / 8),
          index,
          index % 2 === 0,
          index % 3 === 0 ? '今天天气不错，出去走走' : '好呀，那我们约在下午三点见',
        ),
      )
    }
    const comparison = computeStyleComparison(messages)
    for (const metric of [...comparison.self.metrics, ...comparison.contact.metrics]) {
      if (metric.value === null) continue
      expect(metric.value).toBeGreaterThanOrEqual(0)
      expect(metric.value).toBeLessThanOrEqual(100)
    }
    const richness = comparison.self.metrics.find((item) => item.key === 'richness')
    expect(richness?.value).not.toBeNull()
    expect(richness?.detail).toContain('300')
  })

  it('时间窗口外的消息不参与计算', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let day = 0; day < 10; day += 1) {
      messages.push(message(`self-${day}`, day, 0, true, '早上好'))
      messages.push(message(`contact-${day}`, day, 10, false, day < 5 ? '早上好呀' : '晚安'))
    }
    const comparison = computeStyleComparison(messages, {
      from: BASE + 5 * DAY_MS,
      to: BASE + 9 * DAY_MS + 20 * 60_000,
      label: '最近 5 天',
    })
    expect(comparison.window.label).toBe('最近 5 天')
    expect(comparison.self.sample.textMessages).toBe(5)
    expect(comparison.contact.sample.textMessages).toBe(5)
    const evidenceIds = [
      ...comparison.self.metrics.flatMap((item) => item.evidence.map((entry) => entry.messageId)),
      ...comparison.contact.metrics.flatMap((item) =>
        item.evidence.map((entry) => entry.messageId),
      ),
    ]
    expect(evidenceIds.every((id) => !/-(0|1|2|3|4)$/.test(id))).toBe(true)
  })
})
