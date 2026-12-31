/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CloudReportContent } from '@/features/analysis/cloud-analysis'
import { loadArchive } from '@/features/archive/cloud'
import { loadStyle } from '@/features/style/cloud'
import type { CloudContactOverview } from '@/features/import/cloud'
import { chooseNativeExport, writeNativeExport } from './native-save'
import { exportReports } from './report-export'
import { renderReportHtml } from './report-html'
import { renderReportPdf } from './report-pdf'
import type { PreparedReportExport } from './report-export-model'

vi.mock('@/features/archive/cloud', () => ({
  loadArchive: vi.fn(() => Promise.resolve({ item: null, stages: [], orphanReports: [] })),
}))
vi.mock('@/features/style/cloud', () => ({
  loadStyle: vi.fn(() => Promise.resolve({ item: null })),
}))
vi.mock('./native-save', () => ({
  chooseNativeExport: vi.fn(),
  writeNativeExport: vi.fn(),
}))

function content(overrides: Partial<CloudReportContent> = {}): CloudReportContent {
  return {
    version: 2,
    headline: '双方保持稳定往来',
    overview: '近期互动平稳，偶有深入交流。',
    narrative: '从已保存记录看，双方仍在持续沟通。',
    advice: '可以继续用具体问题确认彼此安排。',
    radar: [
      { key: 'activity', label: '互动活跃度', score: 72, reason: '近期联系稳定' },
      { key: 'closeness', label: '情感亲近度', score: 64, reason: '有关心表达' },
      { key: 'investment', label: '双向投入度', score: 58, reason: '双方都会回应' },
      { key: 'fluency', label: '沟通顺畅度', score: 70, reason: '较少误解' },
      { key: 'trust', label: '信任与开放度', score: null, reason: '缺少直接谈及信任的内容' },
      { key: 'stability', label: '关系稳定性', score: 66, reason: '节奏较稳' },
    ],
    sections: [
      {
        key: 'turning_points',
        title: '重要关系转折点',
        claims: [
          {
            id: 't1',
            conclusion: '双方约定了一次见面',
            judgement: 'fact',
            evidence: [
              {
                messageId: 'm1',
                externalId: null,
                sender: '小陈',
                timestamp: 1,
                timeLabel: '2026-12-01 20:00',
                text: '周末有空的话见一面吧',
              },
            ],
          },
        ],
      },
      {
        key: 'communication',
        title: '双方沟通风格',
        claims: [
          {
            id: 'c1',
            conclusion: '对方回复偏简短，但会接住具体问题。',
            judgement: 'inference',
            evidence: [],
          },
        ],
      },
    ],
    limitations: ['本次只覆盖已导入消息。'],
    segments: [],
    droppedClaims: 0,
    scope: {
      contactId: 'c1',
      contactName: '小陈',
      conversationId: 'v1',
      conversationTitle: '单聊',
      isGroup: false,
      totalMessages: 18,
      analyzedMessages: 18,
      firstAt: Date.parse('2026-11-01T00:00:00Z'),
      lastAt: Date.parse('2026-12-01T00:00:00Z'),
    },
    model: {
      providerId: 'kimi',
      providerName: 'Kimi',
      model: 'kimi-k3',
      latencyMs: 0,
      generatedAt: Date.parse('2026-12-02T00:00:00Z'),
      mode: 'live',
    },
    ...overrides,
  }
}

function prepared(overrides: Partial<PreparedReportExport> = {}): PreparedReportExport {
  const report = content()
  return {
    fileTitle: '小陈 · 关系报告',
    generatedAt: '2026-12-23 22:00',
    contact: {
      name: '小陈',
      remark: '同事',
      platformLabel: '微信',
      isGroup: false,
      avatarDataUrl: null,
    },
    reports: [
      {
        id: 'r1',
        title: '阶段报告',
        kind: 'stage',
        kindLabel: '阶段报告',
        createdAt: '2026-12-02 08:00',
        headline: report.headline,
        overview: report.overview,
        narrative: report.narrative,
        advice: report.advice,
        rangeLabel: '2026-11-01 08:00 ~ 2026-12-01 08:00',
        messageCount: 18,
        radar: report.radar ?? [],
        timeline: [
          {
            timeLabel: '2026-12-01 20:00',
            title: '双方约定了一次见面',
            summary: '',
            important: true,
          },
        ],
        portraits: [{ title: '双方沟通与互动', lines: ['对方回复偏简短，但会接住具体问题。'] }],
        sections: [
          {
            title: '双方沟通风格',
            claims: [{ conclusion: '对方回复偏简短，但会接住具体问题。' }],
          },
        ],
        quotes: [
          {
            sender: '小陈',
            timeLabel: '2026-12-01 20:00',
            text: '周末有空的话见一面吧',
          },
        ],
        comparison: [{ label: '互动活跃度', before: '60', after: '72' }],
        limitations: report.limitations,
      },
    ],
    ...overrides,
  }
}

