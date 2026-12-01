import { describe, expect, it } from 'vitest'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { computeStyleMetrics } from '@/features/style/metrics'

function message(
  id: string,
  dayOffset: number,
  hour: number,
  senderIsSelf: boolean,
  text: string,
): AnalysisSourceMessage {
  return {
    id,
    externalId: null,
    sender: senderIsSelf ? '我' : '对方',
    senderIsSelf,
    timestamp: new Date(2026, 0, 5 + dayOffset, hour, 0, 0).getTime(),
    timeLabel: `第 ${dayOffset + 1} 天 ${hour}:00`,
    text,
    kind: 'text',
  }
}

describe('人物表达风格指标', () => {
  it('样本不足时不生成量化指标', () => {
    const metrics = computeStyleMetrics([
      message('a', 0, 9, false, '在吗'),
      message('b', 0, 10, true, '在'),
    ])
    expect(metrics.metrics).toEqual([])
    expect(metrics.note).toContain('样本不足')
  })

  it('只统计对方消息，并给出可解释的指标与高频片段', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let day = 0; day < 7; day += 1) {
      for (let index = 0; index < 4; index += 1) {
        messages.push(
          message(
            `other-${day}-${index}`,
            day,
            9 + index,
            false,
            index === 0 ? '好的呀，今天好累' : '好的呀，你呢？',
          ),
        )
        messages.push(message(`self-${day}-${index}`, day, 13 + index, true, '我还好'))
      }
    }

    const metrics = computeStyleMetrics(messages)
    expect(metrics.sample.messages).toBe(28)
    expect(metrics.metrics.length).toBeGreaterThan(5)
    expect(metrics.metrics.find((item) => item.key === 'length')?.value).toBeGreaterThan(0)
    expect(metrics.metrics.find((item) => item.key === 'question')?.value).toBeGreaterThan(0)
    expect(metrics.phrases.some((phrase) => phrase.text.includes('好的'))).toBe(true)
    expect(metrics.phrases.every((phrase) => phrase.count >= 3)).toBe(true)
    expect(metrics.examples.length).toBeGreaterThan(0)
    expect(metrics.examples.every((example) => !example.sender.includes('我'))).toBe(true)
    expect(metrics.scenes.length).toBeGreaterThan(0)
  })

  it('深夜与周末场景按真实时间归类', () => {
    const messages: AnalysisSourceMessage[] = []
    for (let index = 0; index < 12; index += 1) {
      messages.push(
        message(
          `night-${index}`,
          index % 2 === 0 ? 3 : 4,
          23,
          false,
          '还没睡，有点想你',
        ),
      )
    }
    const metrics = computeStyleMetrics(messages)
    expect(metrics.scenes.some((scene) => scene.scene.includes('深夜'))).toBe(true)
    expect(metrics.metrics.find((item) => item.key === 'lateNight')?.value).toBe(100)
  })
})
