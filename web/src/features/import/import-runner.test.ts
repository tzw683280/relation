import { afterEach, describe, expect, it, vi } from 'vitest'

// 本测试只验证导入批次逻辑：把本机助手请求映射回可被下方 fetch mock 识别的路径。
vi.mock('@/lib/local-assistant/client', () => ({
  localRequest: async (path: string, options: { method?: string; body?: unknown }) => {
    const response = await fetch(`/api/v1${path}`, {
      method: options.method ?? 'GET',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    const payload = (await response.json()) as {
      ok: boolean
      data?: unknown
      error?: { message?: string }
    }
    if (!payload.ok) throw new Error(payload.error?.message ?? '本机助手读取失败')
    return payload.data
  },
}))

import {
  clearImportJobsForTests,
  importJobId,
  useImportJobStore,
  type ImportJob,
} from '@/features/import/import-jobs'
import { BATCH_SIZE, runImportJob } from '@/features/import/import-runner'

function envelope(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ ok: true, data }),
  } as unknown as Response
}

function failure(message: string) {
  return {
    ok: false,
    status: 502,
    json: () => Promise.resolve({ ok: false, error: { message } }),
  } as unknown as Response
}

function makeMessages(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    localId: index + 1,
    serverId: `srv-${index + 1}`,
    type: 1,
    typeName: '文本',
    time: '2024-01-01 00:00:00',
    timestamp: 1700000000 + index,
    senderIsSelf: false,
    senderWxid: 'wxid_a',
    senderName: '张三',
    text: `消息 ${index + 1}`,
    rawContent: '',
  }))
}

interface FetchOptions {
  /** 第 n 次读取消息时返回失败，用于模拟中途断开。 */
  failPageAt?: number
  failFirstWrite?: boolean
  shortReceipt?: boolean
  snapshot?: string
  snapshots?: string[]
  partial?: boolean
  /** 引擎报告的总数（默认等于真实消息数），用于模拟数量不一致。 */
  reportedTotal?: number
  cloudTotal?: number
  differentConversation?: boolean
}

