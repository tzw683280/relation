/**
 * 本次重点分析：用户自由文本 + 预设方向。
 *
 * 提炼在本地完成，不额外调用模型：
 * - 不把整段需求无限叠加到原始 Prompt，而是压缩成核心问题、对象、时间范围与待验证证据；
 * - 保留用户原话作为唯一事实来源，压缩不改变用户表达的意思；
 * - 标注与默认分析框架重复的维度，提示模型只分析一次，避免重复章节与重复预算。
 */

export interface FocusPreset {
  key: string
  label: string
  /** 与默认分析框架重复的分区标题；用于提示只分析一次。 */
  sections: string[]
  /** 阅读阶段需要重点留意的证据类型。 */
  evidence: string
}

export const FOCUS_PRESETS: readonly FocusPreset[] = [
  {
    key: 'emotion_needs',
    label: '对方的情感态度与真实需求',
    sections: ['双方情绪表达特点', '双方可能存在的需求与期待'],
    evidence: '对方直接表达的情绪与需求、行为与表达是否一致',
  },
  {
    key: 'distance',
    label: '关系变化及疏远原因',
    sections: ['关系发展阶段', '重要关系转折点'],
    evidence: '联系频率与主动性的前后变化、转折点前后的原话',
  },
  {
    key: 'communication',
    label: '双方沟通问题',
    sections: ['双方沟通风格', '日常互动模式', '双方沟通中的优势和不足'],
    evidence: '一次完整对话的来回顺序、回避与追问的重复模式',
  },
  {
    key: 'conflicts',
    label: '矛盾与冲突',
    sections: ['矛盾、误解与潜在问题'],
    evidence: '冲突前后的原话、双方各自的说法与后续处理',
  },
  {
    key: 'trust',
    label: '信任与依赖程度',
    sections: ['双方对关系的投入程度及表现', '日常互动模式'],
    evidence: '主动投入、承诺与兑现、涉及第三方的互动',
  },
  {
    key: 'future',
    label: '关系未来发展',
    sections: ['关系发展阶段', '后续相处与沟通建议'],
    evidence: '双方对未来的表述、近期行为趋势与反向证据',
  },
]

export interface AnalysisFocusInput {
  /** 用户自由文本；核心输入。 */
  text: string
  /** 勾选的预设方向 key。 */
  presets: string[]
}

export interface AnalysisFocusBrief {
  /** 用户原话（截断保留），后续压缩不得改变其含义。 */
  raw: string
  questions: string[]
  targets: string[]
  timeRange: string | null
  evidenceNeeded: string[]
  overlaps: string[]
}

/** 用户输入上限：超出部分截断，避免无限占用上下文。 */
export const FOCUS_MAX_CHARS = 1200
const QUESTION_MAX = 5
const QUESTION_CHARS = 120

const TIME_PATTERNS: readonly RegExp[] = [
  /(?:最近|近|过去)\s?[0-9一二三四五六七八九十两]+\s?(?:天|周|个月|月|年)/,
  /(?:最近|近|过去)\s?(?:几个|数个|这)?\s?(?:天|周|个月|月|年)/,
  /上个?月|这个?月|今年|去年|前年/,
  /\d{4}\s?年(?:\s?\d{1,2}\s?月)?/,
  /\d{1,2}\s?月\s?\d{1,2}\s?[日号]/,
]

const TARGET_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /对方|他|她|TA|ta/, label: '对方' },
  { pattern: /我(?!们?家)/, label: '我方' },
  { pattern: /群|大家|其他人/, label: '群内其他成员' },
]

const SECTION_KEYWORDS: ReadonlyArray<{ pattern: RegExp; section: string }> = [
  { pattern: /喜欢|爱|感情|态度|心意|需求|想要/, section: '双方情绪表达特点' },
  { pattern: /冷淡|疏远|不理|变淡|距离|降温/, section: '关系发展阶段' },
  { pattern: /沟通|回复|说话|聊天方式|冷战|回避/, section: '双方沟通风格' },
  { pattern: /吵架|矛盾|冲突|误会|争执/, section: '矛盾、误解与潜在问题' },
  { pattern: /信任|依赖|投入|付出|忠诚/, section: '双方对关系的投入程度及表现' },
  { pattern: /未来|以后|复合|结婚|在一起|结局/, section: '后续相处与沟通建议' },
]

function uniq(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))]
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

export function normalizeFocusInput(input: AnalysisFocusInput): AnalysisFocusInput {
  const known = new Set(FOCUS_PRESETS.map((preset) => preset.key))
  return {
    text: input.text.trim().slice(0, FOCUS_MAX_CHARS),
    presets: uniq(input.presets).filter((key) => known.has(key)),
  }
}

export function isFocusEmpty(input: AnalysisFocusInput): boolean {
  const normalized = normalizeFocusInput(input)
  return normalized.text.length === 0 && normalized.presets.length === 0
}

