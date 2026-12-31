import { afterEach, describe, expect, it, vi } from 'vitest'

import { apiRequest } from '@/lib/api-client'
import { readChatFile } from '../import/chat-file'
import { exportMany, exportConversation, type ExportFormat } from './conversation-export'
import { saveNativeFile } from './native-save'
import { htmlStart } from './offline-html'

vi.mock('@/lib/api-client', () => ({ apiRequest: vi.fn() }))
vi.mock('./native-save', () => ({ saveNativeFile: vi.fn() }))

const request = vi.mocked(apiRequest)
const save = vi.mocked(saveNativeFile)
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
  const parts: Array<string | Uint8Array> = []
  const write = vi.fn((part: string | Uint8Array) => {
    parts.push(part)
    return Promise.resolve()
  })
  const close = vi.fn(() => Promise.resolve())
  const abort = vi.fn(() => Promise.resolve())
  save.mockImplementation(async ({ produce }) => {
    try {
      await produce(write)
      await close()
    } catch (error) {
      await abort()
      throw error
    }
    return {
      fileName: 'out',
      directory: 'D:\\Exports',
      grantId: 'grant',
      openFile: () => Promise.resolve(),
      openFolder: () => Promise.resolve(),
    }
  })
  return { parts, write, close, abort }
}

afterEach(() => {
  request.mockReset()
  save.mockReset()
})

describe('saved conversation export', () => {
  it('retries just the missing page before committing once', async () => {
    const file = mockPicker()
    request
      .mockResolvedValueOnce({
        contact: pageContact,
        items: [message],
        next: { afterId: 'page-2' },
      })
      .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockResolvedValueOnce({
        contact: pageContact,
        items: [{ ...message, externalId: 'second' }],
        next: null,
      })
    await exportConversation({ token: 'fixture', contact, format: 'jsonl' })
    expect(request.mock.calls[1]?.[0]).toEqual(request.mock.calls[2]?.[0])
    expect(
      file.parts
        .map((part) => (typeof part === 'string' ? part : new TextDecoder().decode(part)))
        .join('')
        .trim()
        .split('\n'),
    ).toHaveLength(2)
    expect(file.close).toHaveBeenCalledOnce()
  })
  it('does not report success or restart on a failed close', async () => {
    const file = mockPicker()
    file.close.mockRejectedValueOnce(new DOMException('disk full', 'QuotaExceededError'))
    request.mockResolvedValueOnce({ contact: pageContact, items: [message], next: null })
    await expect(exportConversation({ token: 'fixture', contact, format: 'txt' })).rejects.toThrow(
      'disk full',
    )
    expect(file.abort).toHaveBeenCalledOnce()
    expect(file.close).toHaveBeenCalledOnce()
  })
  it.each(['json', 'jsonl'] as const)(
    'round trips %s and rejects mixed ownership',
    async (format) => {
      const file = mockPicker()
      request.mockResolvedValueOnce({ contact: pageContact, items: [message], next: null })
      await exportConversation({ token: 'fixture', contact, format })
      const body = file.parts
        .map((part) => (typeof part === 'string' ? part : new TextDecoder().decode(part)))
        .join('')
      const parsed = readChatFile(body, format === 'jsonl')
      expect(parsed.head.conversationId).toBe(externalId)
      expect(parsed.messages[0]).toMatchObject({
        externalId: message.externalId,
        senderId: message.senderId,
      })
      if (format === 'jsonl')
        expect(() => readChatFile(body + body.replace('12345', '99999'), true)).toThrow()
    },
  )
  it('writes independent files in ZIP and cancels before committing a changed snapshot', async () => {
    const file = mockPicker()
    request.mockResolvedValue({ contact: pageContact, items: [message], next: null })
    const options = { token: 'fixture', contact, format: 'jsonl' as const }
    await exportMany(options, [contact, { ...contact, id: 'second' }])
    const end = new DataView((file.parts.at(-1) as unknown as Uint8Array).buffer)
    expect(end.getUint32(0, true)).toEqual(0x06054b50)
    expect(end.getUint16(10, true)).toBe(2)
    await expect(
      exportConversation({ ...options, contact: { ...contact, expected: 2 } }),
    ).rejects.toThrow('消息数量')
    expect(file.abort).toHaveBeenCalledOnce()
  })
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
      .map((part) => (typeof part === 'string' ? part : new TextDecoder().decode(part)))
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
    const output = file.parts
      .map((part) => (typeof part === 'string' ? part : new TextDecoder().decode(part)))
      .join('')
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

  it('prevents CSV formula injection and removes identifiers when anonymous', async () => {
    const file = mockPicker()
    request.mockResolvedValueOnce({
      contact: pageContact,
      items: [{ ...message, kind: 'text', content: '=2+2', metadata: {} }],
      next: null,
    })
    await exportConversation({ token: 'fixture', contact, format: 'csv' })
    expect(
      file.parts
        .map((part) => (typeof part === 'string' ? part : new TextDecoder().decode(part)))
        .join(''),
    ).toContain(`"'=2+2"`)

    const anon = mockPicker()
    request.mockResolvedValueOnce({
      contact: pageContact,
      items: [{ ...message, kind: 'text', content: '正文' }],
      next: null,
    })
    await exportConversation({
      token: 'fixture',
      contact,
      format: 'json',
      anonymous: true,
    })
    const exported = JSON.parse(
      anon.parts
        .map((part) => (typeof part === 'string' ? part : new TextDecoder().decode(part)))
        .join(''),
    ) as {
      messages: Array<Record<string, unknown>>
    }
    expect(exported.messages[0]).toMatchObject({
      sender: '成员 1',
      senderId: null,
      accountId: null,
      conversationId: null,
      messageId: null,
    })
  })

  it('htmlStart escapes titles, validates nonce, and drops unsafe avatar URLs', () => {
    const html = htmlStart('<img src=x onerror=1>', 'abcdef0123456789', 'javascript:alert(1)')
    expect(html).toContain('&lt;img src=x onerror=1&gt;')
    expect(html).not.toContain('<img src=x onerror=1>')
    expect(html).not.toContain('javascript:')
    expect(() => htmlStart('ok', 'bad"nonce', '')).toThrow()

    const safeAvatar = 'data:image/png;base64,iVBORw0KGgo='
    expect(htmlStart('甲 & 乙', 'abcdef0123456789', safeAvatar)).toContain(`src="${safeAvatar}"`)
    expect(htmlStart('甲 & 乙', 'abcdef0123456789', safeAvatar)).toContain('甲 &amp; 乙')
    expect(htmlStart('甲 & 乙', 'abcdef0123456789', safeAvatar)).not.toContain('&amp;amp;')
  })
})
