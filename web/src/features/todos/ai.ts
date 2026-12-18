import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { outputBudgetFor } from '@/features/analysis/model-params'
import { requestChatCompletion, type ResolvedAnalysisProvider } from '@/features/analysis/provider'
import {
  todoCategoryOptions,
  type ScanCandidateInput,
  type TaskKind,
  type TodoCategory,
  type TodoConfidence,
} from '@/features/todos/types'

/**
 * 聊天记录 → 待办的提示词与输出解析。
 *
 * 只依据用户本次选择的会话与时间范围；证据必须能映射回真实消息，
 * 证据无法回查时保留上次成功检查点，他人任务不会归属给用户。
 */

export interface ScanContext {
  targetName: string
  targetKind: 'group' | 'direct'
  selfAliases: string[]
  rangeLabel: string
  messages: AnalysisSourceMessage[]
  /** 当前联系人的长期记忆摘要；只用于识别历史承诺，不改变归属规则。 */
  memoryContext?: string | null
}

export interface ParsedScanTask {
  title: string
  description: string
  category: TodoCategory
  dueAt: Date | null
  dueHint: string | null
  proposer: string | null
  taskKind: TaskKind
  attribution: 'user' | 'uncertain'
  attributionReason: string | null
  confidence: TodoConfidence
  evidenceMessageIds: string[]
}

const CATEGORY_ALIASES: Record<string, TodoCategory> = {
  study: 'study',
  学习: 'study',
  学业: 'study',
  work: 'work',
  工作: 'work',
  client: 'client',
  客户: 'client',
  客户跟进: 'client',
  商务: 'client',
  meeting: 'meeting',
  会议: 'meeting',
  material: 'material',
  材料: 'material',
  材料准备: 'material',
  文档: 'material',
  reply: 'reply',
  回复: 'reply',
  沟通回复: 'reply',
  沟通: 'reply',
  life: 'life',
  生活: 'life',
  生活事务: 'life',
  other: 'other',
  其他: 'other',
}

const TASK_KIND_ALIASES: Record<string, TaskKind> = {
  explicit: 'explicit',
  task: 'explicit',
  明确任务: 'explicit',
  明确: 'explicit',
  promise: 'promise',
  commitment: 'promise',
  用户承诺: 'promise',
  承诺: 'promise',
  reply: 'reply',
  待回复: 'reply',
  回复: 'reply',
  followup: 'followup',
  follow_up: 'followup',
  后续跟进: 'followup',
  跟进: 'followup',
  inferred: 'inferred',
  inference: 'inferred',
  隐含任务: 'inferred',
  ai推测: 'inferred',
  ai猜测: 'inferred',
  推测: 'inferred',
}

const CONFIDENCE_ALIASES: Record<string, TodoConfidence> = {
  high: 'high',
  高: 'high',
  较高: 'high',
  medium: 'medium',
  中: 'medium',
  中等: 'medium',
  low: 'low',
  低: 'low',
  较低: 'low',
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function pickString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = asString(record[key])
    if (value) return value
  }
  return ''
}

function normalizeCategory(value: unknown): TodoCategory {
  const key = asString(value).toLowerCase()
  return CATEGORY_ALIASES[key] ?? CATEGORY_ALIASES[asString(value)] ?? 'other'
}

function normalizeTaskKind(value: unknown): TaskKind {
  const key = asString(value).toLowerCase()
  return TASK_KIND_ALIASES[key] ?? TASK_KIND_ALIASES[asString(value)] ?? 'inferred'
}

function normalizeConfidence(value: unknown): TodoConfidence {
  const key = asString(value).toLowerCase()
  return CONFIDENCE_ALIASES[key] ?? CONFIDENCE_ALIASES[asString(value)] ?? 'medium'
}