function installFetch(messages: ReturnType<typeof makeMessages>, options: FetchOptions = {}) {
  const pageOffsets: number[] = []
  const batchSizes: number[] = []
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.includes('/api/v1/wechat/messages')) {
      const search = new URL(url, 'http://127.0.0.1:47654').searchParams
      pageOffsets.push(Number(search.get('offset') ?? 0))
      if (options.failPageAt === pageOffsets.length) {
        return Promise.resolve(failure('本地引擎读取失败'))
      }
      const offset = Number(search.get('offset') ?? 0)
      const rows = messages.filter((m) => m.timestamp >= Number(search.get('start') ?? 0))
      const limit = Number(search.get('limit') ?? 100)
      const snapshot = options.snapshots
        ? options.snapshots[Math.min(pageOffsets.length - 1, options.snapshots.length - 1)]
        : options.snapshot
      return Promise.resolve(
        envelope({
          items: rows.slice(offset, offset + limit),
          snapshot,
          partial: options.partial,
          total: options.reportedTotal ?? rows.length,
          displayName: '张三',
          isGroup: false,
        }),
      )
    }
    if (url.includes('/api/v1/contacts')) {
      return Promise.resolve(envelope({ item: { id: 'contact-1' } }))
    }
    if (url.includes('/api/v1/conversations')) {
      return Promise.resolve(
        envelope({
          item: {
            id: 'conv-1',
            contactId: 'contact-1',
            externalId: options.differentConversation ? 'other@chatroom' : 'wxid_a',
            kind: options.differentConversation ? 'group' : 'direct',
          },
        }),
      )
    }
    if (url.includes('/api/v1/messages/batch')) {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        messages: unknown[]
      }
      batchSizes.push(body.messages.length)
      if (options.failFirstWrite && batchSizes.length === 1)
        return Promise.resolve(failure('本机服务暂不可用'))
      if (options.shortReceipt) return Promise.resolve(envelope({ count: 1, received: 1 }))
      return Promise.resolve(
        envelope({ count: body.messages.length, received: body.messages.length }),
      )
    }
    if (url.includes('/api/v1/messages')) {
      return Promise.resolve(envelope({ items: [], total: options.cloudTotal ?? messages.length }))
    }
    throw new Error(`unexpected url ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return { pageOffsets, batchSizes }
}

const SCOPE = 'user-1:wxid_a'

function createJob(overrides: Partial<ImportJob> = {}): ImportJob {
  const job: ImportJob = {
    id: importJobId('wxid_a', {}),
    sessionId: 'wxid_a',
    displayName: '张三',
    kind: 'friend',
    avatarUrl: null,
    range: {},
    total: 0,
    offset: 0,
    read: 0,
    saved: 0,
    duplicates: 0,
    failed: 0,
    batches: 0,
    contactId: null,
    conversationId: null,
    cloudTotal: null,
    status: 'paused',
    lastError: null,
    startedAt: 1,
    updatedAt: 1,
    finishedAt: null,
    ...overrides,
  }
  useImportJobStore.getState().load(SCOPE)
  useImportJobStore.getState().save(job)
  return job
}

function storedJob(id: string) {
  return useImportJobStore.getState().jobs.find((job) => job.id === id)
}

afterEach(() => {
  clearImportJobsForTests()
  vi.unstubAllGlobals()
})

describe('全量导入：自动分批', () => {
  it('首批写入临时失败只重试写入，不重新读取', async () => {
    const { pageOffsets, batchSizes } = installFetch(makeMessages(3), { failFirstWrite: true })
    const job = await runImportJob('token', createJob().id)
    expect(job).toMatchObject({ status: 'completed', saved: 3, offset: 3 })
    expect(pageOffsets).toEqual([0])
    expect(batchSizes).toEqual([3, 3])
  })
  it('短回执不推进已保存位置', async () => {
    installFetch(makeMessages(3), { shortReceipt: true })
    const id = createJob().id
    await expect(runImportJob('token', id)).rejects.toThrow('回执')
    expect(storedJob(id)).toMatchObject({ status: 'failed', offset: 0 })
  })
  it('首批为空却声明仍有消息时不得完成', async () => {
    installFetch([], { reportedTotal: 7 })
    expect(await runImportJob('token', createJob().id)).toMatchObject({
      status: 'incomplete',
      total: 7,
      offset: 0,
    })
  })
  it('跨页同秒按已读行数续取，跨秒不会累加旧偏移', async () => {
    const rows = makeMessages(2100)
    for (const item of rows.slice(990, 1020)) item.timestamp = rows[990]!.timestamp
    const { pageOffsets } = installFetch(rows, { snapshot: 'fixed' })
    const job = await runImportJob('token', createJob().id)
    expect(pageOffsets).toEqual([0, 10, 1])
    expect(job.read).toBe(2100)
    expect(job.status).toBe('completed')
  })
  it('分片损坏即使可读数量吻合也不算完成', async () => {
    installFetch(makeMessages(2), { partial: true })
    const job = await runImportJob('token', createJob().id)
    expect(job.status).toBe('incomplete')
    expect(job.saved).toBe(2)
  })
  it('中途快照变化会从范围起点重新核对，不把旧快照当成完整导入', async () => {
    const rows = makeMessages(1200)
    const { pageOffsets } = installFetch(rows, { snapshots: ['snap-a', 'snap-b'] })
    const job = await runImportJob('token', createJob().id)
    expect(pageOffsets).toEqual([0, 1, 0, 1])
    expect(job.status).toBe('completed')
    expect(job.read).toBe(1200)
  })
  it('超过 20,000 条时继续分批直到全部读完，并每批立即保存', async () => {
    const messages = makeMessages(25_000)
    const { pageOffsets, batchSizes } = installFetch(messages, { cloudTotal: 25_000 })
    const job = createJob()

    const result = await runImportJob('token', job.id)

    expect(result.status).toBe('completed')
    expect(result.total).toBe(25_000)
    expect(result.read).toBe(25_000)
    expect(result.saved).toBe(25_000)
    expect(result.batches).toBe(Math.ceil(25_000 / BATCH_SIZE))
    // offset 从 0 起逐批推进，覆盖到最后一页，没有任何固定总量截断。
    expect(pageOffsets).toEqual(
      Array.from({ length: Math.ceil(25_000 / BATCH_SIZE) }, (_, index) => index * BATCH_SIZE),
    )
    expect(batchSizes.reduce((sum, size) => sum + size, 0)).toBe(25_000)
    expect(result.cloudTotal).toBe(25_000)
  })

  it('中途失败时保留已保存进度，重试从最后成功位置继续', async () => {
    const messages = makeMessages(2500)
    const failing = installFetch(messages, { failPageAt: 2 })

    const job = createJob()
    await expect(runImportJob('token', job.id)).rejects.toThrow()

    const failed = storedJob(job.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.failed).toBe(1)
    // 第一批 1000 条已保存成功，进度写入本机存储。
    expect(failed?.offset).toBe(BATCH_SIZE)
    expect(failed?.read).toBe(BATCH_SIZE)
    expect(failed?.saved).toBe(BATCH_SIZE)
    expect(failing.batchSizes.reduce((sum, size) => sum + size, 0)).toBe(BATCH_SIZE)
    const persisted = JSON.parse(localStorage.getItem(`relation.import.jobs.v1:${SCOPE}`) ?? '{}')
    expect(persisted.jobs[0].offset).toBe(BATCH_SIZE)

    const mismatched = installFetch(messages, { differentConversation: true })
    await expect(runImportJob('token', job.id)).rejects.toThrow('原任务与本机会话不匹配')
    expect(mismatched.pageOffsets).toEqual([])
    expect(storedJob(job.id)?.offset).toBe(BATCH_SIZE)

    const retry = installFetch(messages)
    const result = await runImportJob('token', job.id)

    // 重试从第 1000 条开始，不重读已完成的批次。
    expect(retry.pageOffsets).toEqual([1000, 2000])
    expect(result.status).toBe('completed')
    expect(result.read).toBe(2500)
    expect(result.saved).toBe(2500)
  })

  it('读取数量与引擎总数不一致时标记为 incomplete，不虚报完成', async () => {
    const messages = makeMessages(2500)
    installFetch(messages, { reportedTotal: 3000, cloudTotal: 2500 })
    const job = createJob()

    const result = await runImportJob('token', job.id)

    expect(result.status).toBe('incomplete')
    expect(result.read).toBe(2500)
    expect(result.total).toBe(3000)
    expect(result.lastError).toContain('数量核对不一致')
  })

  it('云端数量核对失败时也不显示全部导入完成', async () => {
    const messages = makeMessages(1200)
    installFetch(messages, { cloudTotal: 10 })
    const job = createJob()

    const result = await runImportJob('token', job.id)

    expect(result.read).toBe(1200)
    expect(result.status).toBe('incomplete')
  })

  it('刷新后残留的「导入中」任务恢复为可继续状态', () => {
    createJob({ status: 'running', offset: 500, read: 500, total: 1200 })
    useImportJobStore.getState().load(SCOPE)

    const job = storedJob(importJobId('wxid_a', {}))
    expect(job?.status).toBe('paused')
  })
})
