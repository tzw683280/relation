import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CloudReportContent } from '@/features/analysis/cloud-analysis'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import {
  buildAdvisorPrompt,
  buildReportDigest,
  parseAdvisorReply,
  requestAdvisorReply,
  toAdvisorReport,
} from '@/features/advisor/ai'
import type { CloudReport } from '@/features/reports/cloud'

const content: CloudReportContent = {
  version: 2,
  headline: '互动稳定但表达偏含蓄',
  overview: '两人日常有来有往，遇到分歧时倾向回避。',
  sections: [
    {
      key: 'communication',
      title: '沟通方式',
      claims: [
        {
          id: 'c1',
          conclusion: '对方常用简短回复',
          judgement: 'fact',
          note: '多次出现单字回复',
          evidence: [],
        },
        {
          id: 'c2',
          conclusion: '用户更常主动发起话题',
          judgement: 'inference',
          note: '近一个月多数话题由用户开启',
          evidence: [],
        },
      ],
    },
  ],
  limitations: ['样本仅覆盖最近三个月'],
  segments: [],
  droppedClaims: 0,
  scope: {
    contactId: 'contact-1',
    contactName: '小林',
    conversationId: 'conv-1',
    conversationTitle: '与小林',
    isGroup: false,
    totalMessages: 120,
    analyzedMessages: 120,
    firstAt: 1_700_000_000_000,
    lastAt: 1_700_500_000_000,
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

const report: CloudReport = {
  id: 'report-1',
  contactId: 'contact-1',
  conversationId: 'conv-1',
  projectId: null,
  title: '小林 · 关系报告',
  content,
  modelProvider: 'deepseek',
  modelName: 'deepseek-flash',
  status: 'completed',
  reportKind: 'single',
  sourceReportIds: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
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

function completion(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: () => Promise.resolve(JSON.stringify(payload)),
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('报告背景', () => {
  it('只映射可用报告，并读取联系人信息', () => {
    expect(toAdvisorReport(report)).toMatchObject({
      id: 'report-1',
      contactName: '小林',
      title: '小林 · 关系报告',
    })
    expect(toAdvisorReport({ ...report, content: null })).toBeNull()
    expect(toAdvisorReport({ ...report, content: { headline: 'x' } })).toBeNull()
  })

  it('摘要包含整体概况与分区结论，不包含原始聊天', () => {
    const digest = buildReportDigest(content)
    expect(digest).toContain('互动稳定但表达偏含蓄')
    expect(digest).toContain('沟通方式')
    expect(digest).toContain('对方常用简短回复')
    expect(digest).toContain('样本仅覆盖最近三个月')
    expect(digest).not.toContain('原始聊天记录全文')
  })
})

describe('顾问提示词', () => {
  it('选择报告时发送报告摘要，并保留真实问题与补充信息', () => {
    const prompt = buildAdvisorPrompt({
      report: { title: report.title, createdAt: report.createdAt, content },
      problem: '我不知道怎么回复她',
      otherMessage: '她刚说：最近有点累',
      intent: '我想关心她但不想显得黏人',
    })
    expect(prompt.user).toContain('【关系报告背景】')
    expect(prompt.user).toContain('对方常用简短回复')
    expect(prompt.user).toContain('我不知道怎么回复她')
    expect(prompt.user).toContain('最近有点累')
    expect(prompt.user).toContain('不想显得黏人')
    expect(prompt.system).toContain('只输出一个 JSON 对象')
  })

  it('没有报告时明确说明缺少关系背景，不能假装了解过去', () => {
    const prompt = buildAdvisorPrompt({ report: null, problem: '怎么开口' })
    expect(prompt.user).toContain('没有选择关系报告')
    expect(prompt.user).toContain('不得假装了解他们的历史')
  })

  it('连续咨询会带上此前的对话，但不重复整份报告分析', () => {
    const prompt = buildAdvisorPrompt({
      report: null,
      problem: '如果对方继续回避怎么办',
      history: [
        { id: 'm1', role: 'user', at: 1, text: '我想重新开始聊天' },
        {
          id: 'm2',
          role: 'assistant',
          at: 2,
          text: '可以先从具体的小事聊起。',
          replies: [{ style: 'natural', text: '最近看到你提到的那家店，去试了吗？' }],
        },
      ],
    })
    expect(prompt.user).toContain('此前咨询记录')
    expect(prompt.user).toContain('我想重新开始聊天')
    expect(prompt.user).toContain('最近看到你提到的那家店')
  })
})

describe('响应解析', () => {
  it('解析分析与多风格回复，兼容代码围栏和中文风格', () => {
    const result = parseAdvisorReply(
      `\`\`\`json\n${JSON.stringify({
        message: '可以先把你的担心说清楚。',
        analysis: {
          goal: '表达关心',
          situation: '对方最近回复变慢',
          gap: '双方都在猜对方的意思',
          impact: '直接追问可能让对方有压力',
          risks: ['连续追问'],
          nextSteps: ['先表达理解', '再说明自己的需求'],
          uncertainty: ['不知道对方最近的具体压力'],
        },
        replies: [
          { style: '温和', text: '最近感觉你有点累，如果需要我做什么可以说。' },
          { style: 'direct', text: '我想知道你现在最需要的是什么。' },
        ],
      })}\n\`\`\``,
    )
    expect(result.message).toContain('担心')
    expect(result.analysis?.nextSteps).toHaveLength(2)
    expect(result.replies).toHaveLength(2)
    expect(result.replies[0]?.style).toBe('gentle')
    expect(result.replies[1]?.style).toBe('direct')
  })

  it('没有可用内容时明确失败，不生成空建议', () => {
    expect(() => parseAdvisorReply('不是 JSON')).toThrow(/JSON/)
    expect(() => parseAdvisorReply(JSON.stringify({ message: '', replies: [] }))).toThrow()
  })
})

describe('真实请求链路', () => {
  it('通过统一封装发送报告摘要与问题，并返回解析结果', async () => {
    const fetchMock = vi.fn(() =>
      completion({
        choices: [
          {
            message: {
              content: JSON.stringify({
                message: '先把你的真实想法说清楚。',
                analysis: null,
                replies: [{ style: 'natural', text: '我刚才可能没说清楚，我其实是想……' }],
              }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await requestAdvisorReply({
      provider,
      report: { title: report.title, createdAt: report.createdAt, content },
      problem: '我该怎么回复',
    })

    expect(result.replies[0]?.text).toContain('我刚才可能没说清楚')
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>
    }
    const userPrompt = body.messages.find((item) => item.role === 'user')?.content ?? ''
    expect(userPrompt).toContain('报告标题')
    expect(userPrompt).toContain('我该怎么回复')
    expect(body.messages.find((item) => item.role === 'system')?.content).toContain('沟通顾问')
  })
})
