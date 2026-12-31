import { beforeEach, describe, expect, it, vi } from 'vitest'

import { apiRequest } from '@/lib/api-client'
import {
  AnalysisFailure,
  normalizeReportOutput,
  resolveClaims,
  type AnalysisMemoryEntry,
  type AnalysisSourceMessage,
} from '@/features/analysis/cloud-analysis'
import { contextCapacityFor, planReading } from '@/features/analysis/capacity'
import { parseJsonChat, parseTxtChat, sortByTime } from '@/features/analysis/transcript'
import { analyzeChunk, generateReport } from '@/features/analysis/cloud-analysis'
import { runAnalysisSession, saveSessionReport } from '@/features/analysis/engine'
import { getSession, updateSession, type AnalysisSession } from '@/features/analysis/sessions'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'

vi.mock('@/lib/api-client', () => ({ apiRequest: vi.fn() }))
vi.mock('@/features/analysis/sessions', () => ({ updateSession: vi.fn(), getSession: vi.fn() }))
vi.mock('@/features/analysis/cloud-analysis', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...(actual as Record<string, unknown>),
    analyzeChunk: vi.fn(),
    generateReport: vi.fn(),
  }
})

const mockedApi = vi.mocked(apiRequest)
const mockedUpdate = vi.mocked(updateSession)
const mockedChunk = vi.mocked(analyzeChunk)
const mockedReport = vi.mocked(generateReport)

const provider: ResolvedAnalysisProvider = {
  config: {
    providerId: 'kimi',
    apiKey: 'sk-test',
    model: 'kimi-k3',
    updatedAt: new Date().toISOString(),
  },
  providerName: 'Kimi',
  model: 'kimi-k3',
}

