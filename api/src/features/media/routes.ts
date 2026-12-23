import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { decryptText, encryptText } from '../../lib/data-crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { findMediaFile, isSafeSha, readMediaFile } from '../../lib/media-store.js'

/**
 * 聊天媒体注册与读取。
 *
 * 媒体文件由本地读取引擎直接写入本机 media 目录（内容寻址）；
 * 本模块只保存「消息 ↔ 文件」的关联和状态，并提供受鉴权的文件读取。
 * 相同文件按 SHA-256 去重，不会因为多个联系人共享而重复保存。
 */

const mediaItemSchema = z.object({
  externalMessageId: z.string().min(1).max(200),
  kind: z.enum(['image', 'sticker']),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
  thumbSha256: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
  mime: z.string().min(1).max(120),
  byteSize: z.number().int().min(0).max(2 * 1024 * 1024 * 1024),
  fileName: z.string().max(300).nullish(),
  width: z.number().int().min(0).max(100_000).nullish(),
  height: z.number().int().min(0).max(100_000).nullish(),
  status: z.enum(['ready', 'encrypted', 'missing', 'failed']).default('ready'),
})

const importSchema = z
  .object({
    contactId: z.uuid().optional(),
    /** 会话外部标识：与联系人 external_id 一致，便于导入流程直接使用。 */
    contactExternalId: z.string().min(1).max(200).optional(),
    source: z.enum(['wechat', 'qq']),
    items: z.array(mediaItemSchema).max(20_000),
  })
  .refine((value) => Boolean(value.contactId || value.contactExternalId), {
    message: '缺少联系人标识',
  })

const visionSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  summary: z.string().min(1).max(2000),
  providerId: z.enum(['deepseek', 'zhipu', 'kimi', 'bailian']),
  model: z.string().min(1).max(120),
})

export const mediaRoutes = new Hono<AppEnv>()

mediaRoutes.use('*', requireAuth)

async function assertContactOwned(contactId: string, userId: string): Promise<void> {
  const result = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
    contactId,
    userId,
  ])
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
}

async function resolveContactId(
  input: { contactId?: string; contactExternalId?: string },
  userId: string,
  source: string,
): Promise<string> {
  if (input.contactId) {
    await assertContactOwned(input.contactId, userId)
    return input.contactId
  }
  const result = await pool.query<{ id: string }>(
    'SELECT id FROM contacts WHERE user_id = $1 AND external_id = $2 AND source = $3 LIMIT 1',
    [userId, input.contactExternalId, source],
  )
  const id = result.rows[0]?.id
  if (!id) throw new AppError(errorCodes.notFound, '联系人尚未导入，无法关联媒体', 404)
  return id
}

