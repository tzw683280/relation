import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
}))

vi.mock('@/features/auth/store', () => ({ currentToken: () => 'auth-token' }))
vi.mock('@/lib/local-assistant/client', () => ({
  localRequest: (path: string, options: { method?: string; body?: unknown }) => {
    state.calls.push({
      path,
      method: options.method ?? 'GET',
      body: options.body ?? null,
    })
    const data = path.endsWith('/presence')
      ? { present: true }
      : path.endsWith('/verify')
        ? { matches: true }
        : {}
    return Promise.resolve(data)
  },
  getAssistantStatus: () =>
    Promise.resolve({
      reachable: true,
      paired: true,
      accountEmail: 'user@example.com',
      engineVersion: '0.3.0',
      credentialStore: 'available' as const,
    }),
  invokeLocalProvider: () => Promise.reject(new Error('unused')),
}))

import { credentialKeys, getDeviceCredentialStore } from '@/lib/device-credentials'

beforeEach(() => {
  state.calls.length = 0
})

/**
 * 回归：凭据名（Relation/provider/xxx）要整体编码，但 /presence、/verify
 * 必须保留为真实子路径。曾经把子路径一起编码，导致助手收到
 * 「Relation/provider/xxx/presence」这个凭据名，分别返回 403 / 405，
 * 前端因此把「已经写入成功」误判为保存失败。
 */
describe('本机助手凭据接口路径', () => {
  const key = credentialKeys.providerApiKey('deepseek')
  const encoded = 'Relation%2Fprovider%2Fdeepseek'

  it('存在性检查使用真实的 /presence 子路径', async () => {
    const store = getDeviceCredentialStore()
    expect(await store.has(key)).toBe(true)
    expect(state.calls[0]?.path).toBe(`/secrets/${encoded}/presence`)
    expect(state.calls[0]?.method).toBe('GET')
    expect(state.calls[0]?.path).not.toContain('%2Fpresence')
  })

  it('保存先 PUT 再 POST /verify，子路径不被编码', async () => {
    const store = getDeviceCredentialStore()
    await store.set(key, 'sk-test-value')
    expect(state.calls).toHaveLength(2)
    expect(state.calls[0]?.path).toBe(`/secrets/${encoded}`)
    expect(state.calls[0]?.method).toBe('PUT')
    expect(state.calls[0]?.body).toEqual({ value: 'sk-test-value' })
    expect(state.calls[1]?.path).toBe(`/secrets/${encoded}/verify`)
    expect(state.calls[1]?.method).toBe('POST')
    expect(state.calls[1]?.path).not.toContain('%2Fverify')
  })

  it('删除只作用于指定供应商，不触碰其它凭据', async () => {
    const store = getDeviceCredentialStore()
    await store.delete(key)
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0]?.method).toBe('DELETE')
    expect(state.calls[0]?.path).toBe(`/secrets/${encoded}`)
  })
})
