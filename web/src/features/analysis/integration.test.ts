import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  cloudSectionKeys,
  generateReport,
  integrateReports,
  type CloudReportContent,
  type IntegrationReportInput,
  type ReportSection,
} from '@/features/analysis/cloud-analysis'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'

function response(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: () => Promise.resolve(JSON.stringify(payload)),
  } as unknown as Response
}

const provider: ResolvedAnalysisProvider = {
  config: {
    providerId: 'deepseek',
    apiKey: 'sk-test',
    model: 'deepseek-flash',
    updatedAt: new Date().toISOString(),
  },
  providerName: 'DeepSeek',
  model: 'deepseek-flash',
}

function section(key: ReportSection['key'], title: string): ReportSection {
  return {
    key,
    title,
    claims: [
      {
        id: `${key}-1`,
        conclusion: `${title}的结论`,
        judgement: 'fact',
        evidence: [
          {
            messageId: 'm-1',
            externalId: null,
            sender: '我',
            timestamp: 1_700_000_000_000,
            timeLabel: '2026-01-01 10:00',
            text: '原始证据片段',
          },
        ],
      },
    ],
  }
}

function report(index: number, overviewRepeat = 1): IntegrationReportInput {
  const content: CloudReportContent = {
    version: 2,
    headline: `第 ${index} 批标题`,
    overview: '这一阶段的关系概况。'.repeat(overviewRepeat),
    sections: [section('overview', '双方关系概况'), section('conflicts', '矛盾与问题')],
    limitations: ['样本有限'],
    segments: [],
    droppedClaims: 0,
    scope: {
      contactId: null,
      contactName: '小明',
      conversationId: null,
      conversationTitle: '聊天记录',
      isGroup: false,
      totalMessages: 100 * index,
      analyzedMessages: 100,
      firstAt: 1_700_000_000_000 + index * 1_000_000,
      lastAt: 1_700_000_000_000 + index * 1_000_000 + 500_000,
    },
    model: {
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      model: 'deepseek-flash',
      latencyMs: 1,
      generatedAt: Date.now(),
      mode: 'live',
    },
  }
  return {
    id: `report-${index}`,
    title: `第 ${index} 批报告`,
    content,
    createdAt: new Date().toISOString(),
  }
}

