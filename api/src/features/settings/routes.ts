import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 用户设置（非敏感）。
 * 只用于主题等可跨设备恢复的偏好；API Key 永远不进入这里。
 */

const settingsSchema = z.record(z.string(), z.unknown())

const FORBIDDEN_KEY = /(api[_-]?key|apikey|secret|password|passwd|token|credential|authorization)/i

function findForbiddenKey(value: unknown, depth = 0): string | null {
  if (depth > 6 || !value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenKey(item, depth + 1)
      if (found) return found
    }
    return null
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY.test(key)) return key
    const found = findForbiddenKey(child, depth + 1)
    if (found) return found
  }
  return null
}

export const settingsRoutes = new Hono<AppEnv>()

settingsRoutes.use('*', requireAuth)

settingsRoutes.get('/', async (c) => {
  const result = await pool.query<{ settings: Record<string, unknown> | null }>(
    'SELECT settings FROM user_settings WHERE user_id = $1',
    [userIdOf(c)],
  )
  return c.json(ok({ settings: result.rows[0]?.settings ?? {} }))
})

settingsRoutes.put('/', async (c) => {
  const body = settingsSchema.parse(await c.req.json())
  const serialized = JSON.stringify(body)
  if (serialized.length > 32_000) {
    throw new AppError(errorCodes.validation, '设置内容过大', 413)
  }
  const forbidden = findForbiddenKey(body)
  if (forbidden) {
    throw new AppError(
      errorCodes.validation,
      `设置中不能包含凭据类字段（${forbidden}）；API Key 只保存在本机凭据管理器`,
    )
  }
  const result = await pool.query<{ settings: Record<string, unknown> }>(
    `INSERT INTO user_settings (user_id, settings)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET
       settings = user_settings.settings || EXCLUDED.settings,
       updated_at = now()
     RETURNING settings`,
    [userIdOf(c), serialized],
  )
  return c.json(ok({ settings: result.rows[0]?.settings ?? {} }))
})
