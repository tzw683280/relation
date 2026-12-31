import { Hono } from 'hono'
import { z } from 'zod'

import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { nativeExports } from './save.js'

export const exportRoutes = new Hono<AppEnv>()

exportRoutes.use('*', requireAuth)

exportRoutes.post('/choose', async (c) => {
  const result = await nativeExports.choose(userIdOf(c))
  return c.json(ok(result))
})

exportRoutes.post('/files', async (c) => {
  const grantId = c.req.header('x-export-grant')?.trim() ?? ''
  const encodedName = c.req.header('x-export-name')?.trim() ?? ''
  if (!grantId || !encodedName) {
    throw new AppError(errorCodes.validation, '缺少保存授权或文件名')
  }
  let fileName = encodedName
  try {
    fileName = decodeURIComponent(encodedName)
  } catch {
    throw new AppError(errorCodes.validation, '导出文件名无效')
  }
  const result = await nativeExports.write(userIdOf(c), grantId, fileName, c.req.raw.body)
  return c.json(ok(result))
})

const openSchema = z.object({
  grantId: z.string().uuid(),
  target: z.enum(['file', 'folder']),
})

exportRoutes.post('/open', async (c) => {
  const body = openSchema.parse(await c.req.json())
  await nativeExports.open(userIdOf(c), body.grantId, body.target)
  return c.json(ok({ opened: true }))
})
