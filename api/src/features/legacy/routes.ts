import { createHash, randomUUID } from 'node:crypto'

import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { encryptJson, encryptText } from '../../lib/data-crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 旧本地数据导入云端。
 *
 * - 只接收用户明确选择并确认上传的记录；未授权不上传；
 * - 通过 legacy_import_records 的唯一键保证重复迁移不重复创建；
 * - 无法确认联系人/报告归属时降级为未关联，不伪造关联；
 * - 本机原始数据由前端保留，本接口不删除任何本地内容。
 */

const personaItemSchema = z.object({
  legacyId: z.string().min(1).max(300),
  contactId: z.string().uuid(),
  contactName: z.string().trim().min(1).max(200),
  profile: z.record(z.string(), z.unknown()),
  source: z.record(z.string(), z.unknown()).default({}),
  legacyUpdatedAt: z.coerce.date().nullish(),
})

const advisorMessageSchema = z.record(z.string(), z.unknown())

const advisorItemSchema = z.object({
  legacyId: z.string().min(1).max(300),
  contactId: z.string().uuid().nullish(),
  contactName: z.string().max(200).nullish(),
  reportId: z.string().uuid().nullish(),
  contextKind: z.enum(['report', 'archive', 'none']).default('none'),
  problem: z.string().trim().min(1).max(4000),
  otherMessage: z.string().max(4000).default(''),
  intent: z.string().max(4000).default(''),
  messages: z.array(advisorMessageSchema).max(500).default([]),
  feedback: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.coerce.date().nullish(),
  updatedAt: z.coerce.date().nullish(),
})

type ImportStatus = 'imported' | 'existing' | 'skipped_unlinked' | 'unsupported' | 'failed'

interface ImportResult {
  legacyId: string
  status: ImportStatus
  targetId: string | null
  contactId: string | null
  reason: string
}

function sourceKeyOf(legacyId: string): string {
  return createHash('sha256').update(legacyId).digest('hex')
}

function truncateReason(value: unknown): string {
  return (value instanceof Error ? value.message : String(value)).slice(0, 500)
}

async function findExisting(
  userId: string,
  source: 'persona_style' | 'advisor_history',
  sourceKey: string,
): Promise<{ status: ImportStatus; targetId: string | null; contactId: string | null } | null> {
  const result = await pool.query<{
    status: ImportStatus
    target_entity_id: string | null
    target_contact_id: string | null
  }>(
    `SELECT status, target_entity_id, target_contact_id FROM legacy_import_records
     WHERE user_id = $1 AND source = $2 AND source_key = $3`,
    [userId, source, sourceKey],
  )
  const row = result.rows[0]
  if (!row || row.status === 'failed') return null
  // 已成功导入过的记录再次提交一律返回 existing，不覆盖云端后续内容。
  return {
    status: 'existing',
    targetId: row.target_entity_id,
    contactId: row.target_contact_id,
  }
}

async function recordResult(args: {
  userId: string
  source: 'persona_style' | 'advisor_history'
  sourceKey: string
  status: ImportStatus
  targetId: string | null
  contactId: string | null
  reason: string
}): Promise<void> {
  await pool.query(
    `INSERT INTO legacy_import_records
      (user_id, source, source_key, status, target_contact_id, target_entity_id, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (user_id, source, source_key) DO UPDATE SET
       status = EXCLUDED.status,
       target_contact_id = EXCLUDED.target_contact_id,
       target_entity_id = EXCLUDED.target_entity_id,
       reason = EXCLUDED.reason,
       updated_at = now()`,
    [
      args.userId,
      args.source,
      args.sourceKey,
      args.status,
      args.contactId,
      args.targetId,
      args.reason.slice(0, 500),
    ],
  )
}

export const legacyRoutes = new Hono<AppEnv>()

legacyRoutes.use('*', requireAuth)

/** 当前账号的旧数据迁移状态汇总；只返回计数与错误原因，不返回聊天正文。 */
legacyRoutes.get('/status', async (c) => {
  const userId = userIdOf(c)
  const result = await pool.query<{ source: string; status: string; count: string }>(
    `SELECT source, status, count(*)::text AS count
     FROM legacy_import_records
     WHERE user_id = $1
     GROUP BY source, status`,
    [userId],
  )
  const summary: Record<string, Record<string, number>> = {}
  for (const row of result.rows) {
    const group = summary[row.source] ?? {}
    group[row.status] = Number(row.count)
    summary[row.source] = group
  }
  return c.json(ok({ summary }))
})

