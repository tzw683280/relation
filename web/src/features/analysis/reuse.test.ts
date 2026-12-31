import { expect, it, vi } from 'vitest'
import { apiRequest } from '@/lib/api-client'
import { reuse } from './reuse'
import type { CompletionSuccess } from './provider'
import { saveReport } from '@/features/reports/cloud'

vi.mock('@/lib/api-client', () => ({ apiRequest: vi.fn() }))

it('flushes an unsaved validated receipt before claiming more paid work', async () => {
  const api = vi.mocked(apiRequest)
  api
    .mockResolvedValueOnce({ id: 'ticket' })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ saved: true })
    .mockResolvedValueOnce({ content: 'valid' })
  const reply = {
    ok: true,
    content: 'valid',
    diagnostics: { status: 200 },
    truncated: false,
  } as CompletionSuccess
  const model = vi.fn(() => Promise.resolve(reply))
  const run = () =>
    reuse(
      {
        token: 'test',
        stage: 'read',
        contactId: 'one',
        context: [],
        validate: (s) => s === 'valid',
      },
      'kimi',
      'test',
      {},
      {},
      model,
      () => reply,
    )
  await expect(run()).rejects.toThrow('offline')
  expect(await run()).toEqual(reply)
  expect(model).toHaveBeenCalledOnce()
  expect(api.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([
    'claim',
    'finish',
    'finish',
    'claim',
  ])
})
it('keeps a single operation ID when a local integration save needs a retry', async () => {
  const api = vi.mocked(apiRequest)
  api.mockClear()
  api
    .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    .mockResolvedValueOnce({ item: { id: 'saved' } })
  await saveReport('test', { reportKind: 'integrated', title: 'test', content: {} })
  const body = api.mock.calls[0]?.[1]?.body
  expect(body).toMatchObject({ operationId: expect.any(String) })
  expect(api.mock.calls[1]?.[1]?.body).toEqual(body)
})
