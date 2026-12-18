import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import {
  cleanFragment,
  DAY_MS,
  emotionPattern,
  exclamationPattern,
  hedgePattern,
  isTextMessage,
  questionPattern,
  timestamped,
  toSignalEvidence,
  type SignalEvidence,
} from '@/features/archive/signals'

/**
 * 人物表达风格的可视化指标。
 * 只统计联系人本人发出的文本消息，全部由真实聊天记录计算，不额外调用模型。
 */

export interface StyleMetric {
  key: string
  label: string
  value: number
  unit: '字' | '%' | '次/100条'
  max: number
  sample: number
  explanation: string
}

export interface StyleSceneRow {
  scene: string
  sample: number
  avgLength: number | null
  emotionRate: number | null
  questionRate: number | null
}

export interface StylePhrase {
  text: string
  count: number
}

export interface StyleMetrics {
  sample: { messages: number; days: number; firstAt: number | null; lastAt: number | null }
  metrics: StyleMetric[]
  scenes: StyleSceneRow[]
  phrases: StylePhrase[]
  examples: SignalEvidence[]
  note: string
}

const STOP_PHRASES = new Set([
  '我们',
  '你们',
  '他们',
  '这个',
  '那个',
  '什么',
  '就是',
  '不是',
  '可以',
  '觉得',
  '时候',
  '今天',
  '现在',
  '真的',
  '还是',
  '因为',
  '所以',
  '但是',
  '然后',
  '一个',
  '没有',
  '知道',
  '自己',
  '这样',
  '一下',
  '有点',
  '是不是',
  '有没有',
])

function rate(part: number, total: number): number | null {
  if (total <= 0) return null
  return Math.round((part / total) * 100)
}

function averageLength(messages: AnalysisSourceMessage[]): number | null {
  if (messages.length === 0) return null
  const sum = messages.reduce((total, message) => total + message.text.trim().length, 0)
  return Math.round(sum / messages.length)
}

function isLateNight(timestamp: number | null): boolean {
  if (timestamp === null) return false
  const hour = new Date(timestamp).getHours()
  return hour >= 22 || hour < 6
}

function isWeekend(timestamp: number | null): boolean {
  if (timestamp === null) return false
  const day = new Date(timestamp).getDay()
  return day === 0 || day === 6
}

function sceneRow(scene: string, messages: AnalysisSourceMessage[]): StyleSceneRow {
  return {
    scene,
    sample: messages.length,
    avgLength: averageLength(messages),
    emotionRate: rate(
      messages.filter((message) => emotionPattern.test(message.text)).length,
      messages.length,
    ),
    questionRate: rate(
      messages.filter((message) => questionPattern.test(message.text)).length,
      messages.length,
    ),
  }
}

function extractPhrases(messages: AnalysisSourceMessage[]): StylePhrase[] {
  const counts = new Map<string, number>()
  for (const message of messages) {
    const cleaned = cleanFragment(message.text)
    if (cleaned.length === 0) continue
    for (const segment of cleaned.split(' ')) {
      if (segment.length < 2) continue
      for (let size = 2; size <= 4; size += 1) {
        for (let start = 0; start + size <= segment.length; start += 1) {
          const fragment = segment.slice(start, start + size)
          if (STOP_PHRASES.has(fragment)) continue
          counts.set(fragment, (counts.get(fragment) ?? 0) + 1)
        }
      }
    }
  }
  const candidates = [...counts.entries()]
    .filter(([text, count]) => count >= 3 && text.length >= 2)
    .sort((a, b) => b[0].length - a[0].length || b[1] - a[1])

  // 去掉被更长片段覆盖的子串，避免「谭志 / 谭志文 / 志文」同时出现。
  const kept: Array<[string, number]> = []
  for (const [text, count] of candidates) {
    const coveredByLonger = kept.some(
      ([longer, longerCount]) =>
        longer.length > text.length && longer.includes(text) && longerCount >= count * 0.8,
    )
    if (!coveredByLonger) kept.push([text, count])
    if (kept.length >= 6) break
  }
  return kept.sort((a, b) => b[1] - a[1]).map(([text, count]) => ({ text, count }))
}

function pickExamples(messages: AnalysisSourceMessage[]): SignalEvidence[] {
  const chosen: AnalysisSourceMessage[] = []
  const seen = new Set<string>()
  const add = (message: AnalysisSourceMessage) => {
    if (seen.has(message.id) || chosen.length >= 3) return
    seen.add(message.id)
    chosen.push(message)
  }
  for (const message of [...messages].reverse()) {
    if (emotionPattern.test(message.text) && message.text.trim().length <= 120) add(message)
    if (chosen.length >= 2) break
  }
  for (const message of [...messages].reverse()) {
    if (message.text.trim().length >= 8 && message.text.trim().length <= 120) add(message)
    if (chosen.length >= 3) break
  }
  return chosen.map(toSignalEvidence)
}

