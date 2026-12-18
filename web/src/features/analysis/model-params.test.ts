import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  applyReasoningPolicy,
  applyTemperaturePolicy,
  applyThinkingPolicy,
  outputBudgetFor,
  reasoningEffortFor,
  temperatureParamFor,
  temperaturePolicyFor,
  thinkingBudgetFor,
  thinkingOutputFloor,
  thinkingParamFor,
  thinkingSupportFor,
} from '@/features/analysis/model-params'
import { requestChatCompletion, type ResolvedAnalysisProvider } from '@/features/analysis/provider'
import {
  analyzeChunk,
  generateReport,
  type AnalysisSourceMessage,
} from '@/features/analysis/cloud-analysis'
import type { ChatRequestBody } from '@/features/analysis/context'

function response(payload: unknown, status = 200): Response {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: () => Promise.resolve(raw),
  } as unknown as Response
}

function completion(content: string): Response {
  return response({
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  })
}

function makeBody(model: string): ChatRequestBody {
  return {
    model,
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.2,
    max_tokens: 100,
    stream: false,
  }
}

function sentBody(call: unknown): Record<string, unknown> {
  const [, init] = call as [string, RequestInit]
  return JSON.parse(init.body as string) as Record<string, unknown>
}

const kimiProvider: ResolvedAnalysisProvider = {
  config: {
    providerId: 'kimi',
    apiKey: 'sk-test',
    model: 'kimi-k3',
    updatedAt: new Date().toISOString(),
  },
  providerName: 'Kimi',
  model: 'kimi-k3',
}

const messages: AnalysisSourceMessage[] = Array.from({ length: 6 }, (_, index) => ({
  id: `m-${index}`,
  externalId: null,
  sender: index % 2 === 0 ? '我' : '对方',
  senderIsSelf: index % 2 === 0,
  timestamp: 1_700_000_000_000 + index * 60_000,
  timeLabel: `2026-01-01 10:0${index}`,
  text: '测试消息',
}))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('采样参数兼容规则', () => {
  it('Kimi K3 系列固定 temperature=1', () => {
    expect(temperaturePolicyFor('kimi', 'kimi-k3').kind).toBe('fixed')
    expect(temperatureParamFor('kimi', 'kimi-k3')).toEqual({ temperature: 1 })
    expect(temperatureParamFor('kimi', 'kimi-k3.1-pro')).toEqual({ temperature: 1 })
  })

  it('Kimi K2.5 / K2.6 由供应商按思考模式决定，不发送 temperature', () => {
    expect(temperaturePolicyFor('kimi', 'kimi-k2.5').kind).toBe('provider_choose')
    expect(temperatureParamFor('kimi', 'kimi-k2.5')).toEqual({})
    expect(temperatureParamFor('kimi', 'kimi-k2.6')).toEqual({})
  })

  it('调用方传入的 temperature 在固定温度模型上被官方值覆盖', () => {
    const body = applyTemperaturePolicy(makeBody('kimi-k3'), 'kimi')
    expect(body.temperature).toBe(1)
  })

  it('调用方传入的 temperature 在不适用模型上被移除', () => {
    const body = applyTemperaturePolicy(makeBody('kimi-k2.5'), 'kimi')
    expect('temperature' in body).toBe(false)
  })

  it('其它供应商与其它 Kimi 模型按官方要求处理温度', () => {
    // DeepSeek 思考模式下 temperature 不生效，因此不发送。
    expect(temperatureParamFor('deepseek', 'deepseek-flash')).toEqual({})
    expect(temperatureParamFor('deepseek', 'deepseek-v4-pro')).toEqual({})
    // 智谱 GLM-5.x / 4.7 官方推荐 1.0。
    expect(temperatureParamFor('zhipu', 'glm-5.3')).toEqual({ temperature: 1 })
    expect(temperatureParamFor('zhipu', 'glm-4.7')).toEqual({ temperature: 1 })
    expect(temperatureParamFor('zhipu', 'glm-4.7-flash')).toEqual({ temperature: 1 })
    expect(temperatureParamFor('zhipu', 'glm-4.6')).toEqual({ temperature: 0.2 })
    // 百炼渠道的同名模型按自己的供应商规则处理，不受 Kimi 直连规则影响。
    expect(temperatureParamFor('bailian', 'kimi-k2.5')).toEqual({ temperature: 0.2 })
  })
})