/** 只接受明确的绝对时间；「明天」「周五」等相对表述留在 dueHint，不猜日期。 */
function parseAbsoluteTime(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  if (!/^\d{4}-\d{2}-\d{2}/.test(text) && !/^\d{4}\/\d{1,2}\/\d{1,2}/.test(text)) return null
  const date = new Date(text.replace(/\//g, '-'))
  return Number.isNaN(date.getTime()) ? null : date
}

function parseEvidenceIndexes(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const result: number[] = []
  for (const item of value) {
    if (typeof item === 'number' && Number.isInteger(item) && item > 0) {
      result.push(item)
    } else if (typeof item === 'string') {
      // 只接受纯序号（如 "3"、"#3"）；从消息 ID 等文本里截数字会绑到别的消息上。
      const match = item.trim().match(/^#?(\d+)$/)
      if (match) result.push(Number(match[1]))
    }
  }
  return [...new Set(result)]
}

/**
 * 归属归一化：
 * - user：判断为用户任务；
 * - uncertain：归属不明确，进入待确认；
 * - other：他人的任务，直接丢弃，不写入任何结果。
 */
function normalizeAttribution(value: unknown): 'user' | 'uncertain' | 'other' {
  const key = asString(value).toLowerCase()
  if (['other', 'others', 'someone_else', '他人', '别人', '其他成员', 'not_user'].includes(key)) {
    return 'other'
  }
  if (
    ['uncertain', 'unclear', 'unknown', '不确定', '待确认', '归属不确定', '不明确'].includes(key)
  ) {
    return 'uncertain'
  }
  if (['user', 'self', 'me', '用户', '我', '当前用户', '本人'].includes(key)) return 'user'
  return 'uncertain'
}

export const TODO_SCAN_SYSTEM_PROMPT = `你是 Relation 的待办识别助手。你的任务是从用户明确选择的聊天记录中，找出「当前登录用户需要处理的事情」，帮助用户不必反复翻阅聊天记录。

识别范围（五类）：
1. explicit 明确任务：有人明确要求用户完成某事，例如老师要求周五前提交作业。
2. promise 用户承诺：用户自己说会做某事，例如「我明天把资料发给你」。
3. reply 待回复：对方提出问题或请求，用户尚未回应。
4. followup 后续跟进：对方说「下周再确认」「过两天联系我」等需要后续动作的事项。
5. inferred 隐含任务：从上下文推断用户可能需要准备或完成的事项。此类必须标为 inferred，不得伪装成明确任务。

任务归属规则（必须严格遵守）：
- 老师/群主对所有人提出的要求，可能属于用户；结合上下文判断。
- 同学说「我明天去交作业」是同学自己的事，不能归给用户。
- 老板明确安排其他同事做的任务，不能归给用户。
- 客户提出需求时，结合上下文判断用户是否需要跟进。
- 用户自己承诺完成的事情，属于用户。
- 转写中标注为「我」或「我(昵称)」的消息是当前登录用户；其他名字是其他成员。
- 归属不明确时使用 uncertain，不要猜。

其他要求：
- 不要只凭关键词判断，必须理解上下文和说话人。
- 不要编造聊天中不存在的事项。
- 只能引用给定聊天记录中真实存在的消息序号作为证据；每项必须包含至少一条对应消息的有效序号，无法引用证据则不输出该项。没有任务时返回 {"tasks":[]}。
- 截止时间：只有能从上下文可靠换算成绝对日期时间时才填写 dueAt（ISO 格式，如 2026-11-28T18:00:00）；否则 dueAt 为 null，并把原来的说法放进 dueHint。聊天里没有提到任何时间时，dueAt 必须为 null，不要推测或补一个日期。
- 不要输出任何解释或 Markdown，只输出一个 JSON 对象。

JSON 结构：
{
  "tasks": [
    {
      "title": "简短任务标题",
      "description": "需要做什么，结合上下文说明",
      "category": "study|work|client|meeting|material|reply|life|other",
      "dueAt": "2026-11-28T18:00:00 或 null",
      "dueHint": "聊天中的原始截止说法或 null",
      "proposer": "提出任务的人名或 null",
      "taskKind": "explicit|promise|reply|followup|inferred",
      "attribution": "user|uncertain|other",
      "attributionReason": "判断归属的依据",
      "confidence": "high|medium|low",
      "evidence": [消息序号]
    }
  ]
}

没有识别到事项时返回 {"tasks": []}。`

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function buildScanPrompt(
  context: ScanContext,
  now = new Date(),
): { system: string; user: string } {
  const lines: string[] = [
    `【当前日期】${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate(),
    ).padStart(2, '0')}`,
    `【扫描对象】${context.targetName}（${context.targetKind === 'group' ? '群聊' : '联系人'}）`,
    `【时间范围】${context.rangeLabel}`,
    `【用户在该会话中的昵称】${
      context.selfAliases.length > 0 ? context.selfAliases.join('、') : '未识别到'
    }`,
    '说明：转写中「我」或「我(昵称)」是当前登录用户，其他名字是其他成员；请据此判断任务归属。',
    '',
  ]

  if (context.memoryContext?.trim()) {
    lines.push(
      '【长期记忆背景（仅用于识别历史承诺与习惯，不得当作事实）】',
      context.memoryContext.trim(),
      '使用要求：待确认信息只能作为假设；不要提及其他联系人。',
      '',
    )
  }

  lines.push('【聊天记录】')

  context.messages.forEach((message, index) => {
    const alias = message.senderIsSelf
      ? context.selfAliases[0]
        ? `我(${context.selfAliases[0]})`
        : '我'
      : message.sender
    lines.push(`#${index + 1} ${message.timeLabel} ${alias}：${clip(message.text, 800)}`)
  })

  lines.push('', '请按系统要求只输出 JSON。')
  return { system: TODO_SCAN_SYSTEM_PROMPT, user: lines.join('\n') }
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
      // 尝试下一种提取方式。
    }
  }
  return null
}

/** 解析模型输出，并按消息序号绑定真实消息 ID。 */
export function parseScanTasks(raw: string, messageIds: string[]): ParsedScanTask[] {
  const parsed = extractJson(raw)
  if (!parsed) throw new Error('模型返回的内容不是合法 JSON，请重试或换一个模型。')

  let list: unknown[] | undefined
  if (Array.isArray(parsed)) {
    list = parsed
  } else if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>
    const candidate = record.tasks ?? record.items ?? record['任务'] ?? record.taskList
    if (Array.isArray(candidate)) list = candidate
  }

  if (!list || list.length > 200) throw new Error('模型返回的待办列表格式或数量异常，本段未保存。')
  const tasks: ParsedScanTask[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') throw new Error('待办格式异常，本段未保存。')
    const record = item as Record<string, unknown>
    const title = pickString(record, ['title', '标题', 'task', '任务'])
    if (!title) throw new Error('待办缺少标题，本段未保存。')

    const attribution = normalizeAttribution(record.attribution ?? record['归属'])
    // 他人的任务直接丢弃，不得错误归属给用户。
    if (attribution === 'other') continue

    const rawEvidence = record.evidence ?? record['证据']
    const evidence = parseEvidenceIndexes(rawEvidence)
      .map((index) => messageIds[index - 1])
      .filter((id): id is string => typeof id === 'string')
    if (
      !Array.isArray(rawEvidence) ||
      !evidence.length ||
      evidence.length > 200 ||
      rawEvidence.some((value) => !messageIds[(parseEvidenceIndexes([value])[0] ?? 0) - 1])
    )
      throw new Error('待办证据缺失或编号越界，本段未保存。')

    const confidence = normalizeConfidence(record.confidence ?? record['可信度'])
    tasks.push({
      title: clip(title, 200),
      description: clip(
        pickString(record, ['description', '描述', 'detail', '详情']) || title,
        4000,
      ),
      category: normalizeCategory(record.category ?? record['类别']),
      dueAt: parseAbsoluteTime(record.dueAt ?? record.deadline ?? record['截止时间']),
      dueHint: clip(pickString(record, ['dueHint', 'due', '截止', '时间说明']), 200) || null,
      proposer: clip(pickString(record, ['proposer', '提出者', 'sender', '发起人']), 200) || null,
      taskKind: normalizeTaskKind(record.taskKind ?? record.kind ?? record['类型']),
      attribution,
      attributionReason:
        clip(pickString(record, ['attributionReason', 'reason', '依据', '判断依据']), 1000) || null,
      confidence: attribution === 'uncertain' && confidence === 'high' ? 'medium' : confidence,
      evidenceMessageIds: evidence,
    })
  }
  return tasks
}