export function computeStyleMetrics(messages: AnalysisSourceMessage[]): StyleMetrics {
  const own = messages.filter((message) => !message.senderIsSelf && isTextMessage(message))
  const timed = timestamped(own)
  const timestamps = timed
    .map((message) => message.timestamp)
    .filter((value): value is number => typeof value === 'number')
  const firstAt = timestamps.length > 0 ? Math.min(...timestamps) : null
  const lastAt = timestamps.length > 0 ? Math.max(...timestamps) : null
  const days =
    firstAt !== null && lastAt !== null
      ? Math.max(1, Math.floor((lastAt - firstAt) / DAY_MS) + 1)
      : 0

  const emotionCount = own.filter((message) => emotionPattern.test(message.text)).length
  const questionCount = own.filter((message) => questionPattern.test(message.text)).length
  const hedgeCount = own.filter((message) => hedgePattern.test(message.text)).length
  const exclamationCount = own.filter((message) => exclamationPattern.test(message.text)).length
  const emojiCount = own.filter((message) =>
    /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(message.text),
  ).length
  const lateNightCount = own.filter((message) => isLateNight(message.timestamp)).length

  // 主动开启：静默 6 小时视为新对话，统计对方发起的比例（使用双方消息判断对话边界）。
  const allTimed = timestamped(messages.filter(isTextMessage))
  const episodes: AnalysisSourceMessage[] = []
  let lastAtTime = 0
  for (const message of allTimed) {
    const timestamp = message.timestamp ?? 0
    if (episodes.length === 0 || timestamp - lastAtTime >= 6 * 3_600_000) {
      episodes.push(message)
    }
    lastAtTime = timestamp
  }
  const otherEpisodes = episodes.filter((message) => !message.senderIsSelf)
  const initiativeRate = episodes.length > 0 ? rate(otherEpisodes.length, episodes.length) : null

  // 回应率：相邻消息发生双方切换时，对方在 24 小时内接续的比例。
  let opportunities = 0
  let replied = 0
  for (let index = 1; index < allTimed.length; index += 1) {
    const previous = allTimed[index - 1]
    const current = allTimed[index]
    if (!previous || !current) continue
    if (previous.senderIsSelf === current.senderIsSelf) continue
    opportunities += 1
    if (
      current.senderIsSelf === false &&
      typeof current.timestamp === 'number' &&
      typeof previous.timestamp === 'number' &&
      current.timestamp - previous.timestamp <= DAY_MS
    ) {
      replied += 1
    }
  }

  const note =
    own.length === 0
      ? '还没有对方发送的文本消息，暂时无法生成表达风格指标。'
      : own.length < 10
        ? `当前只统计到 ${own.length} 条对方文本消息，样本不足，暂不生成量化指标。`
        : own.length < 20
          ? `当前只统计到 ${own.length} 条对方文本消息，指标只作参考，建议继续积累样本。`
          : `基于 ${own.length} 条对方文本消息，覆盖 ${days} 天。媒体、语音与系统消息不计入句长。`

  const metrics: StyleMetric[] = [
    {
      key: 'length',
      label: '平均句长',
      value: averageLength(own) ?? 0,
      unit: '字',
      max: 60,
      sample: own.length,
      explanation: '每条文本消息的平均字符数。',
    },
    {
      key: 'initiative',
      label: '主动开启对话',
      value: initiativeRate ?? 0,
      unit: '%',
      max: 100,
      sample: episodes.length,
      explanation: '静默超过 6 小时后由对方先开口的对话占比。',
    },
    {
      key: 'reply',
      label: '24 小时内回应',
      value: opportunities > 0 ? (rate(replied, opportunities) ?? 0) : 0,
      unit: '%',
      max: 100,
      sample: opportunities,
      explanation: '收到消息后 24 小时内接续回应的比例。',
    },
    {
      key: 'emotion',
      label: '情绪表达',
      value: rate(emotionCount, own.length) ?? 0,
      unit: '%',
      max: 100,
      sample: own.length,
      explanation: '含情绪词、语气词或表情的消息占比。',
    },
    {
      key: 'question',
      label: '提问',
      value: rate(questionCount, own.length) ?? 0,
      unit: '%',
      max: 100,
      sample: own.length,
      explanation: '带问号或疑问词的消息占比。',
    },
    {
      key: 'direct',
      label: '直接表达',
      value: own.length > 0 ? Math.round(((own.length - hedgeCount) / own.length) * 100) : 0,
      unit: '%',
      max: 100,
      sample: own.length,
      explanation: '不含「可能 / 看情况 / 随便」等模糊词的消息占比。',
    },
    {
      key: 'punctuation',
      label: '感叹与表情',
      value: own.length > 0 ? Math.round(((exclamationCount + emojiCount) / own.length) * 100) : 0,
      unit: '%',
      max: 100,
      sample: own.length,
      explanation: '含感叹号或表情符号的消息占比。',
    },
    {
      key: 'lateNight',
      label: '深夜消息',
      value: rate(lateNightCount, own.length) ?? 0,
      unit: '%',
      max: 100,
      sample: own.length,
      explanation: '22:00 至次日 06:00 之间发送的消息占比。',
    },
  ]

  const weekday = own.filter((message) => !isWeekend(message.timestamp))
  const weekend = own.filter((message) => isWeekend(message.timestamp))
  const dayTime = own.filter((message) => !isLateNight(message.timestamp))
  const lateNight = own.filter((message) => isLateNight(message.timestamp))
  const scenes = [
    sceneRow('工作日', weekday),
    sceneRow('周末', weekend),
    sceneRow('白天 06:00–22:00', dayTime),
    sceneRow('深夜 22:00–06:00', lateNight),
  ].filter((row) => row.sample >= 5)

  // 避免未使用变量告警：主动开启的对话段同时用于示例筛选。
  const initiativeExamples = episodes.filter((message) => !message.senderIsSelf).slice(-2)

  return {
    sample: { messages: own.length, days, firstAt, lastAt },
    metrics: own.length >= 10 ? metrics : [],
    scenes,
    phrases: extractPhrases(own),
    examples: pickExamples([...initiativeExamples, ...own]),
    note,
  }
}