describe('思考强度与输出预算规则', () => {
  it('默认中档映射到官方 high，低/高档分别映射 low / max', () => {
    expect(reasoningEffortFor('kimi', 'kimi-k3')).toBe('high')
    expect(reasoningEffortFor('kimi', 'kimi-k3.1-pro')).toBe('high')
    expect(reasoningEffortFor('deepseek', 'deepseek-flash')).toBe('high')
    expect(reasoningEffortFor('deepseek', 'deepseek-v4-pro')).toBe('high')
    expect(reasoningEffortFor('zhipu', 'glm-5.3')).toBe('high')
    expect(reasoningEffortFor('kimi', 'kimi-k3', 'low')).toBe('low')
    expect(reasoningEffortFor('deepseek', 'deepseek-flash', 'high')).toBe('max')
    const body = applyReasoningPolicy(makeBody('kimi-k3'), 'kimi')
    expect(body.reasoning_effort).toBe('high')
    expect(applyReasoningPolicy(makeBody('kimi-k3'), 'kimi', 'low').reasoning_effort).toBe('low')
  })

  it('百炼使用官方 thinking_budget，不支持时明确降级', () => {
    expect(thinkingSupportFor('bailian', 'qwen4-max')).toBe('budget')
    expect(thinkingBudgetFor('bailian', 'qwen4-max', 'low')).toBe(4_000)
    expect(thinkingBudgetFor('bailian', 'qwen4-max', 'high')).toBe(32_000)
    const body = applyThinkingPolicy(makeBody('qwen4-max'), 'bailian', 'high')
    expect(body.enable_thinking).toBe(true)
    expect(body.thinking_budget).toBe(32_000)
    expect(thinkingSupportFor('bailian', 'qwen3.8-flash')).toBe('budget')
    expect(thinkingSupportFor('zhipu', 'glm-4.7')).toBe('none')
  })

  it('未确认支持的模型不发送 reasoning_effort', () => {
    for (const model of ['kimi-k2.5', 'kimi-k2.6', 'kimi-k2.7-code']) {
      expect(reasoningEffortFor('kimi', model)).toBeNull()
      expect('reasoning_effort' in applyReasoningPolicy(makeBody(model), 'kimi')).toBe(false)
    }
    expect(reasoningEffortFor('zhipu', 'glm-4.7')).toBeNull()
    expect(reasoningEffortFor('bailian', 'qwen4-max')).toBeNull()
  })

  it('思考模型的输出预算不低于保证正文的 16000 token', () => {
    expect(thinkingOutputFloor('kimi', 'kimi-k3')).toBe(16_000)
    expect(thinkingOutputFloor('kimi', 'kimi-k2.6')).toBe(16_000)
    expect(thinkingOutputFloor('deepseek', 'deepseek-flash')).toBe(16_000)
    expect(thinkingOutputFloor('zhipu', 'glm-5.3')).toBe(16_000)
    // 中档：正文 8000 + 思考预留 16000，避免思考挤占正文。
    expect(outputBudgetFor('kimi', 'kimi-k3', 8000)).toBe(24_000)
    expect(outputBudgetFor('deepseek', 'deepseek-flash', 8000)).toBe(24_000)
    // 已申请更大正文预算时按正文 + 思考预留继续叠加。
    expect(outputBudgetFor('kimi', 'kimi-k3', 24_000)).toBe(40_000)
  })

  it('输出预算按模型官方上限收敛，并受剩余上下文约束', () => {
    // 不同模型使用各自的官方输出上限，不共用一个固定值。
    expect(outputBudgetFor('deepseek', 'deepseek-flash', 500_000)).toBe(384_000)
    expect(outputBudgetFor('deepseek', 'deepseek-v4-pro', 500_000)).toBe(384_000)
    expect(outputBudgetFor('kimi', 'kimi-k3', 2_000_000)).toBe(1_048_576)
    expect(outputBudgetFor('kimi', 'kimi-k2.5', 100_000)).toBe(32_768)
    expect(outputBudgetFor('zhipu', 'glm-4.6', 200_000)).toBe(128_000)
    expect(outputBudgetFor('zhipu', 'glm-5.3', 200_000)).toBe(128_000)
    expect(outputBudgetFor('bailian', 'qwen4-max', 200_000)).toBe(131_072)
    // 输入很长时，输出不能让总长度超过上下文。
    expect(outputBudgetFor('deepseek', 'deepseek-flash', 100_000, 900_000)).toBe(98_500)
  })
})

