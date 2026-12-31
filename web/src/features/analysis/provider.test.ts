import { afterEach, describe, expect, it, vi } from 'vitest'

import { requestChatCompletion } from '@/features/analysis/provider'
import type { ChatRequestBody } from '@/features/analysis/context'
import type { ProviderConfig } from '@/features/provider-settings/storage'

const config: ProviderConfig = {
  providerId: 'deepseek',
  apiKey: 'sk-test-only-key',
  model: 'deepseek-flash',
  updatedAt: new Date().toISOString(),
}

const userKimi: ProviderConfig = {
  providerId: 'kimi',
  apiKey: 'sk-test-only-key',
  model: 'kimi-k3',
  updatedAt: new Date().toISOString(),
}

const body: ChatRequestBody = {
  model: 'deepseek-flash',
  messages: [
    { role: 'system', content: '只输出 JSON' },
    { role: 'user', content: '[m1] 2026-01-01 10:00 我：你好' },
  ],
  temperature: 0.2,
  max_tokens: 100,
  response_format: { type: 'json_object' },
  stream: false,
}

function response(payload: unknown, status = 200, contentType = 'application/json'): Response {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return {
    clone: () => response(payload, status, contentType),
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
    },
    text: () => Promise.resolve(raw),
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('供应商直连客户端', () => {
  it('成功时返回内容、延迟、用量与诊断', async () => {
    const fetchMock = vi.fn(() =>
      response({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.content).toBe('{"ok":true}')
    expect(result.usage).toEqual({ promptTokens: 12, completionTokens: 4 })
    expect(result.finishReason).toBe('stop')
    expect(result.truncated).toBe(false)
    expect(result.diagnostics.rootKeys).toContain('choices')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/chat/completions')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${config.apiKey}`)
    expect(init.body as string).not.toContain(config.apiKey)
  })

  it('respects Retry-After and stops during backoff', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const send = vi.fn(
        () => new Response('{"error":"busy"}', { status: 429, headers: { 'retry-after': '4' } }),
      )
      vi.stubGlobal('fetch', send)
      const pending = requestChatCompletion({ config, body, signal: controller.signal })
      await vi.advanceTimersByTimeAsync(2100)
      expect(send).toHaveBeenCalledOnce()
      controller.abort()
      await vi.advanceTimersByTimeAsync(5000)
      expect(await pending).toMatchObject({ ok: false, kind: 'aborted' })
      expect(send).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
  it('overload can recover and quota rejection is never replayed', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(response('overloaded', 503))
      .mockResolvedValueOnce(
        response({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
      )
      .mockResolvedValueOnce(response('insufficient_quota', 429))
    vi.stubGlobal('fetch', send)
    expect((await requestChatCompletion({ config, body })).ok).toBe(true)
    expect((await requestChatCompletion({ config, body })).ok).toBe(false)
    expect(send).toHaveBeenCalledTimes(3)
  })
  it('401 归类为鉴权失败', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({}, 401)),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'auth', status: 401 })
  })

  it('429 归类为限流', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({}, 429)),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'rate_limit', status: 429 })
  })

  it('5xx 归类为供应商错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({}, 500)),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'http', status: 500 })
  })

  it('上下文超限（400 + 提示）单独分类，不混为格式错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({ error: { message: 'This model maximum context length is 65536 tokens' } }, 400),
      ),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'context_overflow', status: 400 })
  })

  it('网络异常归类为 CORS 并保留明确提示', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('cors')
    expect(result.message).toContain('CORS')
  })

  it('超时返回 timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          }),
      ),
    )
    const result = await requestChatCompletion({ config, body, timeoutMs: 5 })
    expect(result).toMatchObject({ ok: false, kind: 'timeout' })
  })

  it('用户取消返回 aborted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          }),
      ),
    )
    const controller = new AbortController()
    const pending = requestChatCompletion({
      config,
      body,
      signal: controller.signal,
      timeoutMs: 5_000,
    })
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, kind: 'aborted' })
  })

  it('非 JSON 响应归类为 invalid_json', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response('<html>gateway error</html>', 200, 'text/html')),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'invalid_json' })
  })

  it('缺少 choices 时归类为 structure 并保留顶层字段', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({ id: 'x', object: 'chat.completion' })),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('structure')
    expect(result.diagnostics.rootKeys).toContain('id')
  })

  it('空正文绝不标记为成功，并保留 finish_reason 与 usage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [{ message: { content: '' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 900, completion_tokens: 0 },
        }),
      ),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('empty')
    expect(result.diagnostics.finishReason).toBe('stop')
    expect(result.diagnostics.usage).toEqual({ promptTokens: 900, completionTokens: 0 })
  })

  it('只返回推理内容时按空正文处理，不冒充结论', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [
            { message: { content: '', reasoning_content: '思考中…' }, finish_reason: 'stop' },
          ],
        }),
      ),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('empty')
    expect(result.diagnostics.hasReasoning).toBe(true)
    expect(result.message).toContain('推理内容')
  })

  it('finish_reason=length 且正文为空时归类为 truncated', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({ choices: [{ message: { content: '' }, finish_reason: 'length' }] })),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'truncated' })
  })

  it('识别思考 token：预算被思考耗尽且正文为空时说明真实原因', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [
            {
              message: { content: '', reasoning_content: '反复推敲聊天细节…' },
              finish_reason: 'length',
            },
          ],
          usage: {
            prompt_tokens: 15_000,
            completion_tokens: 8000,
            completion_tokens_details: { reasoning_tokens: 8000 },
          },
        }),
      ),
    )
    const result = await requestChatCompletion({
      config: userKimi,
      body: { ...body, model: 'kimi-k3', max_tokens: 8000 },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('truncated')
    expect(result.diagnostics.reasoningTokens).toBe(8000)
    expect(result.diagnostics.usage).toEqual({ promptTokens: 15_000, completionTokens: 8000 })
    expect(result.message).toContain('思考过程')
    expect(result.message).toContain('8000')
  })

  it('正文正常返回时保留思考 token 统计，但不把思考当正文', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [
            {
              message: { content: '{"ok":true}', reasoning_content: '内部思考不应展示' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 30, reasoning_tokens: 20 },
        }),
      ),
    )
    const result = await requestChatCompletion({
      config: userKimi,
      body: { ...body, model: 'kimi-k3' },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.content).toBe('{"ok":true}')
    expect(result.content).not.toContain('内部思考')
    expect(result.diagnostics.reasoningTokens).toBe(20)
  })

  it('content 为分段数组时也能正确拼接正文，避免误判为空', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [
            {
              message: {
                content: [
                  { type: 'text', text: '{"ok":' },
                  { type: 'text', text: 'true}' },
                ],
              },
              finish_reason: 'stop',
            },
          ],
        }),
      ),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.content).toBe('{"ok":true}')
  })

  it('text 为 { value } 对象的分段正文同样可以拼接', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [
            {
              message: { content: [{ type: 'text', text: { value: '{"ok":true}' } }] },
              finish_reason: 'stop',
            },
          ],
        }),
      ),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.content).toBe('{"ok":true}')
  })

  it('finish_reason=max_tokens 也按截断处理', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({ choices: [{ message: { content: '' }, finish_reason: 'max_tokens' }] }),
      ),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'truncated' })
  })

  it('兼容 reasoning 字段与 output_tokens_details 中的思考 token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [
            { message: { content: '', reasoning: '另一种思考字段' }, finish_reason: 'stop' },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 60,
            output_tokens_details: { reasoning_tokens: 60 },
          },
        }),
      ),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('empty')
    expect(result.diagnostics.hasReasoning).toBe(true)
    expect(result.diagnostics.reasoningTokens).toBe(60)
  })

  it('模型不存在时透传供应商错误说明，且不泄露 Key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({ error: { message: 'Model Not Exist' } }, 400)),
    )
    const result = await requestChatCompletion({ config, body })
    expect(result).toMatchObject({ ok: false, kind: 'http', status: 400 })
    if (result.ok) return
    expect(result.message).toContain('Model Not Exist')
    expect(result.message).not.toContain(config.apiKey)
  })

  it('已下线模型直接被拒绝，绝不发起真实请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await requestChatCompletion({
      config: { ...config, model: 'deepseek-chat' },
      body: { ...body, model: 'deepseek-chat' },
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('已下线')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
