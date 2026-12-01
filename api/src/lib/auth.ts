import { timingSafeEqual } from 'node:crypto'

import type { Context, Next } from 'hono'

import { config } from '../config.js'
import { pool } from '../db/pool.js'
import { hashToken } from './crypto.js'
import { AppError, errorCodes } from './errors.js'
import { LOCAL_SESSION_ID, LOCAL_USER_ID } from './local-user.js'

/** 应用级 Context 变量：requestId 由日志中间件注入，userId/sessionId 由鉴权中间件注入。 */
export type AppEnv = {
  Variables: {
    requestId: string
    userId: string
    sessionId: string
  }
}

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * 鉴权中间件。
 *
 * - 本地优先模式：校验 Launcher 注入的本机访问令牌（只存在于进程环境变量），
 *   通过后直接使用本机固定用户，不查 sessions 表、不要求账号登录。
 * - 云端模式：保持原有会话令牌校验。
 *
 * 两种模式都要求携带 Bearer 令牌；本机 API 依然不是任意本机进程可访问的开放接口。
 */
export async function requireAuth(c: Context<AppEnv>, next: Next): Promise<void> {
  const header = c.req.header('authorization')
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : ''
  if (!token) {
    throw new AppError(errorCodes.unauthorized, '未授权：缺少本机访问令牌', 401)
  }

  if (config.localMode) {
    const expected = config.localApiToken
    if (!expected) {
      throw new AppError(
        errorCodes.unauthorized,
        '本机服务缺少访问令牌配置，请通过 Relation 桌面图标启动',
        401,
      )
    }
    if (!tokenMatches(token, expected)) {
      throw new AppError(errorCodes.unauthorized, '本机访问令牌无效', 401)
    }
    c.set('userId', LOCAL_USER_ID)
    c.set('sessionId', LOCAL_SESSION_ID)
    await next()
    return
  }

  const result = await pool.query<{ user_id: string; id: string }>(
    `SELECT user_id, id FROM sessions WHERE token_hash = $1 AND expires_at > now()`,
    [hashToken(token)],
  )
  const session = result.rows[0]
  if (!session) {
    throw new AppError(errorCodes.unauthorized, '登录已过期，请重新登录', 401)
  }
  c.set('userId', session.user_id)
  c.set('sessionId', session.id)
  await next()
}

/** 从上下文读取已鉴权的用户 ID。 */
export function userIdOf(c: Context<AppEnv>): string {
  return c.get('userId')
}