describe('GLM-4.7-Flash 的思考与参数配置', () => {
  it('按官方示例显式开启思考，且不发送未确认的 reasoning_effort', () => {
    expect(thinkingParamFor('zhipu', 'glm-4.7-flash')).toEqual({ type: 'enabled' })
    expect(thinkingParamFor('zhipu', 'glm-4.7')).toBeNull()
    expect(thinkingParamFor('zhipu', 'glm-4.6')).toBeNull()

    const body = applyThinkingPolicy(makeBody('glm-4.7-flash'), 'zhipu')
    expect(body.thinking).toEqual({ type: 'enabled' })
    expect('thinking' in applyThinkingPolicy(makeBody('glm-4.7'), 'zhipu')).toBe(false)
    expect(reasoningEffortFor('zhipu', 'glm-4.7-flash')).toBeNull()
  })

  it('思考模型的阅读预算同样保证正文空间', () => {
    expect(thinkingOutputFloor('zhipu', 'glm-4.7-flash')).toBe(16_000)
  })

  it('真实请求体携带 thinking、temperature=1，并使用 max_tokens', async () => {
    const fetchMock = vi.fn(() => completion('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    await requestChatCompletion({
      config: {
        providerId: 'zhipu',
        apiKey: 'sk-test',
        model: 'glm-4.7-flash',
        updatedAt: new Date().toISOString(),
      },
      body: makeBody('glm-4.7-flash'),
    })

    const sent = sentBody(fetchMock.mock.calls[0])
    expect(sent.model).toBe('glm-4.7-flash')
    expect(sent.thinking).toEqual({ type: 'enabled' })
    expect(sent.temperature).toBe(1)
    expect(sent.max_tokens).toBe(100)
    expect('reasoning_effort' in sent).toBe(false)
  })
})