function makeMessages(count: number, chars = 500): AnalysisSourceMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m-${index}`,
    externalId: `ext-${index}`,
    sender: index % 2 === 0 ? '我' : '对方',
    senderIsSelf: index % 2 === 0,
    timestamp: 1_700_000_000_000 + index * 60_000,
    timeLabel: `2026-01-01 10:${String(index % 60).padStart(2, '0')}`,
    text: '中'.repeat(chars),
  }))
}

function makeSession(overrides: Partial<AnalysisSession> = {}): AnalysisSession {
  return {
    id: 'session-1',
    source: 'file',
    contactId: null,
    conversationId: null,
    projectId: null,
    batchIndex: null,
    batchTotal: null,
    fileName: null,
    fileChecksum: null,
    rangeFrom: null,
    rangeTo: null,
    rangeFirstAt: null,
    rangeLastAt: null,
    title: '聊天记录.txt',
    fingerprint: 'file:聊天记录.txt',
    contactName: '聊天记录.txt',
    conversationTitle: '聊天记录.txt',
    isGroup: false,
    messages: [],
    messageTotal: 0,
    messageChars: 0,
    cursor: 0,
    memory: [],
    status: 'reading',
    provider: 'kimi',
    model: 'kimi-k3',
    requests: [],
    lastError: null,
    reportId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function reportFixture() {
  return {
    version: 2 as const,
    headline: '标题',
    overview: '概况',
    sections: [],
    limitations: [],
    segments: [],
    droppedClaims: 0,
    scope: {
      contactId: null,
      contactName: '聊天记录.txt',
      conversationId: null,
      conversationTitle: '聊天记录.txt',
      isGroup: false,
      totalMessages: 0,
      analyzedMessages: 0,
      firstAt: null,
      lastAt: null,
    },
    model: {
      providerId: 'kimi',
      providerName: 'Kimi',
      model: 'kimi-k3',
      latencyMs: 0,
      generatedAt: Date.now(),
      mode: 'live' as const,
    },
  }
}

let storedSession: AnalysisSession

beforeEach(() => {
  mockedApi.mockReset()
  mockedUpdate.mockReset()
  mockedChunk.mockReset()
  mockedReport.mockReset()
  storedSession = makeSession()
  // 模拟服务端 PATCH：未提交的字段保持原值，避免把 memory 等状态误清空。
  mockedUpdate.mockImplementation((_token, _id, patch) => {
    storedSession = makeSession({ ...storedSession, ...patch })
    return Promise.resolve(storedSession)
  })
  mockedApi.mockImplementation(() => Promise.resolve({ item: { id: 'report-1' } }))
  mockedChunk.mockResolvedValue({
    observations: ['观察'],
    claims: [],
    attempts: 1,
    latencyMs: 1,
    promptTokens: 10,
    completionTokens: 5,
    reasoningTokens: null,
    cachedTokens: null,
  })
  mockedReport.mockResolvedValue({
    report: reportFixture(),
    latencyMs: 1,
    promptTokens: 10,
    completionTokens: 5,
    reasoningTokens: null,
    cachedTokens: null,
  })
})

describe('容量判断与分段计划', () => {
  it('完整记录放得下时只产生一个分段', () => {
    const plan = planReading(makeMessages(10, 20), 'deepseek-flash')
    expect(plan.singleShot).toBe(true)
    expect(plan.ranges).toHaveLength(1)
    expect(plan.ranges[0]).toMatchObject({ from: 0, to: 10 })
  })

  it('按官方规格判断容量，而不是一律按保守值分批', () => {
    // DeepSeek V4 系列官方上下文 1M、最大输出 384K。
    expect(contextCapacityFor('deepseek-flash', 'deepseek')).toMatchObject({
      contextTokens: 1_000_000,
      maxOutputTokens: 384_000,
      source: 'known',
    })
    expect(contextCapacityFor('glm-5.3', 'zhipu')).toMatchObject({
      contextTokens: 1_000_000,
      maxOutputTokens: 128_000,
    })
    expect(contextCapacityFor('glm-4.7', 'zhipu')).toMatchObject({ contextTokens: 200_000 })
    // 清单里没有的自定义模型才使用保守值。
    expect(contextCapacityFor('my-private-model', 'kimi')).toMatchObject({
      contextTokens: 32_000,
      source: 'conservative',
    })
    // 30k 字符的聊天记录在 1M 模型下一次即可分析。
    expect(
      planReading(makeMessages(60, 500), 'deepseek-flash', { providerId: 'deepseek' }).singleShot,
    ).toBe(true)
  })

  it('超出容量时按 token 预算切分且不丢消息', () => {
    // K2.5 上下文 262K、输出上限 32768，300k 字符必然需要分段。
    const messages = makeMessages(600, 500)
    const plan = planReading(messages, 'kimi-k2.5', { providerId: 'kimi' })
    expect(plan.singleShot).toBe(false)
    expect(plan.ranges[0]?.from).toBe(0)
    expect(plan.ranges[plan.ranges.length - 1]?.to).toBe(messages.length)
    for (let index = 1; index < plan.ranges.length; index += 1) {
      expect(plan.ranges[index]?.from).toBe(plan.ranges[index - 1]?.to)
    }
  })
})

describe('聊天文本解析', () => {
  it('解析 TXT 并保留时间、发送者与正文', () => {
    const parsed = parseTxtChat(
      [
        '[2026-01-01 12:30:00] 用户A：今天过得怎么样？',
        '[2026-01-01 12:31:20] 用户B：还不错，你呢？',
      ].join('\n'),
    )
    expect(parsed.messages).toHaveLength(2)
    expect(parsed.messages[0]).toMatchObject({ sender: '用户A', text: '今天过得怎么样？' })
    expect(parsed.messages[0]?.timestamp).not.toBeNull()
    expect(parsed.messages[1]?.sender).toBe('用户B')
  })

  it('解析 JSON 消息数组', () => {
    const parsed = parseJsonChat(
      JSON.stringify({
        messages: [
          { sender: '小明', content: '在吗', timestamp: 1_700_000_000_000 },
          { sender: '我', content: '在', time: '2023-11-14 22:13:20' },
        ],
      }),
    )
    expect(parsed.messages).toHaveLength(2)
    expect(parsed.messages[0]?.sender).toBe('小明')
  })

  it('按时间排序但保留时间缺失的原始顺序', () => {
    const sorted = sortByTime([
      { ...makeMessages(1)[0]!, id: 'b', timestamp: 200 },
      { ...makeMessages(1)[0]!, id: 'a', timestamp: 100 },
    ])
    expect(sorted.map((item) => item.id)).toEqual(['a', 'b'])
  })
})

describe('报告结构与证据绑定', () => {
  it('归一化十二分区并接受中文标题', () => {
    const draft = normalizeReportOutput({
      headline: '标题',
      overview: '概况',
      sections: [
        {
          key: '双方关系概况',
          claims: [{ conclusion: '经常互相问候', judgement: '事实', evidenceMessageIds: ['m-1'] }],
        },
        {
          key: 'overview',
          claims: [{ conclusion: '关系稳定', judgement: 'inference', evidenceMessageIds: ['m-2'] }],
        },
      ],
    })
    const claims = draft.sections.get('overview') ?? []
    expect(claims.length).toBe(2)
    expect(claims[0]?.judgement).toBe('fact')
  })

  it('无法回查引用时保留综合判断，不伪造原文', () => {
    const map = new Map([['m-1', makeMessages(1)[0]!]])
    const result = resolveClaims(
      [
        { id: 'a', conclusion: '有证据', judgement: 'fact', evidenceMessageIds: ['m-1'] },
        { id: 'b', conclusion: '伪造证据', judgement: 'fact', evidenceMessageIds: ['不存在'] },
        {
          id: 'c',
          conclusion: '双方已经把关系说清楚',
          judgement: 'inference',
          evidenceMessageIds: [],
        },
      ],
      map,
    )
    expect(result.claims.map((claim) => claim.id)).toEqual(['a', 'b', 'c'])
    expect(result.claims[1]?.evidence).toEqual([])
    expect(result.claims[1]?.judgement).toBe('inference')
    expect(result.dropped).toBe(0)
  })
})

describe('统一分析引擎的断点续读', () => {
  it('完整记录可一次放入上下文时不调用分段阅读', async () => {
    const messages = makeMessages(10, 20)
    const session = makeSession({ messages, messageTotal: 10 })

    await runAnalysisSession({
      token: 'token',
      session,
      provider: { ...provider, model: 'deepseek-flash' },
    })

    expect(mockedChunk).not.toHaveBeenCalled()
    expect(mockedReport).toHaveBeenCalledTimes(1)
    expect(mockedReport.mock.calls[0]?.[0].memories).toEqual([])
    const completed = mockedUpdate.mock.calls.some(([, , patch]) => patch.status === 'completed')
    expect(completed).toBe(true)
  })

  it('在成功批次边界暂停，保留游标且不进入报告生成', async () => {
    const controller = new AbortController()
    const messages = makeMessages(600, 500)
    const session = makeSession({ messages, messageTotal: messages.length })
    await expect(
      runAnalysisSession({
        token: 'token',
        session,
        provider: { ...provider, model: 'kimi-k2.5' },
        signal: controller.signal,
        onSession: (next) => {
          if (next.memory.length === 1) controller.abort()
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(mockedChunk).toHaveBeenCalledOnce()
    expect(storedSession.cursor).toBeGreaterThan(0)
    expect(mockedReport).not.toHaveBeenCalled()
  })
  it('中断后从上次成功位置继续，不重复已读内容', async () => {
    const messages = makeMessages(60, 500)
    const memory: AnalysisMemoryEntry = {
      from: 0,
      to: 4,
      fromAt: messages[0]?.timestamp ?? null,
      toAt: messages[3]?.timestamp ?? null,
      observations: ['已读部分'],
      claims: [],
    }
    const session = makeSession({
      messages,
      messageTotal: 60,
      cursor: 4,
      memory: [memory],
    })

    await runAnalysisSession({ token: 'token', session, provider })

    expect(mockedChunk).toHaveBeenCalled()
    const firstCall = mockedChunk.mock.calls[0]?.[0]
    expect(firstCall?.chunk[0]?.id).toBe('m-4')
    const reportCall = mockedReport.mock.calls[0]?.[0]
    expect(reportCall?.memories[0]).toEqual(memory)
    expect(reportCall?.memories.length).toBe(1 + mockedChunk.mock.calls.length)
  })

  it('阅读失败时不推进游标，并保存可读的失败原因', async () => {
    const messages = makeMessages(600, 500)
    const session = makeSession({ messages, messageTotal: 600, cursor: 4, memory: [] })
    mockedChunk.mockRejectedValue(
      new AnalysisFailure({
        stage: 'read',
        kind: 'empty',
        detail: '模型返回了空正文',
        diagnostics: null,
      }),
    )

    await expect(
      runAnalysisSession({
        token: 'token',
        session,
        // 使用上下文较小的模型，确保这条用例走分段阅读路径。
        provider: { ...provider, model: 'kimi-k2.5' },
      }),
    ).rejects.toBeInstanceOf(AnalysisFailure)
    const failed = mockedUpdate.mock.calls.find(([, , patch]) => patch.status === 'failed')
    expect(failed).toBeTruthy()
    expect(failed?.[2].lastError?.kind).toBe('empty')
    const advanced = mockedUpdate.mock.calls.some(
      ([, , patch]) => typeof patch.cursor === 'number' && patch.cursor > 4,
    )
    expect(advanced).toBe(false)
    expect(mockedReport).not.toHaveBeenCalled()
  })

  it('分段格式修复耗尽时不登记失败消息，恢复后补齐再生成报告', async () => {
    const messages = makeMessages(600, 500)
    storedSession = makeSession({ messages, messageTotal: messages.length })
    const current = { ...provider, model: 'kimi-k2.5' }
    mockedChunk.mockRejectedValueOnce(
      new AnalysisFailure({
        stage: 'read',
        kind: 'json_parse',
        detail: '已用尽格式修复机会',
      }),
    )
    await expect(
      runAnalysisSession({ token: 'token', session: storedSession, provider: current }),
    ).rejects.toMatchObject({ kind: 'json_parse' })
    expect(mockedReport).not.toHaveBeenCalled()
    expect(mockedUpdate.mock.calls.some(([, , patch]) => patch.analyzedMessageIds?.length)).toBe(
      false,
    )
    await runAnalysisSession({ token: 'token', session: storedSession, provider: current })
    const completed = mockedUpdate.mock.calls.find(([, , patch]) => patch.status === 'completed')
    expect(completed?.[2].analyzedMessageIds).toEqual(messages.map((message) => message.id))
    expect(mockedReport).toHaveBeenCalledTimes(1)
    const post = mockedApi.mock.calls.find(([path]) => path === '/api/v1/reports')
    expect(post?.[1]?.body).toMatchObject({ analysisSessionId: storedSession.id })
  })

  it('从原始数据重新校验已保存的片段，原文改变时不会再发送给模型', async () => {
    const messages = makeMessages(600, 500)
    storedSession = makeSession({ messages, messageTotal: messages.length })
    const currentProvider = { ...provider, model: 'kimi-k2.5' }
    mockedReport.mockRejectedValueOnce(
      new AnalysisFailure({ stage: 'report', kind: 'timeout', detail: '超时' }),
    )
    await expect(
      runAnalysisSession({ token: 'token', session: storedSession, provider: currentProvider }),
    ).rejects.toThrow()
    const calls = mockedChunk.mock.calls.length
    const changed = messages.map((message, index) =>
      index === 0 ? { ...message, text: '已更改' } : message,
    )
    await expect(
      runAnalysisSession({
        token: 'token',
        session: { ...storedSession, messages: changed },
        provider: currentProvider,
      }),
    ).rejects.toMatchObject({ kind: 'source_changed' })
    expect(mockedChunk).toHaveBeenCalledTimes(calls)
    expect(mockedReport).toHaveBeenCalledTimes(1)
  })

  it('调用综合模型前先持久化 synthesizing，完成后才标记 completed', async () => {
    const messages = makeMessages(10, 20)
    const session = makeSession({ messages, messageTotal: 10 })

    await runAnalysisSession({ token: 'token', session, provider })

    const statuses = mockedUpdate.mock.calls.map(([, , patch]) => patch.status)
    expect(statuses).toContain('synthesizing')
    expect(statuses).toContain('saving')
    expect(statuses.indexOf('synthesizing')).toBeLessThan(statuses.indexOf('saving'))
    expect(statuses.indexOf('saving')).toBeLessThan(statuses.indexOf('completed'))
    // 只有报告保存成功后才写入 reportId。
    const completed = mockedUpdate.mock.calls.find(([, , patch]) => patch.status === 'completed')
    expect(completed?.[2].reportId).toBe('report-1')
  })

  it('综合请求失败时记录 failed，不会留下完成状态', async () => {
    const messages = makeMessages(10, 20)
    const session = makeSession({ messages, messageTotal: 10 })
    mockedReport.mockRejectedValue(
      new AnalysisFailure({
        stage: 'report',
        kind: 'timeout',
        detail: '请求超时（180 秒）',
        diagnostics: null,
      }),
    )

    await expect(runAnalysisSession({ token: 'token', session, provider })).rejects.toBeInstanceOf(
      AnalysisFailure,
    )

    const statuses = mockedUpdate.mock.calls.map(([, , patch]) => patch.status)
    expect(statuses).toContain('synthesizing')
    expect(statuses).toContain('failed')
    expect(statuses).not.toContain('completed')
    const failed = mockedUpdate.mock.calls.find(([, , patch]) => patch.status === 'failed')
    expect(failed?.[2].lastError?.stage).toBe('综合生成报告')
    expect(mockedApi).not.toHaveBeenCalled()
  })

  it('完成回执丢失时核对已提交结果，不回写失败状态', async () => {
    const session = makeSession({ messages: makeMessages(10, 20), messageTotal: 10 })
    const update = mockedUpdate.getMockImplementation()!
    mockedUpdate.mockImplementation((token, id, patch) =>
      patch.status === 'completed'
        ? Promise.reject(new Error('lost response'))
        : update(token, id, patch),
    )
    vi.mocked(getSession).mockResolvedValueOnce({
      ...session,
      status: 'completed',
      reportId: 'report-1',
    })
    const result = await runAnalysisSession({ token: 'token', session, provider })
    expect(result.reportId).toBe('report-1')
    expect(mockedReport).toHaveBeenCalledOnce()
    expect(mockedUpdate.mock.calls.at(-1)?.[2].status).toBe('completed')
  })
  it('报告已生成但保存失败时保留草稿，重试只保存不再次调用模型', async () => {
    const messages = makeMessages(10, 20)
    const session = makeSession({ messages, messageTotal: 10 })
    const update = mockedUpdate.getMockImplementation()!
    let failDraft = true
    mockedUpdate.mockImplementation((token, id, patch) => {
      if (patch.reportDraft && failDraft) {
        failDraft = false
        return Promise.reject(new Error('草稿写入暂时失败'))
      }
      return update(token, id, patch)
    })
    let failPost = true
    mockedApi.mockImplementation((path) => {
      if (path === '/api/v1/reports' && failPost) {
        failPost = false
        return Promise.reject(new Error('服务端暂时不可用'))
      }
      return Promise.resolve({ item: { id: 'report-1' } })
    })

    await expect(runAnalysisSession({ token: 'token', session, provider })).rejects.toBeInstanceOf(
      AnalysisFailure,
    )

    const draftPatch = mockedUpdate.mock.calls.find(([, , patch]) => patch.reportDraft)
    expect(draftPatch?.[2].status).toBe('saving')
    expect(mockedReport).toHaveBeenCalledTimes(1)
    const failed = mockedUpdate.mock.calls.find(
      ([, , patch]) => patch.status === 'saving' && patch.lastError,
    )
    expect(failed?.[2].lastError?.stage).toBe('保存报告')
    expect(failed?.[2].reportDraft).toEqual(draftPatch?.[2].reportDraft)

    // 刷新后只恢复保存：使用草稿写报告表，不再调用模型。
    await saveSessionReport({
      token: 'token',
      session: makeSession({ ...storedSession, messages }),
    })

    expect(mockedReport).toHaveBeenCalledTimes(1)
    const statuses = mockedUpdate.mock.calls.map(([, , patch]) => patch.status)
    expect(statuses).toContain('completed')
  })
})
