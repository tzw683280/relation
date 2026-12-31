import { afterEach, describe, expect, it, vi } from 'vitest'

import { importConversation, uploadMessages } from '@/features/import/cloud'
import type { NormalizedMessage } from '@/features/import/types'

function envelope(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ ok: true, data }),
  } as unknown as Response
}

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    externalId: '1',
    senderId: 'wxid_a',
    senderName: '张三',
    senderIsSelf: false,
    kind: 'text',
    content: '你好',
    timestamp: 1758615525000,
    metadata: {},
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('云端导入编排', () => {
  it('依次写入联系人、会话与消息', async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : null })
      if (url.endsWith('/api/v1/contacts')) return envelope({ item: { id: 'contact-1' } })
      if (url.endsWith('/api/v1/conversations')) return envelope({ item: { id: 'conv-1' } })
      return envelope({ count: 1, received: 1 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await importConversation('token', {
      source: 'wechat',
      conversation: { externalId: 'wxid_a', title: '张三', kind: 'direct' },
      contact: { externalId: 'wxid_a', displayName: '张三' },
      messages: [message()],
    })

    expect(result).toMatchObject({ conversationId: 'conv-1', imported: 1, duplicates: 0 })
    expect(calls.map((call) => call.url)).toEqual([
      'http://localhost:3000/api/v1/contacts',
      'http://localhost:3000/api/v1/conversations',
      'http://localhost:3000/api/v1/messages/batch?conversationId=conv-1',
    ])
    const batch = calls[2]?.body as { messages: Array<Record<string, unknown>> }
    expect(batch.messages[0]).toMatchObject({
      externalId: '1',
      kind: 'text',
      content: '你好',
      senderIsSelf: false,
    })
  })

  it('重复消息计入 duplicates', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.endsWith('/api/v1/contacts')) return envelope({ item: { id: 'c' } })
        if (url.endsWith('/api/v1/conversations')) return envelope({ item: { id: 'v' } })
        return envelope({ count: 0, received: 1 })
      }),
    )

    const result = await importConversation('token', {
      source: 'file',
      conversation: { externalId: 'file:x', title: 'x', kind: 'direct' },
      contact: null,
      messages: [message()],
    })
    expect(result.duplicates).toBe(1)
    expect(result.imported).toBe(0)
  })

  it('超过 500 条分批上传', async () => {
    const fetchMock = vi
      .fn(() => envelope({ count: 200, received: 200 }))
      .mockImplementationOnce(() => envelope({ count: 500, received: 500 }))
      .mockImplementationOnce(() => envelope({ count: 500, received: 500 }))
    vi.stubGlobal('fetch', fetchMock)

    const messages = Array.from({ length: 1200 }, (_, index) =>
      message({ externalId: String(index) }),
    )
    const result = await uploadMessages('token', 'conv-1', messages)

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.imported).toBe(1200)
  })
})
