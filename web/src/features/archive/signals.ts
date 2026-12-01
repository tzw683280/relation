import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'

/**
 * 关系档案的结构化信号词表。
 * 这些规则只用于统计「聊天中出现了什么」，不做情绪诊断，也不判断关系好坏。
 */

export const emotionPattern =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]|哈哈|嘿嘿|嘻嘻|呜呜|啊啊|天啊|太好|开心|高兴|难过|伤心|生气|烦|好累|焦虑|委屈|害怕|喜欢|想你|爱你|感动|惊喜|失望|无语|救命|笑死|想哭|哭了/u

export const conflictPattern =
  /吵架|争吵|争执|生气|不满|抱怨|误会|误解|冲突|冷战|不理我|别理我|随便你|算了|烦死|你怎么|为什么你|凭什么|不客气|无语/

export const repairPattern =
  /对不起|抱歉|我错了|误会了|理解你|原谅|和好|下次我|别生气|哄你|没事的|不怪你|辛苦了/

export const needPattern =
  /想你|陪我|陪你|陪伴|关心我|在乎我|理解我|支持我|帮我|需要你|等你|有空吗|在吗|想见|见面|抱抱|安慰|听我说|想聊|别离开|想你陪/

/** 主动关心他人的语言行为（询问、提醒、支持、安慰），只统计说出口的表达。 */
export const careStylePattern =
  /关心|担心|注意身体|照顾|早点休息|早睡|别熬夜|多喝|多穿|别太累|辛苦|加油|还好吗|怎么了|没事吧|吃了吗|吃饭了吗|想你|抱抱|安慰|陪着你|支持你|需要我|别难过|慢慢来/

export const questionPattern = /[?？]|吗|呢|什么|怎么|为什么|哪儿|哪儿|几点|要不要/

export const hedgePattern = /可能|也许|大概|应该|要不|好像|再说吧|看情况|随便|都行|不确定/

export const lifeTopicPattern =
  /今天|昨天|明天|上班|下班|工作|公司|学习|考试|吃饭|好吃|电影|音乐|旅行|照片|自拍|家里|妈妈|爸爸|朋友|周末|睡|起床|天气|剧|游戏/

export const exclamationPattern = /[!！]/
export const ellipsisPattern = /(?:\.{2,}|。{2,}|…)/

export interface SignalEvidence {
  messageId: string
  timestamp: number | null
  timeLabel: string
  sender: string
  text: string
}

export const DAY_MS = 86_400_000
export const WEEK_MS = 7 * DAY_MS

export function isTextMessage(message: AnalysisSourceMessage): boolean {
  return message.text.trim().length > 0
}

export function toSignalEvidence(message: AnalysisSourceMessage): SignalEvidence {
  return {
    messageId: message.id,
    timestamp: message.timestamp,
    timeLabel: message.timeLabel,
    sender: message.sender,
    text: message.text,
  }
}

export function timestamped(messages: AnalysisSourceMessage[]): AnalysisSourceMessage[] {
  return messages
    .filter((message) => typeof message.timestamp === 'number')
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
}

export function dayKey(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 消息所属的连续周序号；以首条消息所在周为 0。 */
export function weekIndexOf(timestamp: number, first: number): number {
  return Math.floor((timestamp - first) / WEEK_MS)
}

export function share(part: number, total: number): number | null {
  if (total <= 0) return null
  return Math.round((part / total) * 100)
}

/** 保守的文本片段清洗：去掉表情、标点与数字，避免把符号当成口头禅。 */
export function cleanFragment(text: string): string {
  return text
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[^\u3400-\u9fffA-Za-z]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
