import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'

import { server } from '@/test/msw'
import { testProviderConnection } from '@/features/provider-settings/connection'
import type { ProviderConfig } from '@/features/provider-settings/storage'

const config: ProviderConfig = {
  providerId: 'deepseek',
  apiKey: 'sk-demo-key-123',
  model: 'deepseek-flash',
  updatedAt: new Date().toISOString(),
}

describe('连接测试', () => {
  it('请求官方 /models 成功时返回延迟', async () => {
    server.use(
      http.get('https://api.deepseek.com/models', ({ request }) => {
        expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`)
        return HttpResponse.json({ data: [] })
      }),
    )

    const result = await testProviderConnection(config)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.endpoint).toBe('/models')
      expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    }
  })

  it('401 归类为 Key 无效', async () => {
    server.use(
      http.get('https://api.deepseek.com/models', () => new HttpResponse(null, { status: 401 })),
    )
    const result = await testProviderConnection(config)
    expect(result).toMatchObject({ ok: false, kind: 'auth', status: 401 })
  })

  it('404 提示该供应商未提供探活接口', async () => {
    server.use(
      http.get(
        'https://open.bigmodel.cn/api/paas/v4/models',
        () => new HttpResponse(null, { status: 404 }),
      ),
    )
    const result = await testProviderConnection({ ...config, providerId: 'zhipu' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('未开放 /models')
  })

  it('网络错误归类为 CORS 或不可达并给出说明', async () => {
    server.use(http.get('https://api.deepseek.com/models', () => HttpResponse.error()))
    const result = await testProviderConnection(config)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(['cors', 'network']).toContain(result.kind)
      expect(result.message).not.toContain(config.apiKey)
    }
  })
})