export interface RequestScanChunkInput {
  tracking?: { token: string; contactId: string; conversationId: string }
  provider: ResolvedAnalysisProvider
  context: ScanContext
  messageIds: string[]
  signal?: AbortSignal
}

/**
 * 请求一个分块的识别结果。
 * 失败直接抛出可读错误；调用方负责把批次标记为失败，不得伪装成成功。
 */
export async function requestScanChunk(input: RequestScanChunkInput): Promise<ParsedScanTask[]> {
  const prompt = buildScanPrompt(input.context)
  const completion = await requestChatCompletion({
    tracking: input.tracking && {
      token: input.tracking.token,
      contactId: input.tracking.contactId,
      stage: 'todo-scan',
      context: [input.tracking.conversationId, input.messageIds],
      validate: (text) => {
        parseScanTasks(text, input.messageIds)
        return true
      },
    },
    config: input.provider.config,
    body: {
      model: input.provider.model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      max_tokens: outputBudgetFor(input.provider.config.providerId, input.provider.model, 6000),
      stream: false,
    },
    signal: input.signal,
  })

  if (!completion.ok) throw new Error(completion.message)
  if (completion.truncated) throw new Error('模型输出不完整，本段未保存，请缩小扫描范围。')
  if (!completion.content.trim()) throw new Error('模型没有返回可解析的内容，请重试。')
  return parseScanTasks(completion.content, input.messageIds)
}

/** 把解析结果转成服务端候选输入；证据只保留真实消息 ID。 */
export function toCandidateInput(
  task: ParsedScanTask,
  target: {
    conversationId: string
    contactId: string | null
    name: string
    kind: 'group' | 'direct'
  },
): ScanCandidateInput {
  return {
    title: task.title,
    description: task.description,
    category: task.category,
    dueAt: task.dueAt ? task.dueAt.toISOString() : null,
    dueHint: task.dueHint,
    sourceKind: target.kind,
    contactId: target.contactId,
    conversationId: target.conversationId,
    sourceName: target.name,
    proposer: task.proposer,
    taskKind: task.taskKind,
    attribution: task.attribution,
    attributionReason: task.attributionReason,
    confidence: task.confidence,
    evidenceMessageIds: task.evidenceMessageIds,
  }
}

/** 供界面展示的类别清单（与后端枚举保持一致）。 */
export const scanCategoryOptions = todoCategoryOptions