/** 注册一批媒体：按 externalId 关联已导入消息，只保存元数据与状态。 */
mediaRoutes.post('/import', async (c) => {
  const userId = userIdOf(c)
  const body = importSchema.parse(await c.req.json())
  const contactId = await resolveContactId(body, userId, body.source)
  if (body.items.length === 0) {
    return c.json(ok({ received: 0, linked: 0, unmatched: 0, missingFiles: 0 }))
  }

  const externalIds = [...new Set(body.items.map((item) => item.externalMessageId))]
  const messageRows = await pool.query<{ id: string; external_id: string }>(
    `SELECT m.id, m.external_id
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.user_id = $1 AND c.contact_id = $2 AND m.external_id = ANY($3::text[])`,
    [userId, contactId, externalIds],
  )
  const messageByExternal = new Map(messageRows.rows.map((row) => [row.external_id, row.id]))

  const linkedMessageIds = new Set<string>()
  let linked = 0
  let unmatched = 0
  let missingFiles = 0

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const item of body.items) {
      const messageId = messageByExternal.get(item.externalMessageId)
      if (!messageId) {
        unmatched += 1
        continue
      }
      // 就绪状态的媒体必须在本机存在；缺失时如实标记，不伪装成功。
      let status = item.status
      if (status === 'ready' && !item.sha256) status = 'failed'
      if (status === 'ready' && item.sha256 && !(await findMediaFile(item.sha256))) {
        status = 'missing'
        missingFiles += 1
      }
      if (!item.sha256) {
        // 没有文件的状态（缺失/加密/失败）按消息去重，保留可解释的状态记录。
        await client.query(
          `DELETE FROM message_media
           WHERE user_id = $1 AND message_id = $2 AND sha256 IS NULL`,
          [userId, messageId],
        )
      }
      const result = await client.query(
        `INSERT INTO message_media
           (user_id, contact_id, conversation_id, message_id, external_message_id,
            kind, sha256, thumb_sha256, file_name, mime, byte_size, width, height, status, source)
         SELECT $1, $2, m.conversation_id, m.id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
         FROM messages m WHERE m.id = $14 AND m.user_id = $1
         ON CONFLICT (user_id, message_id, sha256) WHERE sha256 IS NOT NULL DO UPDATE SET
           status = EXCLUDED.status,
           thumb_sha256 = COALESCE(EXCLUDED.thumb_sha256, message_media.thumb_sha256),
           file_name = COALESCE(EXCLUDED.file_name, message_media.file_name),
           mime = EXCLUDED.mime,
           byte_size = EXCLUDED.byte_size,
           width = COALESCE(EXCLUDED.width, message_media.width),
           height = COALESCE(EXCLUDED.height, message_media.height),
           updated_at = now()
         RETURNING id`,
        [
          userId,
          contactId,
          item.externalMessageId,
          item.kind,
          item.sha256,
          item.thumbSha256 ?? null,
          item.fileName ?? null,
          item.mime,
          item.byteSize,
          item.width ?? null,
          item.height ?? null,
          status,
          body.source,
          messageId,
        ],
      )
      if ((result.rowCount ?? 0) > 0) {
        linked += 1
        linkedMessageIds.add(messageId)
      } else {
        unmatched += 1
      }
    }

    if (linkedMessageIds.size > 0) {
      // 把媒体引用写入消息 metadata，沿用现有导出的 media 占位结构。
      await client.query(
        `UPDATE messages m
         SET metadata = COALESCE(m.metadata, '{}'::jsonb) || jsonb_build_object('media', x.media)
         FROM (
           SELECT message_id,
                  jsonb_agg(jsonb_build_object(
                    'kind', kind, 'name', file_name, 'sourceId', sha256,
                    'sha256', sha256, 'mime', mime, 'status', status
                  ) ORDER BY created_at) AS media
           FROM message_media
           WHERE user_id = $1 AND message_id = ANY($2::uuid[])
           GROUP BY message_id
         ) x
         WHERE m.id = x.message_id AND m.user_id = $1`,
        [userId, [...linkedMessageIds]],
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  return c.json(
    ok({
      received: body.items.length,
      linked,
      unmatched,
      missingFiles,
    }),
  )
})

const itemsQuery = z.object({
  contactId: z.uuid(),
  kind: z.enum(['image', 'sticker']).optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
})

/** 列出某联系人的媒体，并带上发送者、时间与消息 ID，便于回溯与展示。 */
mediaRoutes.get('/items', async (c) => {
  const userId = userIdOf(c)
  const query = itemsQuery.parse(c.req.query())
  await assertContactOwned(query.contactId, userId)
  const result = await pool.query<Record<string, unknown>>(
    `SELECT mm.id, mm.message_id, mm.kind, mm.sha256, mm.thumb_sha256, mm.mime,
            mm.byte_size, mm.width, mm.height, mm.status, mm.file_name,
            mm.external_message_id, m.sender_name, m.sender_is_self, m.sent_at
     FROM message_media mm
     LEFT JOIN messages m ON m.id = mm.message_id AND m.user_id = mm.user_id
     WHERE mm.user_id = $1 AND mm.contact_id = $2
       AND ($3::text IS NULL OR mm.kind = $3::text)
     ORDER BY m.sent_at ASC NULLS LAST, mm.created_at ASC
     LIMIT $4`,
    [userId, query.contactId, query.kind ?? null, query.limit],
  )
  return c.json(
    ok({
      items: result.rows.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        kind: row.kind,
        sha256: row.sha256,
        thumbSha256: row.thumb_sha256,
        mime: row.mime,
        byteSize: Number(row.byte_size),
        width: row.width,
        height: row.height,
        status: row.status,
        fileName: row.file_name,
        externalMessageId: row.external_message_id,
        senderName: row.sender_name,
        senderIsSelf: row.sender_is_self,
        sentAt: row.sent_at,
        url: row.sha256 ? `/api/v1/media/${row.sha256}/file` : null,
        thumbUrl: row.thumb_sha256 ? `/api/v1/media/${row.thumb_sha256}/file` : null,
      })),
    }),
  )
})

