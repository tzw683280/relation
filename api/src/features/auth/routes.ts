import { randomInt } from 'node:crypto'

import { Hono } from 'hono'
import { z } from 'zod'

import { config } from '../../config.js'
import { pool } from '../../db/pool.js'
import type { AppEnv } from '../../lib/auth.js'
import { requireAuth, userIdOf } from '../../lib/auth.js'
import { recordAudit, requestIp } from '../../lib/audit.js'
import { generateToken, hashPassword, hashToken, verifyPassword } from '../../lib/crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { sendVerificationCodeMail } from '../../lib/mail.js'

/**
 * 邮箱验证码 + 密码认证。
 *
 * - 注册必须完成邮箱验证码校验，验证通过后凭一次性票据设置密码；
 * - 登录仍使用邮箱 + 密码，不需要每次输入验证码；
 * - 重置密码同样通过邮箱验证码，成功后原密码与全部会话失效；
 * - 历史账号保持可登录，不因本次升级被锁定。
 */

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(254)
  .email('请输入有效的邮箱地址')

const purposeSchema = z.enum(['register', 'reset'])

const codeRequestSchema = z.object({
  email: emailSchema,
  purpose: purposeSchema,
})

const codeVerifySchema = z.object({
  email: emailSchema,
  purpose: purposeSchema,
  code: z.string().trim().regex(/^\d{6}$/, '验证码为 6 位数字'),
})

const registerSchema = z.object({
  email: emailSchema,
  username: z.string().trim().min(1).max(50),
  password: z.string().min(8).max(200),
  /** 邮箱验证通过后获得的一次性票据；生产环境必填。 */
  ticket: z.string().min(20).max(200).optional(),
})

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(200),
})

const resetRequestSchema = z.object({
  email: emailSchema,
})

const resetConfirmSchema = z.union([
  z.object({ ticket: z.string().min(20).max(200), password: z.string().min(8).max(200) }),
  z.object({ token: z.string().min(1).max(200), password: z.string().min(8).max(200) }),
])

type UserRow = {
  id: string
  email: string
  username: string
  created_at: string
  email_verified_at?: string | null
}

const CODE_TTL_MS = 10 * 60 * 1000
const TICKET_TTL_MS = 15 * 60 * 1000
const RESEND_COOLDOWN_SECONDS = 60
const EMAIL_HOURLY_LIMIT = 5
const IP_HOURLY_LIMIT = 20
const MAX_CODE_ATTEMPTS = 5

/** 邮箱必须带至少两级真实域名；不限制具体邮箱服务商。 */
function emailDomainLooksValid(email: string): boolean {
  const domain = email.split('@')[1] ?? ''
  if (!domain || domain.includes('..') || domain.startsWith('.') || domain.endsWith('.')) {
    return false
  }
  const labels = domain.split('.')
  if (labels.length < 2) return false
  const tld = labels[labels.length - 1] ?? ''
  return /^[a-z]{2,}$/i.test(tld) && labels.every((label) => /^[a-z0-9-]+$/i.test(label))
}

function publicUser(u: UserRow) {
  return {
    id: u.id,
    email: u.email,
    username: u.username,
    createdAt: u.created_at,
    emailVerifiedAt: u.email_verified_at ?? null,
  }
}

