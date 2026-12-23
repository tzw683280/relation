import { platformKind } from '../conversations/identity.js'
import { qqCoverage } from './coverage.js'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { Hono } from 'hono'
import { z } from 'zod'

import { config } from '../../config.js'
import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { recordAudit, requestIp } from '../../lib/audit.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { encryptText } from '../../lib/data-crypto.js'
import { signQqAvatar, verifyQqAvatar } from '../../lib/asset-token.js'
import { createAvatarResolver,sameQqAvatar } from '../contacts/avatars.js'

/**
 * QQ 本机读取 → Relation 入库。
 *
 * 数据由本机 Bridge 的 qq_reader.py 读取，前端只在用户点击后上传；
 * API 不接触 QQ 数据库、密钥或聊天原始密文。
 * 外部键统一为 qq:<uin>:<private|group>:<id>，按账号与会话隔离并幂等去重。
 */

const accountUinSchema = z.string().regex(/^[1-9]\d{4,19}$/)
const externalIdSchema = z.string().min(1).max(220)
const metadataSchema = z.record(z.string(), z.unknown()).optional()

const contactSchema = z.object({
  externalId: externalIdSchema,
  displayName: z.string().trim().min(1).max(200),
  kind: z.enum(['private', 'group']).optional(),
  remark: z.string().max(200).nullish(),
  avatarUrl: z.string().max(2000).nullish(),
  metadata: metadataSchema,
})

const conversationSchema = z.object({
  externalId: externalIdSchema,
  contactExternalId: externalIdSchema,
  title: z.string().trim().min(1).max(200),
  kind: z.enum(['direct', 'group']),
  metadata: metadataSchema,
})

const messageSchema = z.object({
  externalId: externalIdSchema,
  conversationExternalId: externalIdSchema,
  senderId: z.string().max(80).optional().default(''),
  senderName: z.string().max(200).optional().default(''),
  senderIsSelf: z.boolean().optional().default(false),
  kind: z.string().max(40).optional().default('text'),
  content: z.string().max(100_000).optional().default(''),
  sentAt: z.coerce.date(),
  seq: z.union([z.string().regex(/^\d+$/), z.number().int()]).nullish(),
  metadata: metadataSchema,
})

const importBodySchema = z.object({
  accountUin: accountUinSchema,
  contacts: z.array(contactSchema).max(5000),
  conversations: z.array(conversationSchema).max(5000),
  messages: z.array(messageSchema).max(20000),
})

/** 响应与审计日志中的账号脱敏：不记录完整 QQ 号。 */
function maskUin(uin: string): string {
  if (uin.length <= 6) return '***'
  return `${uin.slice(0, 3)}****${uin.slice(-3)}`
}

function assertScoped(value: string, prefix: string, label: string): void {
  if (!value.startsWith(prefix)) {
    throw new AppError(errorCodes.validation, `${label} 不属于当前 QQ 账号`, 400)
  }
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const value = key(item)
    if (seen.has(value)) return false
    seen.add(value)
    return true
  })
}

export const qqRoutes = new Hono<AppEnv>()

qqRoutes.use('*', requireAuth)

qqRoutes.post('/coverage', async (c) => {
  const { accountUin, sessions } = z.object({
    accountUin: accountUinSchema,
    sessions: z.array(z.string().regex(/^qq:[1-9]\d{4,19}:(private|group):[\w-]{1,80}$/)).min(1).max(200),
  }).parse(await c.req.json())
  for (const id of sessions) assertScoped(id, `qq:${accountUin}:`, '会话')
  return c.json(ok({ items: await qqCoverage(userIdOf(c), sessions) }))
})