/** 导入用户明确确认的旧 Persona 人物表达风格档案。 */
legacyRoutes.post('/persona-styles', async (c) => {
  const userId = userIdOf(c)
  const body = z
    .object({ items: z.array(personaItemSchema).min(1).max(100) })
    .parse(await c.req.json())

  const results: ImportResult[] = []
  for (const item of body.items) {
    const sourceKey = sourceKeyOf(item.legacyId)
    try {
      const existing = await findExisting(userId, 'persona_style', sourceKey)
      if (existing) {
        results.push({ legacyId: item.legacyId, ...existing, reason: '已经迁移过，未重复创建' })
        continue
      }

      const contact = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
        item.contactId,
        userId,
      ])
      if (contact.rows.length === 0) {
        const result: ImportResult = {
          legacyId: item.legacyId,
          status: 'failed',
          targetId: null,
          contactId: null,
          reason: '目标联系人不存在或不属于当前账号，未上传',
        }
        await recordResult({ userId, source: 'persona_style', sourceKey, ...result })
        results.push(result)
        continue
      }

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO contact_legacy_styles
            (user_id, contact_id, legacy_source_key, contact_name, profile, source, legacy_updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (user_id, legacy_source_key) DO NOTHING
           RETURNING id`,
          [
            userId,
            item.contactId,
            sourceKey,
            item.contactName,
            encryptJson(item.profile),
            JSON.stringify(item.source),
            item.legacyUpdatedAt ?? null,
          ],
        )
        const row = inserted.rows[0]
        let targetId = row?.id ?? null
        let status: ImportStatus = 'imported'
        if (!targetId) {
          const found = await client.query<{ id: string }>(
            'SELECT id FROM contact_legacy_styles WHERE user_id = $1 AND legacy_source_key = $2',
            [userId, sourceKey],
          )
          targetId = found.rows[0]?.id ?? null
          status = 'existing'
        }
        await client.query(
          `INSERT INTO legacy_import_records
            (user_id, source, source_key, status, target_contact_id, target_entity_id, reason)
           VALUES ($1,'persona_style',$2,$3,$4,$5,'旧人物风格档案已迁移')
           ON CONFLICT (user_id, source, source_key) DO UPDATE SET
             status = EXCLUDED.status,
             target_contact_id = EXCLUDED.target_contact_id,
             target_entity_id = EXCLUDED.target_entity_id,
             reason = EXCLUDED.reason,
             updated_at = now()`,
          [userId, sourceKey, status, item.contactId, targetId],
        )
        await client.query('COMMIT')
        results.push({
          legacyId: item.legacyId,
          status,
          targetId,
          contactId: item.contactId,
          reason: status === 'existing' ? '已存在，未重复创建' : '已迁移到云端',
        })
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    } catch (error) {
      const result: ImportResult = {
        legacyId: item.legacyId,
        status: 'failed',
        targetId: null,
        contactId: item.contactId,
        reason: truncateReason(error),
      }
      await recordResult({ userId, source: 'persona_style', sourceKey, ...result }).catch(() => {})
      results.push(result)
    }
  }

  return c.json(
    ok({
      items: results,
      imported: results.filter((item) => item.status === 'imported').length,
      existing: results.filter((item) => item.status === 'existing').length,
      failed: results.filter((item) => item.status === 'failed').length,
    }),
  )
})

/** 导入用户明确确认的旧沟通顾问历史。 */
legacyRoutes.post('/advisor-history', async (c) => {
  const userId = userIdOf(c)
  const body = z
    .object({ items: z.array(advisorItemSchema).min(1).max(100) })
    .parse(await c.req.json())

  const results: ImportResult[] = []
  for (const item of body.items) {
    const sourceKey = sourceKeyOf(item.legacyId)
    try {
      const existing = await findExisting(userId, 'advisor_history', sourceKey)
      if (existing) {
        results.push({ legacyId: item.legacyId, ...existing, reason: '已经迁移过，未重复创建' })
        continue
      }

      // 联系人无法确认时保留为未关联历史，不伪造归属。
      let contactId: string | null = item.contactId ?? null
      if (contactId) {
        const contact = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
          contactId,
          userId,
        ])
        if (contact.rows.length === 0) contactId = null
      }

      // 报告只有确实属于当前用户且联系人一致时才保留关联。
      let reportId: string | null = item.reportId ?? null
      let reportTitle: string | null = null
      let reportCreatedAt: Date | null = null
      if (reportId) {
        const report = await pool.query<{
          id: string
          title: string
          contact_id: string | null
          created_at: string
        }>(
          'SELECT id, title, contact_id, created_at FROM relationship_reports WHERE id = $1 AND user_id = $2',
          [reportId, userId],
        )
        const row = report.rows[0]
        if (!row || (row.contact_id && row.contact_id !== contactId)) {
          reportId = null
        } else {
          reportTitle = row.title
          reportCreatedAt = new Date(row.created_at)
          if (!contactId && row.contact_id) contactId = row.contact_id
        }
      }

      const feedback: Record<string, unknown> = { ...item.feedback }
      if (item.reportId && !reportId) feedback.legacyReportId = item.reportId
      if (item.contactId && !contactId) feedback.legacyContactId = item.contactId

      const preferredId =
        z.string().uuid().safeParse(item.legacyId).success ? item.legacyId : null
      let targetId = preferredId ?? randomUUID()
      if (preferredId) {
        const owner = await pool.query('SELECT user_id FROM advisor_consultations WHERE id = $1', [
          preferredId,
        ])
        const ownerId = owner.rows[0]?.user_id as string | undefined
        if (ownerId && ownerId !== userId) targetId = randomUUID()
      }

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO advisor_consultations
            (id, user_id, contact_id, report_id, context_kind, report_title, contact_name,
             report_created_at, title, problem, other_message, intent, messages, feedback,
             created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
             COALESCE($15::timestamptz, now()), COALESCE($16::timestamptz, now()))
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [
            targetId,
            userId,
            contactId,
            reportId,
            item.contextKind,
            reportTitle,
            item.contactName ?? null,
            reportCreatedAt,
            encryptText(item.problem.slice(0, 120) || '沟通咨询'),
            encryptText(item.problem),
            encryptText(item.otherMessage),
            encryptText(item.intent),
            encryptJson(item.messages),
            JSON.stringify(feedback),
            item.createdAt ?? null,
            item.updatedAt ?? null,
          ],
        )
        let status: ImportStatus = inserted.rows[0] ? 'imported' : 'existing'
        if (!inserted.rows[0]) {
          const owner = await client.query('SELECT id FROM advisor_consultations WHERE id = $1 AND user_id = $2', [
            targetId,
            userId,
          ])
          if (owner.rows.length === 0) {
            // ID 被其他账号占用：换新 ID 再试一次，绝不覆盖他人记录。
            targetId = randomUUID()
            await client.query(
              `INSERT INTO advisor_consultations
                (id, user_id, contact_id, report_id, context_kind, report_title, contact_name,
                 report_created_at, title, problem, other_message, intent, messages, feedback,
                 created_at, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
                 COALESCE($15::timestamptz, now()), COALESCE($16::timestamptz, now()))`,
              [
                targetId,
                userId,
                contactId,
                reportId,
                item.contextKind,
                reportTitle,
                item.contactName ?? null,
                reportCreatedAt,
                encryptText(item.problem.slice(0, 120) || '沟通咨询'),
                encryptText(item.problem),
                encryptText(item.otherMessage),
                encryptText(item.intent),
                encryptJson(item.messages),
                JSON.stringify(feedback),
                item.createdAt ?? null,
                item.updatedAt ?? null,
              ],
            )
            status = 'imported'
          }
        }
        await client.query(
          `INSERT INTO legacy_import_records
            (user_id, source, source_key, status, target_contact_id, target_entity_id, reason)
           VALUES ($1,'advisor_history',$2,$3,$4,$5,$6)
           ON CONFLICT (user_id, source, source_key) DO UPDATE SET
             status = EXCLUDED.status,
             target_contact_id = EXCLUDED.target_contact_id,
             target_entity_id = EXCLUDED.target_entity_id,
             reason = EXCLUDED.reason,
             updated_at = now()`,
          [
            userId,
            sourceKey,
            status,
            contactId,
            targetId,
            reportId ? '旧顾问历史已迁移，报告关联已验证' : '旧顾问历史已迁移；原报告或联系人无法验证时保留为未关联',
          ],
        )
        await client.query('COMMIT')
        results.push({
          legacyId: item.legacyId,
          status,
          targetId,
          contactId,
          reason: reportId ? '已迁移到云端，报告关联保留' : '已迁移到云端，联系人/报告无法确认的记录保持未关联',
        })
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    } catch (error) {
      const result: ImportResult = {
        legacyId: item.legacyId,
        status: 'failed',
        targetId: null,
        contactId: item.contactId ?? null,
        reason: truncateReason(error),
      }
      await recordResult({ userId, source: 'advisor_history', sourceKey, ...result }).catch(() => {})
      results.push(result)
    }
  }

  return c.json(
    ok({
      items: results,
      imported: results.filter((item) => item.status === 'imported').length,
      existing: results.filter((item) => item.status === 'existing').length,
      failed: results.filter((item) => item.status === 'failed').length,
    }),
  )
})

/** 显式拒绝非目标资源，避免误用为通用数据写入接口。 */
legacyRoutes.all('*', () => {
  throw new AppError(errorCodes.notFound, '接口不存在', 404)
})
