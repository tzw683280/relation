import {
  formatTime,
  judgementLabels,
  type CloudReportContent,
} from '@/features/analysis/cloud-analysis'
import { outputBudgetFor, type ThinkingLevel } from '@/features/analysis/model-params'
import { requestChatCompletion, type ResolvedAnalysisProvider } from '@/features/analysis/provider'
import type { CloudReport } from '@/features/reports/cloud'
import type { ArchiveRecord, ArchiveStageRecord } from '@/features/archive/types'
import {
  advisorStyleLabels,
  type AdvisorAnalysis,
  type AdvisorMessage,
  type AdvisorReply,
  type AdvisorReplyStyle,
  type AdvisorReportOption,
} from '@/features/advisor/types'

/**
 * 沟通顾问的提示词、报告摘要与响应解析。
 * 复用现有模型请求链路（参数策略、错误分类、Key 读取），不新建供应商接入。
 */

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asStringList(value: unknown, max = 6): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, max)
}

/** 校验云端报告内容是否足够支撑顾问使用。 */
export function toAdvisorReport(report: CloudReport): AdvisorReportOption | null {
  const content = report.content as CloudReportContent | null
  if (!content || typeof content !== 'object') return null
  if (typeof content.headline !== 'string' || !Array.isArray(content.sections)) return null
  return {
    id: report.id,
    title: report.title,
    contactId: report.contactId,
    contactName: content.scope?.contactName || '未知联系人',
    createdAt: report.createdAt,
    status: report.status,
    content,
  }
}

/** 把已保存报告转成供模型理解的背景摘要，只读报告，不重新读取原始聊天。 */
export function buildReportDigest(content: CloudReportContent): string {
  const lines: string[] = [
    `报告标题：${content.headline}`,
    `联系人：${content.scope?.contactName ?? '未知'}；消息 ${content.scope?.analyzedMessages ?? 0} 条；时间 ${formatTime(
      content.scope?.firstAt ?? null,
    )} ~ ${formatTime(content.scope?.lastAt ?? null)}`,
    `整体概况：${clip(content.overview ?? '', 800)}`,
    '',
    '分区结论：',
  ]

  for (const section of content.sections) {
    if (section.claims.length === 0) continue
    lines.push(`- ${section.title}：`)
    for (const claim of section.claims.slice(0, 8)) {
      const judgement = judgementLabels[claim.judgement] ?? claim.judgement
      const note = claim.note ? `（${clip(claim.note, 200)}）` : ''
      lines.push(`  - [${judgement}] ${clip(claim.conclusion, 300)}${note}`)
    }
  }

  if (content.limitations.length > 0) {
    lines.push('', `报告局限：${content.limitations.slice(0, 4).map((item) => clip(item, 160)).join('；')}`)
  }
  return lines.join('\n')
}

/**
 * 把联系人长期关系档案转成顾问可用的背景摘要。
 * 只使用已保存的基线、当前状态与最近阶段结论，不重新读取原始聊天，也不调用模型。
 */
export function buildArchiveDigest(
  archive: ArchiveRecord,
  stages: ArchiveStageRecord[],
): string {
  const baseline = archive.baseline
  if (!baseline) return ''
  const latest = [...stages]
    .filter((stage) => stage.status === 'completed' && stage.changeSummary?.summary)
    .sort((a, b) => b.stageIndex - a.stageIndex)[0]
  const lines = [
    `联系人：${archive.contactName}`,
    `基线建立于 ${formatTime(new Date(baseline.createdAt).getTime())}，分析 ${baseline.analyzedMessages} 条消息。`,
    `当前关系状态：${archive.currentState?.summary ?? baseline.currentState ?? '暂无明确结论'}`,
    '互动模式：',
    ...baseline.interaction.slice(0, 6).map((item) => `- ${clip(item, 240)}`),
    '主动与回应：',
    ...baseline.initiative.slice(0, 4).map((item) => `- ${clip(item, 240)}`),
    '双方需求：',
    ...baseline.needs.slice(0, 4).map((item) => `- ${clip(item, 240)}`),
    '可能的需求错位：',
    ...baseline.mismatches.slice(0, 4).map((item) => `- ${clip(item, 240)}`),
  ]
  if (latest?.changeSummary?.summary) {
    lines.push(`最近一次阶段变化（阶段 ${latest.stageIndex}）：${clip(latest.changeSummary.summary, 400)}`)
  }
  if (baseline.limitations.length > 0) {
    lines.push(`分析局限：${baseline.limitations.slice(0, 3).map((item) => clip(item, 160)).join('；')}`)
  }
  return lines.join('\n')
}

