import { z } from 'zod'

/** 解密后的业务载荷 Schema：结构不符视为数据损坏，绝不写入半成品。 */
export const contactPayloadSchema = z.object({
  displayName: z.string().trim().min(1, '联系人名称不能为空').max(120, '联系人名称过长'),
  aliases: z.array(z.string().trim().max(120)).max(50).default([]),
  note: z.string().max(5000).default(''),
  relationshipLabel: z.string().max(200).default(''),
})

export type ContactPayload = z.infer<typeof contactPayloadSchema>

export const conversationPayloadSchema = z.object({
  title: z.string().trim().min(1).max(200).default('未命名会话'),
  participantDisplayNames: z.array(z.string().max(120)).max(500).default([]),
})

export type ConversationPayload = z.infer<typeof conversationPayloadSchema>

export const messagePayloadSchema = z.object({
  text: z.string().max(100_000).default(''),
  quote: z.string().max(20_000).optional(),
  raw: z.string().max(200_000).optional(),
  mediaLabel: z.string().max(500).optional(),
})

export type MessagePayload = z.infer<typeof messagePayloadSchema>

export const participantPayloadSchema = z.object({
  displayName: z.string().trim().min(1).max(120),
  aliases: z.array(z.string().trim().max(120)).max(50).default([]),
  note: z.string().max(5000).default(''),
})

export type ParticipantPayload = z.infer<typeof participantPayloadSchema>
