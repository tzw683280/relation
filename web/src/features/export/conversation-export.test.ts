import { afterEach, describe, expect, it, vi } from 'vitest'

import { apiRequest } from '@/lib/api-client'
import { exportConversation, type ExportFormat } from './conversation-export'

vi.mock('@/lib/api-client', () => ({ apiRequest: vi.fn() }))

const request = vi.mocked(apiRequest)
const contact = { id: 'contact', displayName: '群聊', kind: 'group' as const }
const externalId = 'qq:12345:group:23456'
const pageContact = { name: contact.displayName, source: 'qq', externalId }
const sentAt = '2026-10-01T01:02:03.123000Z'
const message = {
  externalId: 'message-1',
  conversationExternalId: externalId,
  conversationTitle: '群聊',
  senderId: '55555',
  senderName: '<script>',
  senderIsSelf: false,
  kind: 'image',
  content: null,
  sentAt,
  metadata: { media: [{ kind: 'image', name: 'C:\\private.png', sourceId: 'ref-1' }] },
}

function mockPicker() {
  const parts: string[] = []
  const write = vi.fn((part: string) => {
    parts.push(part)
    return Promise.resolve()
  })
  const close = vi.fn(() => Promise.resolve())
  const abort = vi.fn(() => Promise.resolve())
  const createWritable = () => Promise.resolve({ write, close, abort })
  vi.stubGlobal(
    'showSaveFilePicker',
    vi.fn(() => Promise.resolve({ createWritable })),
  )
  return { parts, write, close, abort }
}

afterEach(() => {
  vi.unstubAllGlobals()
  request.mockReset()
})

describe('saved conversation export', () => {
  it('writes each JSONL page before fetching the next and omits private media paths', async () => {
    const file = mockPicker()
    request.mockResolvedValueOnce({
      contact: pageContact,
      items: [message],
      next: { snapshot: sentAt, afterAt: sentAt, afterId: 'cursor' },
    })
    request.mockResolvedValueOnce({
      contact: pageContact,
      items: [{ ...message, externalId: 'message-2' }],
      next: null,
    })
    await expect(
      exportConversation({ token: 'fixture', contact, format: 'jsonl' }),
    ).resolves.toMatchObject({ count: 2 })
    expect(request.mock.calls[1]?.[0]).toContain('afterId=cursor')
    expect(file.write.mock.invocationCallOrder[0] ?? Infinity).toBeLessThan(
      request.mock.invocationCallOrder[1] ?? -Infinity,
    )
    const lines = file.parts
      .join('')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { messageId?: string })
    expect(lines[0]).toMatchObject({
      platform: 'qq',
      accountId: '12345',
      conversationId: externalId,
      senderId: '55555',
      messageId: 'message-1',
      media: [{ kind: 'image', name: null, sourceId: 'ref-1' }],
    })
    expect(lines[1]?.messageId).toBe('message-2')
    expect(file.close).toHaveBeenCalledOnce()
  })

  it.each<[ExportFormat, string]>([
    ['txt', '[图片]'],
    ['markdown', '> \\[图片\\]'],
    ['html', '&lt;script&gt;'],
    ['json', '"messageId":"message-1"'],
    ['csv', '"[图片]"'],
  ])('writes the %s format', async (format, sample) => {
    const file = mockPicker()
    request.mockResolvedValueOnce({ contact: pageContact, items: [message], next: null })
    await exportConversation({ token: 'fixture', contact, format })
    const output = file.parts.join('')
    expect(output).toContain(sample)
    expect(output).not.toContain('private.png')
    if (format === 'json') expect(JSON.parse(output)).toMatchObject({ count: 1 })
    if (format === 'html') expect(output).not.toContain('<script>')
  })

  it('aborts the file after a later page fails', async () => {
    const file = mockPicker()
    request.mockResolvedValueOnce({
      contact: pageContact,
      items: [message],
      next: { snapshot: sentAt, afterAt: sentAt, afterId: 'cursor' },
    })
    request.mockRejectedValueOnce(new Error('offline'))
    await expect(exportConversation({ token: 'fixture', contact, format: 'json' })).rejects.toThrow(
      'offline',
    )
    expect(file.abort).toHaveBeenCalledOnce()
    expect(file.close).not.toHaveBeenCalled()
  })
})