export const ADVISOR_SYSTEM_PROMPT = `你是 Relation 的沟通顾问。你的任务不是替用户做决定，而是帮助用户看清当前沟通、准确表达真实意图，并给出自然可用的回复。

原则：
1. 只能依据「关系报告摘要」和用户本次提供的信息。报告不是原始聊天，不能假装知道报告里没有的内容。
2. 区分事实、合理推测和未知信息；证据不足时直接说明。
3. 不揣测对方内心，不诊断人格，不滥用心理学标签。
4. 不鼓励试探、冷暴力、情绪操纵或操控对方；优先帮助用户表达真实意图。
5. 建议要具体、自然、可执行，像用户自己会说的话，不要过度正式或套路化。
6. 不替用户决定是否继续这段关系。
7. 不写冗长重复的心理分析；一次给 1-3 条真正有区别的回复即可，不必凑满四种风格。
8. 只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释文字。

JSON 结构：
{
  "message": "对当前沟通的简短回应（2-5 句）",
  "analysis": {
    "goal": "用户真正想解决的问题",
    "situation": "当前沟通状态",
    "gap": "可能存在的理解偏差或需求错位",
    "impact": "用户当前表达可能给对方带来的感受",
    "risks": ["当前沟通中的风险"],
    "nextSteps": ["下一步可采取的沟通方式"],
    "uncertainty": ["证据不足、需要用户补充的信息"]
  },
  "replies": [
    { "style": "natural|gentle|direct|tactful", "text": "可直接发送的回复" }
  ]
}

首次分析尽量填写 analysis；后续追问可以把 analysis 设为 null，只给 message 和必要的 replies。`

export interface AdvisorPromptInput {
  report: { title: string; createdAt: string; content: CloudReportContent } | null
  /** 使用长期关系档案时的结构化摘要；与 report 二选一。 */
  archiveDigest?: string | null
  problem: string
  otherMessage?: string
  intent?: string
  history?: AdvisorMessage[]
  /** 用户对上一轮建议的反馈，用于调整表达。 */
  feedback?: string
  /** 用户要求换一种表达。 */
  regenerate?: boolean
}

/** 构造本次请求；报告只发送摘要，不发送原始聊天记录。 */
export function buildAdvisorPrompt(input: AdvisorPromptInput): { system: string; user: string } {
  const parts: string[] = []

  if (input.report) {
    parts.push(
      `【关系报告背景】\n这份报告生成于 ${formatTime(new Date(input.report.createdAt).getTime())}，只包含分析结论，不是原始聊天记录。`,
      buildReportDigest(input.report.content),
    )
  } else if (input.archiveDigest?.trim()) {
    parts.push(
      '【长期关系档案摘要】\n以下内容来自用户长期积累的关系档案，是结构化结论而非原始聊天记录；不得假装知道摘要之外的具体对话。',
      input.archiveDigest.trim(),
    )
  } else {
    parts.push(
      '【关系报告背景】\n用户没有选择关系报告或长期档案。你不知道双方过去的关系细节，不得假装了解他们的历史；请只基于用户本次描述给出通用沟通建议，并明确说明缺少背景。',
    )
  }

  parts.push(`【当前问题】\n${input.problem.trim()}`)
  if (input.otherMessage?.trim()) {
    parts.push(`【对方刚发来的消息】\n${clip(input.otherMessage.trim(), 1500)}`)
  }
  if (input.intent?.trim()) {
    parts.push(`【用户真正想表达的意思】\n${clip(input.intent.trim(), 1000)}`)
  }

  const history = (input.history ?? []).slice(-12)
  if (history.length > 0) {
    parts.push('【此前咨询记录】')
    for (const message of history) {
      parts.push(
        `${message.role === 'user' ? '用户' : '顾问'}：${clip(message.text || '（无文字）', 600)}`,
      )
      for (const reply of message.replies ?? []) {
        parts.push(`  建议（${advisorStyleLabels[reply.style]}）：${clip(reply.text, 400)}`)
      }
    }
  }

  if (input.feedback?.trim()) {
    parts.push(`【用户对上一轮建议的反馈】\n${clip(input.feedback.trim(), 600)}\n请据此调整，不要把一次反馈当成长期人格结论。`)
  }
  if (input.regenerate) {
    parts.push('用户希望换一种表达方式，请避免重复上一轮建议，给出不同措辞。')
  }

  parts.push('请按要求只输出 JSON。')
  return { system: ADVISOR_SYSTEM_PROMPT, user: parts.join('\n\n') }
}

