import { describe, expect, it } from 'vitest'

import { normalizeAnalysisText } from '@/features/analysis/analysis-text'
import { estimateMessagesTokens } from '@/features/analysis/capacity'
import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { renderTranscript } from '@/features/analysis/transcript'

function message(overrides: Partial<AnalysisSourceMessage>): AnalysisSourceMessage {
  return {
    id: 'm-1',
    externalId: null,
    sender: '对方',
    senderIsSelf: false,
    timestamp: 1_700_000_000_000,
    timeLabel: '2026-01-01 10:00',
    text: '',
    ...overrides,
  }
}

describe('AI 分析输入的文本标准化', () => {
  it('各类非文本消息只保留最短标记', () => {
    const cases = [
      { kind: 'voice', label: '语音' },
      { kind: 'image', label: '图片' },
      { kind: 'video', label: '视频' },
      { kind: 'sticker', label: '表情包' },
      { kind: 'file', label: '文件' },
    ] as const
    for (const item of cases) {
      expect(
        normalizeAnalysisText(
          message({ kind: item.kind, text: '[媒体] 本轮不上传媒体文件，媒体内容不参与分析' }),
        ),
      ).toBe(item.label)
    }
  })

  it('app / system 消息按原始类型名细分转账、红包、位置、通话、撤回与拍一拍', () => {
    expect(normalizeAnalysisText(message({ kind: 'app', typeName: '微信转账' }))).toBe('转账')
    expect(normalizeAnalysisText(message({ kind: 'app', typeName: '微信红包' }))).toBe('红包')
    expect(normalizeAnalysisText(message({ kind: 'app', typeName: '位置' }))).toBe('位置')
    expect(normalizeAnalysisText(message({ kind: 'app', typeName: '语音通话' }))).toBe('通话')
    expect(normalizeAnalysisText(message({ kind: 'system', typeName: '撤回消息' }))).toBe(
      '撤回消息',
    )
    expect(normalizeAnalysisText(message({ kind: 'system', typeName: '拍一拍' }))).toBe('拍一拍')
  })

  it('删除冗余说明，但完整保留普通文本', () => {
    expect(
      normalizeAnalysisText(
        message({ kind: 'text', text: '今天有点累，晚点再聊（媒体内容不参与分析）' }),
      ),
    ).toBe('今天有点累，晚点再聊')
    // 整条只有系统说明时不再输出正文。
    expect(normalizeAnalysisText(message({ kind: 'text', text: '本轮不上传媒体文件' }))).toBe('')
    const original = '周末一起去爬山吗？我看到有条新路线，难度不高。'
    expect(normalizeAnalysisText(message({ kind: 'text', text: original }))).toBe(original)
  })

  it('整行媒体占位符识别为最短标记，带说明文字的普通文本不被误删', () => {
    expect(normalizeAnalysisText(message({ kind: 'text', text: '[图片]' }))).toBe('图片')
    expect(
      normalizeAnalysisText(message({ kind: 'text', text: '[视频] 本轮不上传媒体文件' })),
    ).toBe('视频')
    expect(normalizeAnalysisText(message({ kind: 'text', text: '[图片] 今天拍的日落' }))).toBe(
      '[图片] 今天拍的日落',
    )
  })

  it('渲染分析文本时保留原始消息 ID、时间与顺序，连续非文本不合并', () => {
    const messages = [
      message({
        id: 'm-1',
        sender: '我',
        senderIsSelf: true,
        timeLabel: '2026-01-01 10:00',
        text: '早',
      }),
      message({ id: 'm-2', kind: 'image', text: '[图片] 未导入媒体内容' }),
      message({ id: 'm-3', kind: 'image', text: '[图片] 本轮不上传媒体文件' }),
      message({ id: 'm-4', kind: 'voice', typeName: '语音', text: '[语音]' }),
    ]

    const transcript = renderTranscript(messages)
    expect(transcript).toContain('[m-1] 2026-01-01 10:00 我：早')
    expect(transcript).toContain('[m-2] 2026-01-01 10:00 对方：图片')
    expect(transcript).toContain('[m-3] 2026-01-01 10:00 对方：图片')
    expect(transcript).toContain('[m-4] 2026-01-01 10:00 对方：语音')
    expect(transcript.split('\n')).toHaveLength(4)
    expect(transcript).not.toContain('本轮不上传媒体文件')
    expect(transcript).not.toContain('未导入媒体内容')
  })

  it('Token 估算按标准化后的文本计算', () => {
    const noisy = message({
      kind: 'image',
      text: '[图片] 本轮不上传媒体文件，媒体内容不参与分析，不支持文本分析',
    })
    const plain = message({ kind: 'image', text: '图片' })
    expect(estimateMessagesTokens([noisy])).toBe(estimateMessagesTokens([plain]))
  })
})