function mergedReply(headline: string) {
  return response({
    choices: [
      {
        message: {
          content: JSON.stringify({
            headline,
            overview: '整合后的整体关系概况。',
            sections: [
              {
                key: 'overview',
                claims: [
                  {
                    id: 'c1',
                    conclusion: '关系整体稳定',
                    judgement: 'fact',
                    evidenceMessageIds: ['m-1'],
                  },
                ],
              },
            ],
            limitations: [],
          }),
        },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('单份报告的证据降级', () => {
  it('保留有分段依据的推断、降级无法匹配的推断，并过滤无依据的事实', async () => {
    const fixture = report(1).content
    const message = {
      id: 'm-1',
      externalId: null,
      sender: '我',
      senderIsSelf: true,
      timestamp: 1,
      timeLabel: '已知时间',
      text: '原始对话不应再次发送',
    }
    const fetchMock = vi.fn(() =>
      response({
        choices: [
          {
            message: {
              content: JSON.stringify({
                sections: [
                  {
                    key: 'interaction',
                    claims: [
                      {
                        id: 'pattern',
                        conclusion: '可能存在规律',
                        judgement: 'inference',
                        contextSegments: [1],
                        note: '依据重复出现的问候与回应',
                        evidenceMessageIds: ['伪造'],
                      },
                      {
                        id: 'unknown',
                        conclusion: '尚待核实的观察',
                        judgement: 'inference',
                        contextSegments: [9],
                      },
                      {
                        id: 'fact',
                        conclusion: '未能核实的事实',
                        judgement: 'fact',
                        evidenceMessageIds: ['不存在'],
                      },
                    ],
                  },
                ],
              }),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReport({
      provider,
      messages: [message],
      scope: fixture.scope,
      subject: '双方',
      sourceLabel: '本机',
      memories: [
        { from: 0, to: 1, fromAt: 1, toAt: 1, observations: ['反复问候并回应'], claims: [] },
      ],
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(result.report.sections.find((item) => item.key === 'interaction')?.claims).toMatchObject(
      [
        { id: 'pattern', judgement: 'inference', evidence: [] },
        { id: 'unknown', judgement: 'inference', evidence: [] },
        { id: 'fact', judgement: 'inference', evidence: [] },
      ],
    )
    expect(result.report.droppedClaims).toBe(0)
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(message.text)
  })

  it('没有可证实的维度仍能保存有限结论，不重复请求模型', async () => {
    const fetchMock = vi.fn(() =>
      response({
        choices: [
          {
            message: {
              content: JSON.stringify({ sections: [], limitations: ['当前无法确认长期趋势'] }),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const result = await generateReport({
      provider,
      messages: [],
      scope: report(1).content.scope,
      subject: '双方',
      sourceLabel: '本机',
      memories: [],
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(result.report.overview).toContain('这次分析已经完成')
    expect(result.report.limitations).toContain('当前无法确认长期趋势')
  })
})

describe('多报告整合', () => {
  it('两份报告只需一次模型请求，且结果保留跨报告证据', async () => {
    const fetchMock = vi.fn(() => mergedReply('整合标题'))
    vi.stubGlobal('fetch', fetchMock)

    const result = await integrateReports({
      provider,
      reports: [report(1), report(2)],
      projectTitle: '与小明的关系',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> }
    const userPrompt = body.messages.find((message) => message.role === 'user')?.content ?? ''
    expect(userPrompt).toContain('第 1 批报告')
    expect(userPrompt).toContain('第 2 批报告')
    expect(userPrompt).not.toContain('下面是按时间顺序整理的完整聊天记录')

    expect(result.report.integration?.sourceReportIds).toEqual(['report-1', 'report-2'])
    expect(result.report.scope.analyzedMessages).toBe(200)
    const claims = result.report.sections.flatMap((item) => item.claims)
    expect(claims.some((claim) => claim.evidence[0]?.messageId === 'm-1')).toBe(true)
  })

  it('报告过多超出上下文时先分组整合，再做最终综合', async () => {
    let call = 0
    const fetchMock = vi.fn(() => {
      call += 1
      return mergedReply(call === 1 || call === 2 ? '分组整合' : '最终整合')
    })
    vi.stubGlobal('fetch', fetchMock)

    const reports = Array.from({ length: 4 }, (_, index) => {
      const item = report(index + 1)
      item.content.sections = cloudSectionKeys.map((key) => ({
        key,
        title: key,
        claims: [0, 1, 2].map((rank) => ({
          id: `${key}-${rank}`,
          conclusion: `${key} 的长结论`.repeat(40),
          judgement: 'fact' as const,
          evidence: [
            {
              messageId: 'm-1',
              externalId: null,
              sender: '我',
              timestamp: 1_700_000_000_000,
              timeLabel: '2026-01-01 10:00',
              text: '原始证据片段',
            },
          ],
        })),
      }))
      return item
    })
    const result = await integrateReports({
      // 未登记上下文的模型使用保守容量，确保输入确实超出预算，从而验证分组压缩路径。
      provider: { ...provider, model: 'local-small-model' },
      reports,
      projectTitle: '与小明的关系',
    })

    // 先分组压缩，再对分组结果做最终综合；不会重新读取原始聊天记录。
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(result.report.integration?.sourceReportIds).toEqual([
      'report-1',
      'report-2',
      'report-3',
      'report-4',
    ])
    expect(result.report.headline).toBe('最终整合')
  })

  it('少于两份报告时直接拒绝，不调用模型', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      integrateReports({ provider, reports: [report(1)], projectTitle: '项目' }),
    ).rejects.toMatchObject({ kind: 'insufficient' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
