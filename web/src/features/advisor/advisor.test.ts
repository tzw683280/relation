import { describe, expect, it, vi } from 'vitest'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import {
  advisorMessages,
  parseConversationReply,
  requestAdvisorTurn,
  requestReportFusion,
} from './ai'
import type { AdvisorWorkspace } from './workspace'

const { complete } = vi.hoisted(() => ({ complete: vi.fn() }))
vi.mock('@/features/analysis/provider', () => ({ requestChatCompletion: complete }))
const workspace: AdvisorWorkspace = {
  contactId: 'a',
  identity: { name: '甲', platform: 'qq' },
  chatId: 'first',
  chats: [],
  initializedAt: null,
  summary: ['1'],
  revision: null,
  report: { id: null, title: '示例关系报告', origin: 'upload', brief: '报告概况' },
  recap: '未解决的话题',
  recapBatch: [],
  before: null,
  contextAfter: 1,
  digest: '',
  refreshDigest: false,
  entries: [
    {
      id: '1',
      at: 0,
      category: 'need',
      certainty: 'user_fact',
      text: '保留我的沟通目标',
      source: 'user',
    },
  ],
  messages: [
    { id: '1', role: 'user', text: '清空前的原文', turnId: '1', at: 1 },
    { id: '2', role: 'user', text: '我想先听对方说', turnId: '2', at: 2 },
    { id: '3', role: 'assistant', text: '可以先问一个开放式问题', turnId: '2', at: 3 },
  ],
}

describe('报告式沟通顾问', () => {
  it('使用已关联报告、带依据的记忆和有限对话上下文', () => {
    const messages = advisorMessages(workspace, '那我明天怎么说？', 'a')
    expect(messages[0]?.content).toContain('报告概况')
    expect(messages[0]?.content).toContain('[用户确认] 保留我的沟通目标')
    expect(messages.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(JSON.stringify(messages)).not.toContain('清空前的原文')
  })

  it('过滤凭空提取与无效标签，保留来源明确的用户感受', () => {
    const result = parseConversationReply(
      JSON.stringify({
        answer: '我理解你的担心。',
        memory: [
          { category: 'need', kind: 'user_feeling', quote: '我有点紧张', text: '紧张' },
          { category: 'need', kind: 'self_report', quote: '从未说过', text: '伪造' },
          { category: 'recent', kind: 'user_fact', quote: '我有点紧张', text: '越权标记' },
        ],
      }),
      '我有点紧张',
    )
    expect(result.proposals).toMatchObject([{ kind: 'user_feeling', quote: '我有点紧张' }])
  })

  it('正常的一轮回答和记忆提取共用同一个模型请求', async () => {
    complete.mockResolvedValue({
      ok: true,
      content: JSON.stringify({ answer: '先说明自己的感受。', memory: [] }),
    })
    const provider = {
      model: 'configured-model',
      config: { providerId: 'kimi' },
    } as ResolvedAnalysisProvider
    await expect(
      requestAdvisorTurn(provider, workspace, '我该怎么说？', new AbortController().signal, 'a'),
    ).resolves.toMatchObject({ answer: '先说明自己的感受。', proposals: [] })
    expect(complete).toHaveBeenCalledOnce()
    await expect(
      requestAdvisorTurn(
        provider,
        { ...workspace, report: null },
        '我该怎么说？',
        new AbortController().signal,
        'a',
      ),
    ).rejects.toThrow('请先关联')
    expect(complete).toHaveBeenCalledOnce()
  })

  it('只在更新批次整理跨对话摘要，异常字段不替换摘要', () => {
    const state = { ...workspace, digest: '之前目标', refreshDigest: true }
    expect(advisorMessages(state, '继续', 'a')[0]?.content).toContain('更新 digest')
    expect(advisorMessages(workspace, '继续', 'a')[0]?.content).not.toContain('更新 digest')
    expect(
      parseConversationReply(JSON.stringify({ answer: '好的', digest: {} }), '继续').digest,
    ).toBeUndefined()
  })

  it('在模型调用前检查报告归属和版本，拒绝超出报告范围的引用', async () => {
    complete.mockClear()
    const provider = {
      model: 'configured-model',
      config: { providerId: 'kimi' },
    } as ResolvedAnalysisProvider
    const prepared = {
      contactId: 'a',
      revision: null,
      report: workspace.report!,
      material: [{ text: '报告观察', fact: false }],
      fingerprint: 'fingerprint',
    }
    const signal = new AbortController().signal
    await expect(
      requestReportFusion(provider, workspace, { ...prepared, contactId: 'b' }, 'a', signal),
    ).rejects.toThrow('联系人')
    await expect(
      requestReportFusion(provider, workspace, { ...prepared, revision: 'old' }, 'a', signal),
    ).rejects.toThrow('记忆已更新')
    expect(complete).not.toHaveBeenCalled()
    complete.mockResolvedValue({
      ok: true,
      content: JSON.stringify({
        brief: '更新',
        findings: [{ category: 'background', text: '观察', reference: 3, certainty: 'inference' }],
      }),
    })
    await expect(requestReportFusion(provider, workspace, prepared, 'a', signal)).rejects.toThrow(
      '原记忆已保留',
    )
    expect(complete).toHaveBeenCalledOnce()
  })

  it('拒绝缺失或错配的联系人，排除已经失效的记忆', () => {
    for (const id of ['', 'b'])
      expect(() => advisorMessages(workspace, '继续', id)).toThrow('联系人')
    const changed: AdvisorWorkspace = {
      ...workspace,
      entries: workspace.entries.map((entry) => ({ ...entry, status: 'refuted' })),
    }
    expect(JSON.stringify(advisorMessages(changed, '继续', 'a'))).not.toContain('保留我的沟通目标')
  })
})