describe('统一请求封装按模型发送参数', () => {
  it('Kimi K3 发送 temperature=1、high 思考强度，并使用 max_completion_tokens', async () => {
    const fetchMock = vi.fn(() => completion('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    await requestChatCompletion({ config: kimiProvider.config, body: makeBody('kimi-k3') })

    const sent = sentBody(fetchMock.mock.calls[0])
    expect(sent.model).toBe('kimi-k3')
    expect(sent.temperature).toBe(1)
    expect(sent.reasoning_effort).toBe('high')
    expect(sent.max_completion_tokens).toBe(100)
    expect('max_tokens' in sent).toBe(false)
  })

  it('Kimi K2.5 的实际请求体不包含 temperature', async () => {
    const fetchMock = vi.fn(() => completion('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    await requestChatCompletion({ config: kimiProvider.config, body: makeBody('kimi-k2.5') })

    const sent = sentBody(fetchMock.mock.calls[0])
    expect('temperature' in sent).toBe(false)
    expect('reasoning_effort' in sent).toBe(false)
    // K2.5 仍使用 max_tokens。
    expect(sent.max_tokens).toBe(100)
  })

  it('DeepSeek 思考模型不发送 temperature，但发送 high 思考强度', async () => {
    const fetchMock = vi.fn(() => completion('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    await requestChatCompletion({
      config: { ...kimiProvider.config, providerId: 'deepseek', model: 'deepseek-flash' },
      body: makeBody('deepseek-flash'),
    })

    const sent = sentBody(fetchMock.mock.calls[0])
    expect('temperature' in sent).toBe(false)
    expect(sent.reasoning_effort).toBe('high')
    expect(sent.max_tokens).toBe(100)
    expect('max_completion_tokens' in sent).toBe(false)
  })

  it('智谱 GLM-5.3 使用官方推荐的 temperature=1', async () => {
    const fetchMock = vi.fn(() => completion('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    await requestChatCompletion({
      config: { ...kimiProvider.config, providerId: 'zhipu', model: 'glm-5.3' },
      body: makeBody('glm-5.3'),
    })

    const sent = sentBody(fetchMock.mock.calls[0])
    expect(sent.temperature).toBe(1)
    expect(sent.reasoning_effort).toBe('high')
    expect(sent.max_tokens).toBe(100)
  })
})

describe('输出截断处理', () => {
  const memoryJson = JSON.stringify({
    observations: ['双方近期互动正常'],
    claims: [{ id: 'c1', conclusion: '有来有往', judgement: 'fact', evidenceMessageIds: ['m-0'] }],
  })

  it('达到输出上限但 JSON 完整有效时保留结果，不当作失败', async () => {
    const fetchMock = vi.fn(() =>
      response({
        choices: [{ message: { content: memoryJson }, finish_reason: 'length' }],
        usage: { prompt_tokens: 100, completion_tokens: 200 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await analyzeChunk({
      provider: kimiProvider,
      subject: '与「对方」的一对一聊天',
      sourceLabel: '测试',
      chunk: messages,
      index: 0,
      total: 1,
    })

    expect(result.claims).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])(
    '截断和参数拒绝交替出现时不重复发送原预算，先拒绝=%s',
    async (rejectFirst) => {
      const rejected = response({ error: { message: 'max_completion_tokens exceeds limit' } }, 400)
      const partial = response({
        choices: [{ message: { content: '{' }, finish_reason: 'length' }],
      })
      const replies = rejectFirst ? [rejected, partial] : [partial, rejected]
      const fetchMock = vi.fn(() => replies.shift() ?? completion(memoryJson))
      vi.stubGlobal('fetch', fetchMock)
      await analyzeChunk({
        provider: kimiProvider,
        subject: '测试',
        sourceLabel: '测试',
        chunk: messages,
        index: 0,
        total: 1,
      })
      expect(fetchMock.mock.calls.map((call) => sentBody(call).max_completion_tokens)).toEqual(
        rejectFirst ? [20000, 10000, 15000] : [20000, 40000, 30000],
      )
    },
  )

  it('截断且结构不完整时，在模型输出上限内扩大预算后重试', async () => {
    const replies = [
      response({
        choices: [
          { message: { content: '{"observations":["被截断的观察' }, finish_reason: 'length' },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 16_000 },
      }),
      completion(memoryJson),
    ]
    const fetchMock = vi.fn(() => replies.shift() ?? completion('{}'))
    vi.stubGlobal('fetch', fetchMock)

    const result = await analyzeChunk({
      provider: kimiProvider,
      subject: '与「对方」的一对一聊天',
      sourceLabel: '测试',
      chunk: messages,
      index: 0,
      total: 1,
    })

    expect(result.claims).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 阅读预算：正文 4000 + 中档思考预留 16000 = 20000；截断后扩大到 40000。
    expect(sentBody(fetchMock.mock.calls[0]).max_completion_tokens).toBe(20_000)
    expect(sentBody(fetchMock.mock.calls[1]).max_completion_tokens).toBe(40_000)
  })
})

describe('阅读阶段与报告阶段共用同一套参数适配', () => {
  it('阅读（analyzeChunk）与报告（generateReport）都使用 temperature=1', async () => {
    const replies = [
      completion(
        JSON.stringify({
          observations: ['双方近期互动正常'],
          claims: [
            {
              id: 'c1',
              conclusion: '有来有往',
              judgement: 'fact',
              evidenceMessageIds: ['m-0'],
            },
          ],
        }),
      ),
      completion(
        JSON.stringify({
          headline: '标题',
          overview: '概况',
          sections: [
            {
              key: 'overview',
              claims: [
                {
                  id: 'c1',
                  conclusion: '双方互动稳定',
                  judgement: 'fact',
                  evidenceMessageIds: ['m-0'],
                },
              ],
            },
          ],
          limitations: [],
        }),
      ),
    ]
    const fetchMock = vi.fn(() => replies.shift() ?? completion('{}'))
    vi.stubGlobal('fetch', fetchMock)

    await analyzeChunk({
      provider: kimiProvider,
      subject: '与「对方」的一对一聊天',
      sourceLabel: '测试',
      chunk: messages,
      index: 0,
      total: 1,
    })

    await generateReport({
      provider: kimiProvider,
      messages,
      memories: [],
      subject: '与「对方」的一对一聊天',
      sourceLabel: '测试',
      scope: {
        contactId: null,
        contactName: '对方',
        conversationId: null,
        conversationTitle: '测试',
        isGroup: false,
        totalMessages: messages.length,
        analyzedMessages: messages.length,
        firstAt: messages[0]?.timestamp ?? null,
        lastAt: messages[messages.length - 1]?.timestamp ?? null,
      },
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentBody(fetchMock.mock.calls[0]).temperature).toBe(1)
    expect(sentBody(fetchMock.mock.calls[1]).temperature).toBe(1)
    expect(sentBody(fetchMock.mock.calls[0]).reasoning_effort).toBe('high')
    expect(sentBody(fetchMock.mock.calls[1]).reasoning_effort).toBe('high')
    // 思考内容与正文共享预算：阅读 4000+16000，报告 64000+16000。
    expect(sentBody(fetchMock.mock.calls[0]).max_completion_tokens).toBe(20_000)
    expect(sentBody(fetchMock.mock.calls[1]).max_completion_tokens).toBe(80_000)
  })

  it('HTTP 200 但思考耗尽预算、正文为空时只请求一次并明确失败', async () => {
    const fetchMock = vi.fn(() =>
      response({
        choices: [
          { message: { content: '', reasoning_content: '思考过程' }, finish_reason: 'length' },
        ],
        usage: {
          prompt_tokens: 20_000,
          completion_tokens: 16_000,
          completion_tokens_details: { reasoning_tokens: 16_000 },
        },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReport({
        provider: kimiProvider,
        messages,
        memories: [],
        subject: '与「对方」的一对一聊天',
        sourceLabel: '测试',
        scope: {
          contactId: null,
          contactName: '对方',
          conversationId: null,
          conversationTitle: '测试',
          isGroup: false,
          totalMessages: messages.length,
          analyzedMessages: messages.length,
          firstAt: messages[0]?.timestamp ?? null,
          lastAt: messages[messages.length - 1]?.timestamp ?? null,
        },
      }),
    ).rejects.toMatchObject({ kind: 'truncated' })

    // 正文为空绝不当作成功，也不会自动重复调用模型。
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody(fetchMock.mock.calls[0]).max_completion_tokens).toBe(80_000)
  })
})

describe('四家供应商的报告参数与截断分类', () => {
  const scope = {
    contactId: null,
    contactName: '对方',
    conversationId: null,
    conversationTitle: '测试',
    isGroup: false,
    totalMessages: messages.length,
    analyzedMessages: messages.length,
    firstAt: messages[0]?.timestamp ?? null,
    lastAt: messages[messages.length - 1]?.timestamp ?? null,
  }

  const reportJson = JSON.stringify({
    headline: '标题',
    overview: '概况',
    sections: [
      {
        key: 'overview',
        claims: [
          { id: 'c1', conclusion: '双方互动稳定', judgement: 'fact', evidenceMessageIds: ['m-0'] },
        ],
      },
    ],
    limitations: [],
  })

  const cases = [
    // DeepSeek 思考模式不接受 temperature，因此该字段不应出现。
    {
      providerId: 'deepseek',
      model: 'deepseek-flash',
      temperature: undefined,
      reasoning: true,
      maxTokens: 80_000,
    },
    { providerId: 'zhipu', model: 'glm-4.7', temperature: 1, reasoning: false, maxTokens: 80_000 },
    {
      providerId: 'bailian',
      model: 'qwen4-max',
      temperature: 0.2,
      reasoning: false,
      maxTokens: 80_000,
    },
    { providerId: 'kimi', model: 'kimi-k3', temperature: 1, reasoning: true, maxTokens: 80_000 },
  ] as const

  it.each(cases)('$providerId / $model 正常返回正文并发送适配参数', async (item) => {
    const fetchMock = vi.fn(() => completion(reportJson))
    vi.stubGlobal('fetch', fetchMock)

    const provider: ResolvedAnalysisProvider = {
      config: {
        providerId: item.providerId,
        apiKey: 'sk-test',
        model: item.model,
        updatedAt: new Date().toISOString(),
      },
      providerName: item.providerId,
      model: item.model,
    }

    const result = await generateReport({
      provider,
      messages,
      memories: [],
      subject: '与「对方」的一对一聊天',
      sourceLabel: '测试',
      scope,
    })

    expect(result.report.headline).toBe('标题')
    const sent = sentBody(fetchMock.mock.calls[0])
    if (item.temperature === undefined) {
      expect('temperature' in sent).toBe(false)
    } else {
      expect(sent.temperature).toBe(item.temperature)
    }
    // Kimi 使用 max_completion_tokens，其它供应商使用 max_tokens。
    if (item.providerId === 'kimi') {
      expect(sent.max_completion_tokens).toBe(item.maxTokens)
      expect('max_tokens' in sent).toBe(false)
    } else {
      expect(sent.max_tokens).toBe(item.maxTokens)
    }
    expect(sent.stream).toBe(false)
    if (item.reasoning) {
      expect(sent.reasoning_effort).toBe('high')
    } else {
      expect('reasoning_effort' in sent).toBe(false)
    }
  })

  it.each([
    { providerId: 'zhipu', model: 'glm-4.7' },
    { providerId: 'bailian', model: 'qwen4-max' },
  ] as const)('$providerId / $model 输出达到上限且正文为空时明确失败', async (item) => {
    const fetchMock = vi.fn(() =>
      response({
        choices: [{ message: { content: '' }, finish_reason: 'max_tokens' }],
        usage: { prompt_tokens: 500, completion_tokens: 16_000 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReport({
        provider: {
          config: {
            providerId: item.providerId,
            apiKey: 'sk-test',
            model: item.model,
            updatedAt: new Date().toISOString(),
          },
          providerName: item.providerId,
          model: item.model,
        },
        messages,
        memories: [],
        subject: '与「对方」的一对一聊天',
        sourceLabel: '测试',
        scope,
      }),
    ).rejects.toMatchObject({ kind: 'truncated' })

    // 空正文不会被保存成报告，也不会自动重复请求。
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('思考档位随请求发送', () => {
  it('低/高档分别发送官方 low / max', async () => {
    const fetchMock = vi.fn(() => completion('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    await requestChatCompletion({
      config: kimiProvider.config,
      body: makeBody('kimi-k3'),
      thinkingLevel: 'low',
    })
    await requestChatCompletion({
      config: { ...kimiProvider.config, providerId: 'deepseek', model: 'deepseek-flash' },
      body: makeBody('deepseek-flash'),
      thinkingLevel: 'high',
    })

    expect(sentBody(fetchMock.mock.calls[0]).reasoning_effort).toBe('low')
    expect(sentBody(fetchMock.mock.calls[1]).reasoning_effort).toBe('max')
  })

  it('百炼发送 enable_thinking 与当前档位的 thinking_budget', async () => {
    const fetchMock = vi.fn(() => completion('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    await requestChatCompletion({
      config: { ...kimiProvider.config, providerId: 'bailian', model: 'qwen4-max' },
      body: makeBody('qwen4-max'),
      thinkingLevel: 'medium',
    })

    const sent = sentBody(fetchMock.mock.calls[0])
    expect(sent.enable_thinking).toBe(true)
    expect(sent.thinking_budget).toBe(16_000)
    expect('reasoning_effort' in sent).toBe(false)
  })

  it('供应商拒绝思考参数时去掉参数重试一次', async () => {
    const replies = [
      response({ error: { message: 'unknown field: thinking_budget' } }, 400),
      completion('{"ok":true}'),
    ]
    const fetchMock = vi.fn(() => replies.shift() ?? completion('{}'))
    vi.stubGlobal('fetch', fetchMock)

    const result = await requestChatCompletion({
      config: { ...kimiProvider.config, providerId: 'bailian', model: 'qwen4-max' },
      body: makeBody('qwen4-max'),
    })

    expect(result.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect('thinking_budget' in sentBody(fetchMock.mock.calls[1])).toBe(false)
  })

  it('记录供应商返回的缓存命中 token，不把缓存当作零成本', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 600 },
          },
        }),
      ),
    )

    const result = await requestChatCompletion({
      config: { ...kimiProvider.config, providerId: 'deepseek', model: 'deepseek-flash' },
      body: makeBody('deepseek-flash'),
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.diagnostics.cachedTokens).toBe(600)
    expect(result.diagnostics.usage?.promptTokens).toBe(1000)
  })
})
