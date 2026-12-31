import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiRequest } from '@/lib/api-client'
import { importQqPayload, listQqSessions, qqImportPages, readQqPayload, type QqSession } from './qq'

vi.mock('@/lib/api-client', () => ({ apiRequest: vi.fn() }))
vi.mock('@/lib/local-assistant/client', () => ({ assistantBaseUrl: () => 'http://127.0.0.1' }))

const account = '12345'
const signal = new AbortController().signal
const session = (i: number): QqSession => {
  const id = `qq:${account}:group:${i}`
  return {
    id,
    externalId: id,
    contactExternalId: id,
    displayName: 'group',
    kind: 'group',
    messageCount: 1,
  }
}
const target = session(1)
it('QQ 会话响应即使外层账号一致，也拒绝混入其他账号的会话', async () => {
  const id = 'qq:67890:group:1'
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({
      ok: true,
      data: {
        account: { uin: account },
        sessions: [{ ...target, id, externalId: id, contactExternalId: id }],
        counts: { messages: 1 },
      },
    }),
  )
  await expect(listQqSessions('token', signal, { account })).rejects.toThrow(
    /QQ_ACCOUNT_NOT_DETECTED/,
  )
})
type RequestBody = { sessions: unknown[]; limit: number }
const requests: RequestBody[] = []
function requestBody(init?: RequestInit): RequestBody {
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON request')
  return JSON.parse(init.body) as RequestBody
}
function respond(messages: Array<Record<string, unknown>> = []) {
  return {
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({
        ok: true,
        data: {
          account: { uin: account },
          contacts: [],
          conversations: [],
          messages,
        },
      }),
  }
}

beforeEach(() => {
  requests.length = 0
  vi.stubGlobal('window', {
    location: { protocol: 'http:', hostname: '127.0.0.1' },
    localStorage: {
      getItem: () => {
        throw new Error('stale browser cursor')
      },
    },
  })
  vi.mocked(apiRequest).mockResolvedValue({ items: [] })
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      requests.push(requestBody(init))
      return Promise.resolve(respond())
    }),
  )
})
it('retries a disconnected QQ page without yielding twice', async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'))
  const pages = []
  for await (const page of qqImportPages('token', signal, account, [target], {}, false))
    pages.push(page)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(pages).toHaveLength(1)
})
it('accepts the API masked account receipt but rejects a short batch', async () => {
  const data = { account: { uin: account }, contacts: [], conversations: [], messages: [{}] }
  const receipt = {
    accountUin: '***',
    contacts: { received: 0 },
    conversations: { received: 0 },
    messages: { received: 1, imported: 1, duplicates: 0, failed: 0 },
  }
  vi.mocked(apiRequest)
    .mockResolvedValueOnce(receipt)
    .mockResolvedValueOnce({ ...receipt, messages: { ...receipt.messages, received: 0 } })
  expect(await importQqPayload('token', data)).toEqual(receipt)
  await expect(importQqPayload('token', data)).rejects.toThrow('回执')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('sends all 415 selected sessions in bounded requests without truncation or duplication', async () => {
  const targets = Array.from({ length: 415 }, (_, i) => session(i))
  const seen: string[] = []
  for await (const page of qqImportPages('token', signal, account, targets, {}, true)) {
    seen.push(...page.sessions.map((s) => s.id))
  }
  expect(seen).toEqual(targets.map((t) => t.id))
  expect(requests.flatMap((r) => r.sessions)).toEqual(seen)
  expect(requests.every((r) => r.sessions.length > 0 && r.sessions.length <= 200)).toBe(true)
})

it('only sends live coverage for all-time imports, never stale storage after deletion or restore', async () => {
  const coverage = { count: 3, digest: 'a'.repeat(64) }
  vi.mocked(apiRequest).mockResolvedValueOnce({ items: [{ externalId: target.id, ...coverage }] })
  for (const range of [{}, {}, { start: '2025-01-01' }]) {
    await qqImportPages('token', signal, account, [target], range, true).next()
  }
  expect(apiRequest).toHaveBeenCalledTimes(2)
  expect(requests.map((r) => r.sessions)).toEqual([
    [{ externalId: target.id, coverage }],
    [target.id],
    [target.id],
  ])
})

it('continues with the greatest exact same-second ID, rejects a repeating page', async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    externalId: `qq:${account}:group:${9007199254740993n - BigInt(i)}`,
    conversationExternalId: target.id,
    sentAt: '1970-01-01T00:01:39Z',
  }))
  vi.mocked(fetch).mockResolvedValue(respond(rows) as unknown as Response)
  const pages = qqImportPages('token', signal, account, [target], {}, true)
  expect((await pages.next()).done).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(1)
  await expect(pages.next()).rejects.toThrow('分页未前进')
  expect(requestBody(vi.mocked(fetch).mock.calls[1]?.[1]).sessions).toEqual([
    { externalId: target.id, afterTs: 99, afterId: '9007199254740993' },
  ])
})

it('never issues an empty selection or accepts another batch’s messages', async () => {
  await expect(readQqPayload('token', signal, { account, sessions: [] })).rejects.toThrow(
    '会话选择无效',
  )
  expect(fetch).not.toHaveBeenCalled()
  vi.mocked(fetch).mockResolvedValue(
    respond([{ conversationExternalId: session(2).id }]) as unknown as Response,
  )
  await expect(readQqPayload('token', signal, { account, sessions: [target.id] })).rejects.toThrow(
    '不属于本批',
  )
})