qqRoutes.post('/import', async (c) => {
  const userId = userIdOf(c)
  const body = importBodySchema.parse(await c.req.json())
  const prefix = `qq:${body.accountUin}:`

  for (const item of body.contacts) assertScoped(item.externalId, prefix, '联系人')
  for (const item of body.conversations) {
    assertScoped(item.externalId, prefix, '会话')
    assertScoped(item.contactExternalId, prefix, '会话联系人')
    if (item.contactExternalId !== item.externalId || platformKind('qq', item.externalId) !== item.kind)
      throw new AppError(errorCodes.validation, 'QQ 会话与联系人或私聊、群聊类型不匹配。')
  }
  for (const item of body.messages) {
    assertScoped(item.externalId, prefix, '消息')
    assertScoped(item.conversationExternalId, prefix, '消息会话')
    const [, , kind, chat] = item.conversationExternalId.split(':')
    if (!platformKind('qq', item.conversationExternalId) || !item.externalId.startsWith(prefix + kind + ':') ||
        (item.metadata?.chatId != null && String(item.metadata.chatId) !== chat) ||
        (item.metadata?.accountUin != null && String(item.metadata.accountUin) !== body.accountUin))
      throw new AppError(errorCodes.validation, 'QQ 消息与目标会话不一致。')
  }

  const contacts = uniqueBy(body.contacts, (item) => item.externalId)
  const conversations = uniqueBy(body.conversations, (item) => item.externalId)
  const messages = uniqueBy(body.messages, (item) => JSON.stringify([item.conversationExternalId, item.externalId]))

  const client = await pool.connect()
  let contactImported = 0
  let contactExisting = 0
  let conversationImported = 0
  let conversationExisting = 0
  let messageImported = 0
  let messageDuplicates = 0
  let messageFailed = 0
  const importedConversations: Array<{ id: string; contactId: string }> = []

  try {
    await client.query('BEGIN')
    const contactIds = new Map<string, string>()
    const avatarResolver = createAvatarResolver()

    const savedProfiles=await client.query<{external_id:string;avatar_url:string|null}>(
      "SELECT external_id,avatar_url FROM contacts WHERE user_id=$1 AND source='qq' AND external_id=ANY($2::text[])",
      [userId,contacts.map(c=>c.externalId)])
    const previous=new Map(savedProfiles.rows.map(c=>[c.external_id,c.avatar_url]))
    for (const item of contacts) {
      const metadata = { ...(item.metadata ?? {}), source: 'qq', accountUin: body.accountUin, ...(item.remark ? {sourceRemark:item.remark} : item.metadata?.remarkCleared===true?{sourceRemark:null}:{}) }
      // 与手动导入、联系人补全共用同一套头像解析：优先真实缓存文件，缺失时保留中性占位。
      const avatarUrl = await avatarResolver.resolve({
        source: 'qq',
        externalId: item.externalId,
        displayName: item.displayName,
        metadata,
        avatarUrl: item.avatarUrl ?? null,
      })
      const result = await client.query<{ id: string; inserted: boolean }>(
        `INSERT INTO contacts (user_id, external_id, display_name, remark, avatar_url, source, metadata)
         VALUES ($1, $2, $3, $4, $5, 'qq', $6)
         ON CONFLICT (user_id, external_id, source) DO UPDATE SET
           display_name = CASE WHEN contacts.metadata->>'manualName'='true'
             OR EXCLUDED.display_name IN (split_part(EXCLUDED.external_id,':',4), 'QQ群 '||split_part(EXCLUDED.external_id,':',4),EXCLUDED.metadata->>'uid')
             THEN contacts.display_name ELSE EXCLUDED.display_name END,
           remark = CASE WHEN contacts.metadata->>'manualRemark'='true' OR (contacts.remark IS NOT NULL AND contacts.metadata->>'sourceRemark' IS DISTINCT FROM contacts.remark)
             THEN contacts.remark WHEN EXCLUDED.metadata->'sourceRemark'='null'::jsonb THEN NULL
             ELSE COALESCE(NULLIF(EXCLUDED.remark,''), contacts.remark) END,
           avatar_url = CASE WHEN contacts.metadata->>'manualAvatar'='true' THEN contacts.avatar_url ELSE COALESCE(EXCLUDED.avatar_url, contacts.avatar_url) END,
           metadata = contacts.metadata || EXCLUDED.metadata,
           updated_at = now()
         RETURNING id, (xmax = 0) AS inserted`,
        [
          userId,
          item.externalId,
          item.displayName,
          item.remark ?? null,
          sameQqAvatar(previous.get(item.externalId),avatarUrl)?previous.get(item.externalId):avatarUrl,
          JSON.stringify(metadata),
        ],
      )
      const row = result.rows[0]
      if (!row) continue
      contactIds.set(item.externalId, row.id)
      if (row.inserted) contactImported += 1
      else contactExisting += 1
    }

    const conversationIds = new Map<string, string>()

    for (const item of conversations) {
      let contactId = contactIds.get(item.contactExternalId)
      if (!contactId) {
        // 会话缺少独立联系人条目时补建联系人，同样走统一头像解析。
        const metadata = { ...(item.metadata ?? {}), source: 'qq', accountUin: body.accountUin }
        const avatarUrl = await avatarResolver.resolve({
          source: 'qq',
          externalId: item.contactExternalId,
          displayName: item.title,
          metadata,
          avatarUrl: null,
        })
        const placeholder = await client.query<{ id: string }>(
          `INSERT INTO contacts (user_id, external_id, display_name, remark, avatar_url, source, metadata)
           VALUES ($1, $2, $3, NULL, $4, 'qq', $5)
           ON CONFLICT (user_id, external_id, source) DO UPDATE SET
             display_name = CASE WHEN contacts.metadata->>'manualName'='true'
             OR EXCLUDED.display_name IN (split_part(EXCLUDED.external_id,':',4), 'QQ群 '||split_part(EXCLUDED.external_id,':',4),EXCLUDED.metadata->>'uid')
             THEN contacts.display_name ELSE EXCLUDED.display_name END,
             avatar_url = CASE WHEN contacts.metadata->>'manualAvatar'='true' THEN contacts.avatar_url ELSE COALESCE(EXCLUDED.avatar_url, contacts.avatar_url) END,
             metadata = contacts.metadata || EXCLUDED.metadata,
             updated_at = now()
           RETURNING id`,
          [userId, item.contactExternalId, item.title, avatarUrl, JSON.stringify(metadata)],
        )
        contactId = placeholder.rows[0]?.id
        if (contactId) contactIds.set(item.contactExternalId, contactId)
      }
      if (!contactId) continue

      const result = await client.query<{ id: string; inserted: boolean }>(
        `INSERT INTO conversations (user_id, contact_id, external_id, title, kind, metadata)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
           contact_id = COALESCE(EXCLUDED.contact_id, conversations.contact_id),
           title = EXCLUDED.title,
           kind = EXCLUDED.kind,
           metadata = conversations.metadata || EXCLUDED.metadata,
           updated_at = now()
         WHERE conversations.contact_id=EXCLUDED.contact_id AND conversations.kind=EXCLUDED.kind
         RETURNING id, (xmax = 0) AS inserted`,
        [
          userId,
          contactId,
          item.externalId,
          item.title,
          item.kind,
          JSON.stringify({ ...(item.metadata ?? {}), source: 'qq', accountUin: body.accountUin }),
        ],
      )
      const row = result.rows[0]
      if (!row) throw new AppError(errorCodes.conflict, 'QQ 会话归属冲突，已取消本批导入。', 409)
      conversationIds.set(item.externalId, row.id)
      if (contactId) importedConversations.push({ id: row.id, contactId })
      if (row.inserted) conversationImported += 1
      else conversationExisting += 1
    }

    for (const item of messages) {
      const conversationId = conversationIds.get(item.conversationExternalId)
      if (!conversationId || Number.isNaN(item.sentAt.getTime())) {
        messageFailed += 1
        continue
      }
      const result = await client.query(
        `INSERT INTO messages
           (user_id, conversation_id, external_id, sender_id, sender_name, sender_is_self,
            kind, content, sent_at, seq, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (user_id, conversation_id, external_id)
           WHERE external_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          userId,
          conversationId,
          item.externalId,
          item.senderId || null,
          item.senderName || null,
          item.senderIsSelf,
          item.kind,
          encryptText(item.content),
          item.sentAt,
          item.seq === null || item.seq === undefined ? null : String(item.seq),
          JSON.stringify({ ...(item.metadata ?? {}), source: 'qq', accountUin: body.accountUin }),
        ],
      )
      if (result.rows.length > 0) messageImported += 1
      else messageDuplicates += 1
    }

    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  const result = {
    accountUin: maskUin(body.accountUin),
    contacts: {
      received: body.contacts.length,
      imported: contactImported,
      existing: contactExisting,
    },
    conversations: {
      received: body.conversations.length,
      imported: conversationImported,
      existing: conversationExisting,
      items: importedConversations,
    },
    messages: {
      received: body.messages.length,
      imported: messageImported,
      duplicates: messageDuplicates,
      failed: messageFailed,
    },
  }

  await recordAudit({
    userId,
    action: 'qq.import',
    entity: 'messages',
    metadata: result,
    ip: requestIp(c),
  })

  return c.json(ok(result))
})

/**
 * QQ 头像资源（能力令牌）。
 *
 * 头像通过 <img> 加载，无法附带 Authorization 头，因此用加密令牌作为访问凭证：
 * URL 中不出现完整 QQ 号，令牌被篡改或过期参数无法解出合法引用。
 * 只从 config.qqAvatarDir/<uin>/<file> 读取，校验路径仍在目录内，不返回目录信息、
 * 不读数据库；仅本地模式开放，云端部署直接 404。
 */
const signAvatarsSchema = z.object({
  items: z
    .array(
      z.object({
        uin: z.string().max(40),
        file: z.string().max(300),
      }),
    )
    .max(5000),
})

function avatarMime(file: string): string {
  const ext = path.extname(file).slice(1).toLowerCase()
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  return 'image/jpeg'
}

export const qqAvatarRoutes = new Hono<AppEnv>()

/**
 * 批量把 {uin,file} 换成不透明令牌地址。
 *
 * 导入页从本机 Bridge 拿到的仍是旧 `/api/v1/qq-assets/<uin>/<file>` 地址，
 * 渲染前调用一次即可避免在页面地址中暴露完整 QQ 号。
 */
qqAvatarRoutes.post('/sign', requireAuth, async (c) => {
  const body = signAvatarsSchema.parse(await c.req.json())
  const items = body.items.map((item) => {
    const token = signQqAvatar(item.uin, item.file)
    return {
      uin: item.uin,
      file: item.file,
      url: token ? `/api/v1/qq-avatars/${token}` : null,
    }
  })
  return c.json(ok({ items }))
})

qqAvatarRoutes.get('/:token', async (c) => {
  if (!config.localMode) return c.notFound()
  const ref = verifyQqAvatar(c.req.param('token'))
  if (!ref) return c.notFound()
  const base = path.resolve(config.qqAvatarDir)
  const root = path.resolve(base, ref.uin)
  // 双保险：令牌字段虽已按白名单校验，仍确保解析结果留在头像目录内。
  if (!root.startsWith(base + path.sep)) return c.notFound()
  const full = path.resolve(root, ref.file)
  if (!full.startsWith(root + path.sep)) return c.notFound()
  try {
    const data = await readFile(full)
    return new Response(data, {
      status: 200,
      headers: {
        'content-type': avatarMime(ref.file),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
      },
    })
  } catch {
    return c.notFound()
  }
})

/**
 * 旧头像地址兼容：保留路径但不再直接读取文件，改为跳转到不透明地址。
 * 已入库的历史引用也会在 API 返回时转换，这里只兜底旧书签/缓存。
 */
export const qqAssetRoutes = new Hono<AppEnv>()

qqAssetRoutes.use('*', requireAuth)

qqAssetRoutes.get('/:uin/:file', (c) => {
  if (!config.localMode) return c.notFound()
  const token = signQqAvatar(c.req.param('uin'), c.req.param('file'))
  if (!token) return c.notFound()
  return c.redirect(`/api/v1/qq-avatars/${token}`, 302)
})