/** 统计图片 / 表情数量与失败状态，用于导入结果和分析素材提示。 */
mediaRoutes.get('/stats', async (c) => {
  const userId = userIdOf(c)
  const contactId = z.uuid().parse(c.req.query('contactId'))
  await assertContactOwned(contactId, userId)
  const result = await pool.query<{
    kind: string
    status: string
    count: string
    bytes: string
    files: string
  }>(
    `SELECT kind, status, count(*)::text AS count, COALESCE(sum(byte_size), 0)::text AS bytes,
            count(DISTINCT sha256)::text AS files
     FROM message_media
     WHERE user_id = $1 AND contact_id = $2
     GROUP BY kind, status`,
    [userId, contactId],
  )
  const byKind = { image: 0, sticker: 0 }
  const byStatus: Record<string, number> = { ready: 0, encrypted: 0, missing: 0, failed: 0 }
  for (const row of result.rows) {
    const count = Number(row.count)
    if (row.kind === 'image') byKind.image += count
    if (row.kind === 'sticker') byKind.sticker += count
    byStatus[row.status] = (byStatus[row.status] ?? 0) + count
  }
  const detail = await pool.query<{ bytes: string; files: string }>(
    `SELECT COALESCE(sum(byte_size), 0)::text AS bytes, count(DISTINCT sha256)::text AS files
     FROM message_media WHERE user_id = $1 AND contact_id = $2`,
    [userId, contactId],
  )
  const bytes = Number(detail.rows[0]?.bytes ?? 0)
  const files = Number(detail.rows[0]?.files ?? 0)
  return c.json(
    ok({
      images: byKind.image,
      stickers: byKind.sticker,
      total: byKind.image + byKind.sticker,
      byStatus,
      bytes,
      files,
    }),
  )
})

/** 读取图片描述缓存；同一图片只识别一次。 */
mediaRoutes.get('/vision-cache', async (c) => {
  const userId = userIdOf(c)
  const raw = c.req.query('sha256') ?? ''
  const shas = [...new Set(raw.split(',').map((item) => item.trim()).filter(Boolean))].slice(0, 200)
  if (shas.length === 0) return c.json(ok({ items: [] }))
  if (!shas.every((sha) => isSafeSha(sha))) {
    throw new AppError(errorCodes.validation, '媒体标识格式不正确')
  }
  const result = await pool.query<{
    sha256: string
    summary: string
    provider_id: string
    model: string
    updated_at: string
  }>(
    `SELECT sha256, summary, provider_id, model, updated_at
     FROM media_vision_cache WHERE user_id = $1 AND sha256 = ANY($2::text[])`,
    [userId, shas],
  )
  return c.json(
    ok({
      items: result.rows.map((row) => ({
        sha256: row.sha256,
        summary: decryptText(row.summary),
        providerId: row.provider_id,
        model: row.model,
        updatedAt: row.updated_at,
      })),
    }),
  )
})

mediaRoutes.post('/vision-cache', async (c) => {
  const userId = userIdOf(c)
  const body = visionSchema.parse(await c.req.json())
  const owned = await pool.query(
    'SELECT 1 FROM message_media WHERE user_id = $1 AND sha256 = $2 LIMIT 1',
    [userId, body.sha256],
  )
  if (owned.rows.length === 0) {
    throw new AppError(errorCodes.forbidden, '该媒体不属于当前账号，不能写入识别结果', 403)
  }
  await pool.query(
    `INSERT INTO media_vision_cache (user_id, sha256, summary, provider_id, model)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, sha256) DO UPDATE SET
       summary = EXCLUDED.summary,
       provider_id = EXCLUDED.provider_id,
       model = EXCLUDED.model,
       updated_at = now()`,
    [userId, body.sha256, encryptText(body.summary), body.providerId, body.model],
  )
  return c.json(ok({ saved: true }))
})

/** 按内容寻址读取媒体文件；只允许读取当前账号引用过的文件。 */
mediaRoutes.get('/:sha256/file', async (c) => {
  const userId = userIdOf(c)
  const sha256 = c.req.param('sha256')
  if (!isSafeSha(sha256)) throw new AppError(errorCodes.validation, '媒体标识格式不正确')
  const owned = await pool.query(
    `SELECT 1 FROM message_media WHERE user_id = $1 AND (sha256 = $2 OR thumb_sha256 = $2)
     UNION ALL
     SELECT 1 FROM media_vision_cache WHERE user_id = $1 AND sha256 = $2
     LIMIT 1`,
    [userId, sha256],
  )
  if (owned.rows.length === 0) {
    throw new AppError(errorCodes.notFound, '媒体文件不存在', 404)
  }
  const file = await readMediaFile(sha256)
  if (!file) throw new AppError(errorCodes.notFound, '媒体文件已被清理', 404)
  c.header('Cache-Control', 'private, max-age=86400')
  c.header('Content-Length', String(file.data.byteLength))
  const body = new Uint8Array(file.data.byteLength)
  body.set(file.data)
  return c.body(body, 200, { 'Content-Type': file.mime })
})
