import { afterEach, describe, expect, it, vi } from 'vitest'

import { fetchProviderModels } from '@/features/provider-settings/connection'
import type { ProviderConfig } from '@/features/provider-settings/storage'

function config(providerId: ProviderConfig['providerId']): ProviderConfig {
  return {
    providerId,
    apiKey: 'sk-test-only-key',
    model: 'test-model',
    models: ['test-model'],
    updatedAt: new Date().toISOString(),
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(payload),
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('官方模型列表读取', () => {
  it('解析 data[].id 并保留大小写', async () => {
    const fetchMock = vi.fn(() =>
      jsonResponse({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await fetchProviderModels(config('deepseek'))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.modelIds).toEqual(['deepseek-flash', 'deepseek-v4-pro'])

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/models')
    expect(init.method).toBe('GET')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test-only-key')
  })

  it('供应商未开放列表接口时不发请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await fetchProviderModels(config('zhipu'))
    expect(result).toMatchObject({ ok: false, kind: 'unsupported' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('401 归为鉴权失败', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({}, 401)),
    )
    expect(await fetchProviderModels(config('deepseek'))).toMatchObject({
      ok: false,
      kind: 'auth',
      status: 401,
    })
  })

  it('500 归为接口错误且提示保留内置模型清单', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({}, 500)),
    )
    const result = await fetchProviderModels(config('deepseek'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('http')
    expect(result.message).toContain('内置模型清单')
  })

  it('结构不符合预期时拒绝解析', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({ models: ['deepseek-flash'] })),
    )
    expect(await fetchProviderModels(config('deepseek'))).toMatchObject({
      ok: false,
      kind: 'http',
    })
  })

  it('CORS 错误被准确区分', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const result = await fetchProviderModels(config('deepseek'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('cors')
    expect(result.message).toContain('CORS')
  })
})