function clientIp(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const forwarded = c.req.header('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0]?.trim() || null
  return c.req.header('x-real-ip')?.trim() || null
}

function hashCode(email: string, purpose: string, code: string): string {
  return hashToken(`${email}|${purpose}|${code}`)
}

function generateCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

async function createSession(userId: string): Promise<{ token: string; expiresAt: string }> {
  const token = generateToken()
  const expiresAt = new Date(Date.now() + config.sessionTtlSeconds * 1000)
  await pool.query(
    'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [userId, hashToken(token), expiresAt],
  )
  return { token, expiresAt: expiresAt.toISOString() }
}

async function enforceEmailRateLimit(
  email: string,
  purpose: string,
  ip: string | null,
): Promise<void> {
  const recent = await pool.query<{ count: number; last_at: string | null }>(
    `SELECT count(*)::int AS count, max(created_at) AS last_at
     FROM email_verification_codes
     WHERE email = $1 AND purpose = $2 AND created_at > now() - interval '1 hour'`,
    [email, purpose],
  )
  const row = recent.rows[0]
  if (row) {
    const lastAt = row.last_at ? new Date(row.last_at).getTime() : 0
    const wait = RESEND_COOLDOWN_SECONDS * 1000 - (Date.now() - lastAt)
    if (lastAt > 0 && wait > 0) {
      throw new AppError(
        errorCodes.rateLimited,
        `验证码发送过于频繁，请 ${Math.ceil(wait / 1000)} 秒后再试`,
        429,
      )
    }
    if (Number(row.count) >= EMAIL_HOURLY_LIMIT) {
      throw new AppError(errorCodes.rateLimited, '该邮箱一小时内验证码发送次数过多，请稍后再试', 429)
    }
  }
  if (ip) {
    const ipCount = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM email_verification_codes
       WHERE requested_ip = $1 AND created_at > now() - interval '1 hour'`,
      [ip],
    )
    if (Number(ipCount.rows[0]?.count ?? 0) >= IP_HOURLY_LIMIT) {
      throw new AppError(errorCodes.rateLimited, '当前网络验证码发送次数过多，请稍后再试', 429)
    }
  }
}

export const authRoutes = new Hono<AppEnv>()

/** 发送邮箱验证码（注册或重置密码）。 */
authRoutes.post('/email-code', async (c) => {
  const body = codeRequestSchema.parse(await c.req.json())
  if (!emailDomainLooksValid(body.email)) {
    throw new AppError(errorCodes.validation, '请输入有效的邮箱域名')
  }

  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [body.email])
  const userExists = existing.rows.length > 0

  if (body.purpose === 'register' && userExists) {
    throw new AppError(errorCodes.conflict, '该邮箱已注册，请直接登录或找回密码', 409)
  }
  if (body.purpose === 'reset' && !userExists) {
    // 不泄露账号是否存在；不发送邮件，也不生成验证码。
    return c.json(
      ok({
        success: true,
        delivered: false,
        message: '如果该邮箱已注册，验证码会发送到邮箱',
      }),
    )
  }

  const ip = clientIp(c)
  await enforceEmailRateLimit(body.email, body.purpose, ip)

  const code = generateCode()
  const expiresAt = new Date(Date.now() + CODE_TTL_MS)
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO email_verification_codes (email, purpose, code_hash, expires_at, requested_ip)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [body.email, body.purpose, hashCode(body.email, body.purpose, code), expiresAt, ip],
  )
  const codeId = inserted.rows[0]?.id

  try {
    await sendVerificationCodeMail({ to: body.email, code, purpose: body.purpose })
  } catch (error) {
    // 发送失败时立刻作废本次验证码，避免留下“看起来已发送”的记录。
    if (codeId) {
      await pool
        .query('UPDATE email_verification_codes SET used_at = now() WHERE id = $1', [codeId])
        .catch(() => undefined)
    }
    throw error
  }

  return c.json(
    ok({
      success: true,
      delivered: true,
      expiresInSeconds: Math.floor(CODE_TTL_MS / 1000),
    }),
  )
})

/** 校验验证码，成功后返回一次性票据。 */
authRoutes.post('/email-code/verify', async (c) => {
  const body = codeVerifySchema.parse(await c.req.json())
  const client = await pool.connect()
  let settled = false
  try {
    await client.query('BEGIN')
    const result = await client.query<{
      id: string
      code_hash: string
      attempts: number
      expires_at: string
    }>(
      `SELECT id, code_hash, attempts, expires_at
       FROM email_verification_codes
       WHERE email = $1 AND purpose = $2 AND used_at IS NULL
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [body.email, body.purpose],
    )
    const row = result.rows[0]
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new AppError(errorCodes.unauthorized, '验证码不存在或已过期，请重新获取', 401)
    }
    if (row.attempts >= MAX_CODE_ATTEMPTS) {
      await client.query('UPDATE email_verification_codes SET used_at = now() WHERE id = $1', [
        row.id,
      ])
      throw new AppError(errorCodes.rateLimited, '验证码尝试次数过多，请重新获取', 429)
    }
    if (row.code_hash !== hashCode(body.email, body.purpose, body.code)) {
      await client.query(
        'UPDATE email_verification_codes SET attempts = attempts + 1 WHERE id = $1',
        [row.id],
      )
      await client.query('COMMIT')
      settled = true
      throw new AppError(errorCodes.unauthorized, '验证码不正确', 401)
    }

    await client.query('UPDATE email_verification_codes SET used_at = now() WHERE id = $1', [
      row.id,
    ])
    const ticket = generateToken()
    const ticketExpiresAt = new Date(Date.now() + TICKET_TTL_MS)
    await client.query(
      `INSERT INTO email_verification_tickets (email, purpose, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [body.email, body.purpose, hashToken(ticket), ticketExpiresAt],
    )
    await client.query('COMMIT')
    settled = true
    return c.json(
      ok({
        ticket,
        expiresAt: ticketExpiresAt.toISOString(),
        nextStep: body.purpose === 'register' ? 'set-password' : 'reset-password',
      }),
    )
  } catch (error) {
    if (!settled) await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
})

/** 注册：必须携带邮箱验证票据（测试环境保留旧调用兼容）。 */
authRoutes.post('/register', async (c) => {
  const body = registerSchema.parse(await c.req.json())
  if (!emailDomainLooksValid(body.email)) {
    throw new AppError(errorCodes.validation, '请输入有效的邮箱域名')
  }
  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [body.email])
  if (existing.rows.length > 0) {
    throw new AppError(errorCodes.conflict, '该邮箱已注册', 409)
  }

  const verificationRequired = config.nodeEnv !== 'test'
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (verificationRequired) {
      if (!body.ticket) {
        throw new AppError(errorCodes.validation, '请先完成邮箱验证码验证', 400)
      }
      const ticket = await client.query<{ id: string }>(
        `SELECT id FROM email_verification_tickets
         WHERE token_hash = $1 AND email = $2 AND purpose = 'register'
           AND used_at IS NULL AND expires_at > now()
         FOR UPDATE`,
        [hashToken(body.ticket), body.email],
      )
      const ticketRow = ticket.rows[0]
      if (!ticketRow) {
        throw new AppError(errorCodes.unauthorized, '邮箱验证已失效，请重新验证', 401)
      }
      await client.query('UPDATE email_verification_tickets SET used_at = now() WHERE id = $1', [
        ticketRow.id,
      ])
    }

    const passwordHash = await hashPassword(body.password)
    const inserted = await client.query<UserRow>(
      `INSERT INTO users (email, username, password_hash, email_verified_at)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() ELSE NULL END)
       RETURNING id, email, username, created_at, email_verified_at`,
      [body.email, body.username, passwordHash, verificationRequired],
    )
    const user = inserted.rows[0]
    if (!user) throw new AppError(errorCodes.internal, '注册失败', 500)
    await client.query('COMMIT')
    const session = await createSession(user.id)
    await recordAudit({
      userId: user.id,
      action: 'auth.register',
      entity: 'user',
      entityId: user.id,
      ip: requestIp(c),
    })
    return c.json(
      ok({ token: session.token, expiresAt: session.expiresAt, user: publicUser(user) }),
      201,
    )
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    if (
      error instanceof Error &&
      'code' in error &&
      (error as { code?: string }).code === '23505'
    ) {
      throw new AppError(errorCodes.conflict, '该邮箱已注册', 409)
    }
    throw error
  } finally {
    client.release()
  }
})

authRoutes.post('/login', async (c) => {
  const body = loginSchema.parse(await c.req.json())
  const result = await pool.query<UserRow & { password_hash: string }>(
    `SELECT id, email, username, password_hash, created_at, email_verified_at
     FROM users WHERE email = $1`,
    [body.email],
  )
  const user = result.rows[0]
  if (!user || !(await verifyPassword(body.password, user.password_hash))) {
    await recordAudit({
      userId: user?.id ?? null,
      action: 'auth.login_failed',
      entity: 'user',
      entityId: user?.id ?? null,
      metadata: { reason: 'invalid_credentials' },
      ip: requestIp(c),
    })
    throw new AppError(errorCodes.unauthorized, '邮箱或密码不正确', 401)
  }
  const session = await createSession(user.id)
  await recordAudit({
    userId: user.id,
    action: 'auth.login',
    entity: 'user',
    entityId: user.id,
    ip: requestIp(c),
  })
  return c.json(ok({ token: session.token, expiresAt: session.expiresAt, user: publicUser(user) }))
})

authRoutes.post('/logout', requireAuth, async (c) => {
  await pool.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [
    c.get('sessionId'),
    userIdOf(c),
  ])
  return c.json(ok({ success: true }))
})

authRoutes.get('/me', requireAuth, async (c) => {
  const result = await pool.query<UserRow>(
    'SELECT id, email, username, created_at, email_verified_at FROM users WHERE id = $1',
    [userIdOf(c)],
  )
  const user = result.rows[0]
  if (!user) throw new AppError(errorCodes.unauthorized, '账号不存在', 401)
  return c.json(ok({ user: publicUser(user) }))
})

/** 旧版重置令牌接口：保留兼容，不再作为新 UI 的主流程。 */
authRoutes.post('/password-reset/request', async (c) => {
  const body = resetRequestSchema.parse(await c.req.json())
  const result = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
    body.email,
  ])
  const user = result.rows[0]
  if (!user) {
    return c.json(ok({ success: true, devToken: null }))
  }
  const token = generateToken()
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000)
  await pool.query(
    'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [user.id, hashToken(token), expiresAt],
  )
  const devToken = config.isProduction ? null : token
  return c.json(ok({ success: true, devToken }))
})

/** 重置密码：优先使用邮箱验证票据；保留旧 token 参数兼容。 */
authRoutes.post('/password-reset/confirm', async (c) => {
  const body = resetConfirmSchema.parse(await c.req.json())

  if ('ticket' in body) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const ticket = await client.query<{ id: string; email: string }>(
        `SELECT id, email FROM email_verification_tickets
         WHERE token_hash = $1 AND purpose = 'reset'
           AND used_at IS NULL AND expires_at > now()
         FOR UPDATE`,
        [hashToken(body.ticket)],
      )
      const ticketRow = ticket.rows[0]
      if (!ticketRow) {
        throw new AppError(errorCodes.unauthorized, '邮箱验证已失效，请重新验证', 401)
      }
      const userResult = await client.query<{ id: string }>(
        'SELECT id FROM users WHERE email = $1',
        [ticketRow.email],
      )
      const user = userResult.rows[0]
      if (!user) throw new AppError(errorCodes.unauthorized, '账号不存在', 401)

      const passwordHash = await hashPassword(body.password)
      await client.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
        passwordHash,
        user.id,
      ])
      await client.query('UPDATE email_verification_tickets SET used_at = now() WHERE id = $1', [
        ticketRow.id,
      ])
      await client.query(
        `UPDATE email_verification_tickets SET used_at = now()
         WHERE email = $1 AND purpose = 'reset' AND used_at IS NULL`,
        [ticketRow.email],
      )
      await client.query('DELETE FROM sessions WHERE user_id = $1', [user.id])
      await client.query('COMMIT')
      return c.json(ok({ success: true }))
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }

  // 旧版 token 流程（保持历史客户端可用）。
  const tokenHash = hashToken(body.token)
  const result = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM password_reset_tokens
     WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
    [tokenHash],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.unauthorized, '重置链接无效或已过期', 401)
  const passwordHash = await hashPassword(body.password)
  await pool.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
    passwordHash,
    row.user_id,
  ])
  await pool.query(
    'UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1',
    [tokenHash],
  )
  await pool.query('DELETE FROM sessions WHERE user_id = $1', [row.user_id])
  return c.json(ok({ success: true }))
})