/** 本地提炼：把用户输入压缩成可注入 Prompt 的结构，不改变用户原意。 */
export function distillFocus(input: AnalysisFocusInput): AnalysisFocusBrief | null {
  const normalized = normalizeFocusInput(input)
  if (isFocusEmpty(normalized)) return null

  const presets = FOCUS_PRESETS.filter((preset) => normalized.presets.includes(preset.key))
  const questions = normalized.text
    .split(/[\n；;。！？!?]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .slice(0, QUESTION_MAX)
    .map((part) => clip(part, QUESTION_CHARS))

  const targets = TARGET_PATTERNS.filter((item) => item.pattern.test(normalized.text)).map(
    (item) => item.label,
  )
  const timeRange = TIME_PATTERNS.map((pattern) => pattern.exec(normalized.text)?.[0]).find(
    (match): match is string => Boolean(match),
  )
  const evidenceNeeded = uniq([
    ...presets.map((preset) => preset.evidence),
    ...SECTION_KEYWORDS.filter((item) => item.pattern.test(normalized.text)).map(
      (item) => `${item.section}相关的原话与时间顺序`,
    ),
  ]).slice(0, 4)
  const overlaps = uniq([
    ...presets.flatMap((preset) => preset.sections),
    ...SECTION_KEYWORDS.filter((item) => item.pattern.test(normalized.text)).map(
      (item) => item.section,
    ),
  ])

  return {
    raw: normalized.text,
    questions,
    targets: targets.length > 0 ? targets : ['对方'],
    timeRange: timeRange ?? null,
    evidenceNeeded,
    overlaps,
  }
}

/** 阅读阶段的短提示：只提醒记录相关证据，不提前下结论，控制在安全余量内。 */
export function focusReadingNote(brief: AnalysisFocusBrief | null): string[] {
  if (!brief) return []
  const questions = brief.questions.length > 0 ? brief.questions : [brief.raw]
  return [
    '本次分析重点（阅读时优先记录相关证据与反例，不要提前下结论）：',
    ...questions.slice(0, 3).map((question) => `- ${clip(question, 80)}`),
  ]
}

/** 注入报告阶段系统提示的重点块。 */
export function focusPromptBlock(brief: AnalysisFocusBrief): string {
  const lines = ['用户本次重点分析（第一优先级）：']
  if (brief.raw) lines.push(`- 用户原话：${brief.raw}`)
  if (brief.questions.length > 0) {
    lines.push(
      `- 核心问题：${brief.questions.map((item, index) => `${index + 1}. ${item}`).join('；')}`,
    )
  }
  lines.push(`- 重点分析对象：${brief.targets.join('、')}`)
  if (brief.timeRange) lines.push(`- 关注时间范围：${brief.timeRange}`)
  if (brief.evidenceNeeded.length > 0) {
    lines.push(`- 需要验证的证据：${brief.evidenceNeeded.join('；')}`)
  }
  if (brief.overlaps.length > 0) {
    lines.push(`- 与默认框架重复的维度（只分析一次，不要重复章节）：${brief.overlaps.join('、')}`)
  }
  return lines.join('\n')
}

const FOCUS_STORAGE_KEY = 'relation.analysis.focus'

/** 本机保留一份重点草稿，刷新页面不丢失；真正生效的内容随分析任务保存在服务端。 */
export function loadFocusDraft(): AnalysisFocusInput {
  if (typeof window === 'undefined') return { text: '', presets: [] }
  try {
    const raw = window.localStorage.getItem(FOCUS_STORAGE_KEY)
    if (!raw) return { text: '', presets: [] }
    const parsed = JSON.parse(raw) as Partial<AnalysisFocusInput> | null
    return normalizeFocusInput({
      text: typeof parsed?.text === 'string' ? parsed.text : '',
      presets: Array.isArray(parsed?.presets) ? parsed.presets : [],
    })
  } catch {
    return { text: '', presets: [] }
  }
}

export function saveFocusDraft(value: AnalysisFocusInput): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(FOCUS_STORAGE_KEY, JSON.stringify(normalizeFocusInput(value)))
  } catch {
    // 本机存储不可用时忽略：重点仍会在创建任务时随会话保存。
  }
}

/** 重点指纹：用于区分不同重点的分析任务；修改重点只影响新的任务。 */
export function focusKeyOf(input: AnalysisFocusInput): string {
  const normalized = normalizeFocusInput(input)
  if (isFocusEmpty(normalized)) return ''
  const source = `${normalized.text}|${[...normalized.presets].sort().join(',')}`
  let hash = 5381
  for (let index = 0; index < source.length; index += 1) {
    hash = (hash * 33 + source.charCodeAt(index)) >>> 0
  }
  return `f${hash.toString(36)}`
}
