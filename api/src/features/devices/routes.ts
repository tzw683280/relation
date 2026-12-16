import { randomInt } from 'node:crypto'

import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { config } from '../../config.js'
import type { AppEnv } from '../../lib/auth.js'
import { requireAuth, userIdOf } from '../../lib/auth.js'
import { recordAudit, requestIp } from '../../lib/audit.js'
import { hashToken } from '../../lib/crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { logger } from '../../lib/logger.js'

/**
 * 设备配对。
 *
 * 云端只负责：
 *   - 为已登录账号签发一次性、短期有效的配对码（只存哈希）；
 *   - 在助手兑换时校验配对码与登录态属于同一账号；
 *   - 记录设备与账号的绑定关系，供解绑与校验使用。
 *
 * 云端不保存任何可用于访问本机助手的长期密钥；
 * 本机长期绑定信息由助手保存在 Windows Credential Manager。
 */

const CODE_TTL_MS = 5 * 60 * 1000
const MAX_CODES_PER_WINDOW = 5
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8

const codeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-HJ-NP-Z2-9]{8}$/, '配对码格式不正确')

const engineIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, '设备标识不正确')

const redeemSchema = z.object({
  code: codeSchema,
  engineId: engineIdSchema,
  name: z.string().trim().min(1).max(80).default('Windows 本地助手'),
  platform: z.enum(['windows']).default('windows'),
})

const verifySchema = z.object({ engineId: engineIdSchema })

function pairCodeHash(code: string): string {
  return hashToken(`device-pair|${code.toUpperCase()}`)
}

function generatePairingCode(): string {
  let code = ''
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    const index = randomInt(0, CODE_ALPHABET.length)
    code += CODE_ALPHABET[index] ?? 'A'
  }
  return code
}

function clientIp(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const forwarded = c.req.header('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0]?.trim() || null
  return c.req.header('x-real-ip')?.trim() || null
}

export const deviceRoutes = new Hono<AppEnv>()

/** 为当前登录账号创建一次性配对码。 */
deviceRoutes.post('/pairing-codes', requireAuth, async (c) => {
  const userId = userIdOf(c)

  const recent = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM device_pairing_codes
     WHERE user_id = $1 AND created_at > now() - interval '10 minutes'`,
    [userId],
  )
  if (Number(recent.rows[0]?.count ?? 0) >= MAX_CODES_PER_WINDOW) {
    throw new AppError(
      errorCodes.rateLimited,
      '配对码生成过于频繁，请稍后再试',
      429,
    )
  }

  // 顺带清理一天前的过期记录，避免表无限增长。
  await pool
    .query(`DELETE FROM device_pairing_codes WHERE expires_at < now() - interval '1 day'`)
    .catch(() => undefined)

  const code = generatePairingCode()
  const expiresAt = new Date(Date.now() + CODE_TTL_MS)
  await pool.query(
    `INSERT INTO device_pairing_codes (user_id, code_hash, expires_at, requested_ip)
     VALUES ($1, $2, $3, $4)`,
    [userId, pairCodeHash(code), expiresAt, clientIp(c)],
  )

  return c.json(
    ok({
      code,
      expiresAt: expiresAt.toISOString(),
      expiresInSeconds: Math.floor(CODE_TTL_MS / 1000),
    }),
  )
})

/**
 * 助手兑换配对码。
 *
 * requireAuth 确保兑换者就是生成配对码的账号；
 * 配对码本身一次性使用，过期或已被使用时统一返回相同错误，避免泄露状态。
 */
deviceRoutes.post('/pairing/redeem', requireAuth, async (c) => {
  const userId = userIdOf(c)
  const body = redeemSchema.parse(await c.req.json())
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const codeResult = await client.query<{
      id: string
      expires_at: string
      used_at: string | null
    }>(
      `SELECT id, expires_at, used_at
       FROM device_pairing_codes
       WHERE code_hash = $1 AND user_id = $2
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [pairCodeHash(body.code), userId],
    )
    const codeRow = codeResult.rows[0]
    if (!codeRow || codeRow.used_at || new Date(codeRow.expires_at).getTime() <= Date.now()) {
      throw new AppError(
        'DEVICE_PAIRING_CODE_INVALID',
        '配对码无效或已过期，请在网页中重新生成',
        401,
      )
    }

    const existing = await client.query<{
      id: string
      user_id: string
      revoked_at: string | null
    }>(
      `SELECT id, user_id, revoked_at FROM devices WHERE engine_id = $1 FOR UPDATE`,
      [body.engineId],
    )
    const device = existing.rows[0]
    if (device && device.user_id !== userId && !device.revoked_at) {
      // 同一台电脑上的助手已绑定其他账号：必须先在原账号解绑。
      throw new AppError(
        'DEVICE_ALREADY_BOUND',
        '本机助手已绑定其他 Relation 账号，请先在原账号解除绑定',
        409,
      )
    }

    let deviceId: string
    if (device) {
      const updated = await client.query<{ id: string; paired_at: string; last_seen_at: string }>(
        `UPDATE devices
         SET user_id = $2, name = $3, platform = $4,
             paired_at = now(), last_seen_at = now(), revoked_at = NULL
         WHERE id = $1
         RETURNING id, paired_at, last_seen_at`,
        [device.id, userId, body.name, body.platform],
      )
      deviceId = updated.rows[0]?.id ?? device.id
    } else {
      const inserted = await client.query<{ id: string; paired_at: string }>(
        `INSERT INTO devices (user_id, engine_id, name, platform, last_seen_at)
         VALUES ($1, $2, $3, $4, now())
         RETURNING id, paired_at`,
        [userId, body.engineId, body.name, body.platform],
      )
      deviceId = inserted.rows[0]?.id ?? ''
    }

    await client.query('UPDATE device_pairing_codes SET used_at = now() WHERE id = $1', [
      codeRow.id,
    ])

    const userResult = await client.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1',
      [userId],
    )
    await client.query('COMMIT')

    await recordAudit({
      userId,
      action: 'device.paired',
      entity: 'device',
      entityId: deviceId,
      metadata: { platform: body.platform },
      ip: requestIp(c),
    })

    return c.json(
      ok({
        deviceId,
        userId,
        email: userResult.rows[0]?.email ?? '',
        pairedAt: new Date().toISOString(),
      }),
    )
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    if (
      error instanceof Error &&
      'code' in error &&
      (error as { code?: string }).code === '23505'
    ) {
      throw new AppError(
        'DEVICE_ALREADY_BOUND',
        '本机助手已绑定其他 Relation 账号，请先在原账号解除绑定',
        409,
      )
    }
    throw error
  } finally {
    client.release()
  }
})

