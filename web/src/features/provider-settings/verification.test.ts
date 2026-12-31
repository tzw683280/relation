import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProviderConfig } from '@/features/provider-settings/storage'
import {
  checkModelAccess,
  clearProviderModelAccess,
  getModelAccess,
  listModelAccess,
  saveModelAccess,
  untestedAccess,
} from '@/features/provider-settings/verification'

const config: ProviderConfig = {
  providerId: 'deepseek',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
  updatedAt: new Date().toISOString(),
}

function response(payload: unknown, status = 200): Response {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return {
    clone: () => response(payload, status),
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: () => Promise.resolve(raw),
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('当前账号的模型可用性检测', () => {
  it('正常返回时标记为当前账号连接成功', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        response({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        }),
      ),
    )
    expect((await checkModelAccess(config, 'deepseek-flash')).status).toBe('ok')
  })

  it('思考模型的检测请求满足 thinking_budget < max_tokens，避免供应商 400', async () => {
    const fetchMock = vi.fn(() =>
      response({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const bailian: ProviderConfig = {
      ...config,
      providerId: 'bailian',
      model: 'qwen4-max',
    }
    expect((await checkModelAccess(bailian, 'qwen4-max')).status).toBe('ok')

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
      enable_thinking?: boolean
      thinking_budget?: number
      max_tokens?: number
      reasoning_effort?: string
    }
    expect(body.enable_thinking).toBe(true)
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.thinking_budget ?? 0).toBeLessThan(body.max_tokens ?? 0)
  })

  it('HTTP 200 但没有正文也说明账号有调用权限', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] })),
    )
    expect((await checkModelAccess(config, 'deepseek-flash')).status).toBe('ok')
  })

  it('401 鉴权失败标记为当前账号无权限', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({}, 401)),
    )
    expect((await checkModelAccess(config, 'deepseek-flash')).status).toBe('no_permission')
  })

  it('429 标记为额度不足或受限', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({}, 429)),
    )
    expect((await checkModelAccess(config, 'deepseek-flash')).status).toBe('quota')
  })

  it('模型不存在时标记为当前账号无调用权限', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response({ error: { message: 'Model Not Exist' } }, 400)),
    )
    expect((await checkModelAccess(config, 'deepseek-flash')).status).toBe('no_permission')
  })

  it('网络失败标记为测试失败', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new TypeError('Failed to fetch')
      }),
    )
    expect((await checkModelAccess(config, 'deepseek-flash')).status).toBe('error')
  })
})

describe('检测结果按用户隔离', () => {
  it('不会把某个用户的检测结果套用到其他用户', () => {
    saveModelAccess('user-a', 'deepseek', 'deepseek-flash', {
      status: 'ok',
      message: '',
      checkedAt: 1,
    })
    expect(getModelAccess('user-a', 'deepseek', 'deepseek-flash').status).toBe('ok')
    expect(getModelAccess('user-b', 'deepseek', 'deepseek-flash')).toEqual(untestedAccess)
    expect(listModelAccess('user-a', 'deepseek')).toHaveProperty('deepseek-flash')
    expect(listModelAccess('user-b', 'deepseek')).toEqual({})
  })

  it('修改 Key 后可以清除该供应商旧的检测结果', () => {
    saveModelAccess('user-a', 'deepseek', 'deepseek-flash', {
      status: 'ok',
      message: '',
      checkedAt: 1,
    })
    clearProviderModelAccess('user-a', 'deepseek')
    expect(listModelAccess('user-a', 'deepseek')).toEqual({})
  })
})