describe('relationship report export', () => {
  it('renders a self-contained HTML reading file and omits missing sections', () => {
    const html = renderReportHtml(
      prepared({
        reports: [
          {
            ...prepared().reports[0]!,
            radar: [],
            quotes: [],
            comparison: [],
            narrative: undefined,
          },
        ],
      }),
      'noncevalue12345678',
    )
    expect(html).toContain('<!doctype html>')
    expect(html).toContain("default-src 'none'")
    expect(html).toContain('小陈')
    expect(html).toContain('关系概览')
    expect(html).not.toContain('六维关系雷达')
    expect(html).not.toContain('典型原文引用')
    expect(html).not.toContain('完整深度分析')
    expect(html).not.toMatch(/https?:\/\//)
    expect(html).not.toContain('<script>')
    expect(html).toContain('nonce="noncevalue12345678"')
  })

  it('escapes report text and keeps quotes only when provided', () => {
    const html = renderReportHtml(
      prepared({
        contact: {
          name: '<script>alert(1)</script>',
          remark: null,
          platformLabel: 'QQ',
          isGroup: false,
          avatarDataUrl: 'https://example.com/a.png',
        },
      }),
      'noncevalue12345678',
    )
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('https://example.com/a.png')
    expect(html).toContain('周末有空的话见一面吧')
    expect(html).toContain('六维关系雷达')
  })

  it('embeds Chinese text in a real PDF instead of a screenshot', async () => {
    const fontBytes = new Uint8Array(
      readFileSync(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          '../../../public/fonts/NotoSansSC-Regular.otf',
        ),
      ),
    )
    const pdf = await renderReportPdf(prepared(), { fontBytes })
    const header = new TextDecoder().decode(pdf.slice(0, 5))
    expect(header).toBe('%PDF-')
    expect(pdf.byteLength).toBeGreaterThan(1000)
    const asLatin = new TextDecoder('latin1').decode(pdf)
    expect(asLatin).not.toContain('/Subtype /Image')
  }, 30000)

  it('chooses a native folder before generating report files', async () => {
    const order: string[] = []
    const write = vi.fn(() => {
      order.push('write')
      return Promise.resolve()
    })
    vi.mocked(chooseNativeExport).mockImplementation(() => {
      order.push('choose')
      return Promise.resolve({ grantId: 'grant', directory: 'D:\\Exports' })
    })
    vi.mocked(writeNativeExport).mockImplementation(async ({ produce, fileName }) => {
      await produce(write)
      return {
        fileName,
        directory: 'D:\\Exports',
        grantId: 'grant',
        openFile: () => Promise.resolve(),
        openFolder: () => Promise.resolve(),
      }
    })
    vi.mocked(loadArchive).mockImplementation(() => {
      order.push('prepare')
      return Promise.resolve({ item: null, stages: [], orphanReports: [] })
    })
    const contact = {
      id: 'c1',
      externalId: 'wxid_demo',
      displayName: '小陈',
      remark: null,
      avatarUrl: null,
      source: 'wechat',
      kind: 'direct',
      conversationIds: ['v1'],
      messageCount: 18,
      lastMessageAt: null,
      reportCount: 1,
    } satisfies CloudContactOverview
    const result = await exportReports({
      token: 'token',
      targets: [
        {
          contact,
          reports: [
            {
              id: 'r1',
              title: '阶段报告',
              kind: 'stage',
              createdAt: '2026-12-02T00:00:00.000Z',
              contactId: 'c1',
              content: content(),
            },
          ],
        },
      ],
      format: 'html',
      options: { anonymous: false, includeAvatar: false, includeQuotes: true },
    })
    expect(order[0]).toBe('choose')
    expect(order).toContain('prepare')
    expect(order.indexOf('choose')).toBeLessThan(order.indexOf('prepare'))
    expect(result.fileName).toContain('.html')
    expect(write).toHaveBeenCalled()
    expect(loadStyle).toHaveBeenCalled()
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})
