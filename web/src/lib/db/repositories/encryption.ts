import type { z } from 'zod'

import { AppError, errorCodes } from '@/lib/errors'
import {
  ENVELOPE_VERSION,
  decryptJson,
  encryptJson,
  recordAad,
  type CipherRecord,
} from '@/lib/vault/crypto'

/**
 * 仓储层 AAD 生成器。
 * tenant 固定为 contactId，确保密文无法在联系人之间搬移，也无法粘贴到另一个主键下。
 */

export function contactAad(contactId: string, kv: number): Uint8Array<ArrayBuffer> {
  return recordAad('contacts', contactId, contactId, ENVELOPE_VERSION, kv)
}

export function conversationAad(
  contactId: string,
  conversationId: string,
  kv: number,
): Uint8Array<ArrayBuffer> {
  return recordAad('conversations', conversationId, contactId, ENVELOPE_VERSION, kv)
}

export function participantAad(
  contactId: string,
  participantId: string,
  kv: number,
): Uint8Array<ArrayBuffer> {
  return recordAad('participants', participantId, contactId, ENVELOPE_VERSION, kv)
}

export function messageAad(
  contactId: string,
  messageId: string,
  kv: number,
): Uint8Array<ArrayBuffer> {
  return recordAad('messages', messageId, contactId, ENVELOPE_VERSION, kv)
}

export async function encryptPayload(
  key: CryptoKey,
  value: unknown,
  aad: Uint8Array<ArrayBuffer>,
  kv: number,
): Promise<CipherRecord> {
  return encryptJson(key, value, aad, kv)
}

export async function decryptWithSchema<T>(
  schema: z.ZodType<T>,
  key: CryptoKey,
  enc: CipherRecord,
  aad: Uint8Array<ArrayBuffer>,
): Promise<T> {
  const raw = await decryptJson<unknown>(key, enc, aad)
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError({
      code: errorCodes.cryptoFailed,
      message: '解密后的数据结构不符合预期',
    })
  }
  return parsed.data
}
