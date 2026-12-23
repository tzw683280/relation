import { z } from 'zod'

/** 统一消息类型：不区分来源（微信直连 / 文件导入），云端只存这一套结构。 */
export const messageKinds = [
  'text',
  'image',
  'voice',
  'video',
  'file',
  'sticker',
  'system',
  'app',
  'other',
] as const

export type MessageKind = (typeof messageKinds)[number]

export interface MessageQuote {
  senderName: string | null
  text: string
}

export interface NormalizedMessage {
  /** 来源侧的消息唯一 ID（微信 local_id / server_id），用于重复导入去重。 */
  externalId: string | null
  senderId: string | null
  senderName: string
  senderIsSelf: boolean
  kind: MessageKind
  /** 只有文本消息才有正文；非文本恒为空字符串。 */
  content: string
  /** Unix 毫秒时间戳。 */
  timestamp: number
  metadata: Record<string, unknown>
  quote?: MessageQuote | null
  forwardCount?: number | null
}

export const normalizedMessageSchema = z.object({
  externalId: z.string().nullable(),
  senderId: z.string().nullable(),
  senderName: z.string().min(1),
  senderIsSelf: z.boolean(),
  kind: z.enum(messageKinds),
  content: z.string(),
  timestamp: z.number().int().nonnegative(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  quote: z.object({ senderName: z.string().nullable(), text: z.string() }).nullish(),
  forwardCount: z.number().int().nonnegative().nullish(),
})

/** 微信 local_type 映射到统一类型；未知类型保留为 other，不伪造内容。 */
export function kindFromWechatType(type: number | null | undefined): MessageKind {
  switch (type) {
    case 1:
      return 'text'
    case 3:
      return 'image'
    case 34:
      return 'voice'
    case 62:
    case 43:
      return 'video'
    case 11000:
    case 47:
      return 'sticker'
    case 11002:
      return 'file'
    case 11001:
    case 49:
      return 'app'
    case 10000:
    case 10002:
      return 'system'
    default:
      return 'other'
  }
}