/** 助手校验浏览器登录态与设备绑定是否仍然有效。 */
deviceRoutes.post('/verify', requireAuth, async (c) => {
  const userId = userIdOf(c)
  const body = verifySchema.parse(await c.req.json())

  const result = await pool.query<{
    id: string
    user_id: string
    revoked_at: string | null
    email: string
  }>(
    `SELECT d.id, d.user_id, d.revoked_at, u.email
     FROM devices d
     JOIN users u ON u.id = d.user_id
     WHERE d.engine_id = $1`,
    [body.engineId],
  )
  let device = result.rows[0]

  if (!device && config.localMode) {
    /*
     * 本地优先模式只有一个账号，不存在多账号越界问题。
     * 数据目录重建、清空数据或迁移后，凭据管理器里的本机绑定可能仍然存在，
     * 但 devices 记录已经不存在。此时按引擎号补建绑定，避免出现
     * 「页面显示已连接，但所有操作都提示未配对」且无法自行恢复的死锁状态。
     */
    const healed = await pool.query<{ id: string; user_id: string }>(
      `INSERT INTO devices (user_id, engine_id, name, platform)
       VALUES ($1, $2, $3, 'windows')
       ON CONFLICT (engine_id) DO NOTHING
       RETURNING id, user_id`,
      [userId, body.engineId, 'Windows 本地助手'],
    )
    const created = healed.rows[0]
    if (created && created.user_id === userId) {
      const owner = await pool.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [
        userId,
      ])
      device = {
        id: created.id,
        user_id: created.user_id,
        revoked_at: null,
        email: owner.rows[0]?.email ?? '',
      }
      logger.warn('device_binding_restored', { code: 'W_DEVICE_REBOUND' })
    }
  }

  if (!device) {
    throw new AppError('DEVICE_NOT_PAIRED', '当前账号尚未与该设备配对', 403)
  }
  if (device.user_id !== userId) {
    throw new AppError(
      'DEVICE_ACCOUNT_MISMATCH',
      '该设备已绑定其他 Relation 账号，请先在原账号解除绑定',
      403,
    )
  }
  if (device.revoked_at) {
    throw new AppError('DEVICE_REVOKED', '设备配对已被解除，请重新配对', 403)
  }

  await pool
    .query('UPDATE devices SET last_seen_at = now() WHERE id = $1', [device.id])
    .catch(() => undefined)

  return c.json(
    ok({
      deviceId: device.id,
      userId: device.user_id,
      email: device.email,
    }),
  )
})

/** 当前账号已配对的设备列表。 */
deviceRoutes.get('/', requireAuth, async (c) => {
  const result = await pool.query<{
    id: string
    name: string
    platform: string
    paired_at: string
    last_seen_at: string | null
  }>(
    `SELECT id, name, platform, paired_at, last_seen_at
     FROM devices
     WHERE user_id = $1 AND revoked_at IS NULL
     ORDER BY paired_at DESC`,
    [userIdOf(c)],
  )
  return c.json(
    ok({
      devices: result.rows.map((row) => ({
        id: row.id,
        name: row.name,
        platform: row.platform,
        pairedAt: row.paired_at,
        lastSeenAt: row.last_seen_at,
      })),
    }),
  )
})

/** 云端解绑设备；本机助手会在下一次校验时收到失效并清除本地绑定。 */
deviceRoutes.delete('/:id', requireAuth, async (c) => {
  const id = c.req.param('id')
  const result = await pool.query<{ id: string }>(
    `UPDATE devices SET revoked_at = now()
     WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
     RETURNING id`,
    [id, userIdOf(c)],
  )
  if (!result.rows[0]) {
    throw new AppError(errorCodes.notFound, '设备不存在或已解绑', 404)
  }
  await recordAudit({
    userId: userIdOf(c),
    action: 'device.revoked',
    entity: 'device',
    entityId: id,
    ip: requestIp(c),
  })
  return c.json(ok({ success: true }))
})