function extractJson(raw: string): unknown {
  const text = raw.trim()
  const candidates = [text]
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced?.[1]) candidates.push(fenced[1])
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1))

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      // 继续尝试下一种提取方式。
    }
  }
  return null
}

const STYLE_ALIASES: Record<string, AdvisorReplyStyle> = {
  natural: 'natural',
  gentle: 'gentle',
  direct: 'direct',
  tactful: 'tactful',
  自然真诚: 'natural',
  自然: 'natural',
  温和体贴: 'gentle',
  温和: 'gentle',
  坦诚直接: 'direct',
  直接: 'direct',
  委婉表达: 'tactful',
  委婉: 'tactful',
}

function normalizeStyle(value: unknown): AdvisorReplyStyle {
  const key = typeof value === 'string' ? value.trim() : ''
  return STYLE_ALIASES[key] ?? STYLE_ALIASES[key.toLowerCase()] ?? 'natural'
}

function normalizeAnalysis(value: unknown): AdvisorAnalysis | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  return {
    goal: asString(record.goal ?? record['想解决的问题']),
    situation: asString(record.situation ?? record['沟通状态']),
    gap: asString(record.gap ?? record['理解偏差']),
    impact: asString(record.impact ?? record['可能感受']),
    risks: asStringList(record.risks ?? record['风险']),
    nextSteps: asStringList(record.nextSteps ?? record['下一步']),
    uncertainty: asStringList(record.uncertainty ?? record['不确定']),
  }
}

function normalizeReplies(value: unknown): AdvisorReply[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const replies: AdvisorReply[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const text = asString(record.text ?? record['回复'] ?? record['content'])
    if (!text || seen.has(text)) continue
    seen.add(text)
    replies.push({ style: normalizeStyle(record.style ?? record['风格']), text })
    if (replies.length >= 4) break
  }
  return replies
}

export interface AdvisorReplyResult {
  message: string
  analysis: AdvisorAnalysis | null
  replies: AdvisorReply[]
  promptTokens: number
  completionTokens: number
  reasoningTokens: number | null
  cachedTokens: number | null
  latencyMs: number
}

/** 解析模型输出；结构不合法时明确失败，不生成空建议。 */
export function parseAdvisorReply(
  raw: string,
): Omit<
  AdvisorReplyResult,
  'promptTokens' | 'completionTokens' | 'reasoningTokens' | 'cachedTokens' | 'latencyMs'
> {
  const parsed = extractJson(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('模型返回的内容不是合法 JSON，请重试或换一个模型。')
  }
  const record = parsed as Record<string, unknown>
  const message = asString(record.message ?? record['回应'] ?? record['分析'])
  const analysis = normalizeAnalysis(record.analysis ?? record['分析'])
  const replies = normalizeReplies(record.replies ?? record['回复建议'] ?? record['建议'])
  if (!message && replies.length === 0) {
    throw new Error('模型没有给出可用的分析或回复建议，请重试。')
  }
  return { message, analysis, replies }
}

export interface RequestAdvisorInput extends AdvisorPromptInput {
  provider: ResolvedAnalysisProvider
  /** 当前用户的思考档位；普通咨询默认中档，减少无意义推演。 */
  thinkingLevel?: ThinkingLevel
  signal?: AbortSignal
}

/** 发起一次顾问请求；失败直接抛出可读错误，不自动重复请求。 */
export async function requestAdvisorReply(input: RequestAdvisorInput): Promise<AdvisorReplyResult> {
  const prompt = buildAdvisorPrompt(input)
  const completion = await requestChatCompletion({
    config: input.provider.config,
    body: {
      model: input.provider.model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      max_tokens: outputBudgetFor(
        input.provider.config.providerId,
        input.provider.model,
        8000,
        0,
        input.thinkingLevel,
      ),
      stream: false,
    },
    thinkingLevel: input.thinkingLevel,
    signal: input.signal,
  })

  if (!completion.ok) {
    throw new Error(completion.message)
  }
  if (completion.truncated && !completion.content.trim()) {
    throw new Error('模型输出达到上限且没有正文，请换一个模型或缩短问题后重试。')
  }

  const parsed = parseAdvisorReply(completion.content)
  return {
    ...parsed,
    promptTokens: completion.usage.promptTokens,
    completionTokens: completion.usage.completionTokens,
    reasoningTokens: completion.diagnostics.reasoningTokens,
    cachedTokens: completion.diagnostics.cachedTokens,
    latencyMs: completion.latencyMs,
  }
}
