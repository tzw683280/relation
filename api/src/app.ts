import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from '@hono/node-server/serve-static'

import { config } from './config.js'
import { localDbContext } from './db/local.js'
import { pool } from './db/pool.js'
import { advisorRoutes } from './features/advisor/routes.js'
import { analysisRoutes } from './features/analysis/routes.js'
import { projectRoutes } from './features/analysis/projects.js'
import { archiveRoutes } from './features/archives/routes.js'
import { authRoutes } from './features/auth/routes.js'
import { backupRoutes } from './features/backup/routes.js'
import { contactRoutes } from './features/contacts/routes.js'
import { conversationRoutes } from './features/conversations/routes.js'
import { deviceRoutes } from './features/devices/routes.js'
import { exportRoutes } from './features/exports/routes.js'
import { feedbackRoutes } from './features/feedback/routes.js'
import { importBatchRoutes } from './features/import-batches/routes.js'
import { legacyRoutes } from './features/legacy/routes.js'
import { localMigrationRoutes } from './features/local-migration/routes.js'
import { mediaRoutes } from './features/media/routes.js'
import { memoryRoutes } from './features/memories/routes.js'
import { messageRoutes } from './features/messages/routes.js'
import { qqRoutes, qqAssetRoutes, qqAvatarRoutes } from './features/qq/routes.js'
import { reportRoutes } from './features/reports/routes.js'
import { settingsRoutes } from './features/settings/routes.js'
import { styleRoutes } from './features/styles/routes.js'
import { todoRoutes } from './features/todos/routes.js'
import { wechatRoutes } from './features/wechat/routes.js'
import type { AppEnv } from './lib/auth.js'
import { errorCodes } from './lib/errors.js'
import { handleError, jsonError, ok } from './lib/http.js'
import { logger } from './lib/logger.js'
import { getStartupWarnings } from './lib/startup-status.js'

export const app = new Hono<AppEnv>()

// CORS：仅允许白名单来源。
app.use(
  '*',
  cors({
    origin: config.corsOrigin,
    allowHeaders: ['Content-Type', 'Authorization', 'X-Export-Grant', 'X-Export-Name'],
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    maxAge: 86_400,
  }),
)

// 基础安全响应头。
app.use('*', async (c, next) => {
  await next()
  c.res.headers.set('X-Content-Type-Options', 'nosniff')
  c.res.headers.set('X-Frame-Options', 'DENY')
  c.res.headers.set('Referrer-Policy', 'no-referrer')
  // 生产环境（经 HTTPS 反代）启用 HSTS；本地 HTTP 开发不下发，避免锁死 localhost。
  if (config.isProduction && c.req.header('x-forwarded-proto') === 'https') {
    c.res.headers.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
  }
})

// 脱敏请求日志：只记录方法/路径/状态/耗时与请求 ID，不记录请求体。
app.use('*', async (c, next) => {
  const requestId = randomUUID()
  c.set('requestId', requestId)
  const start = Date.now()
  await next()
  logger.info('http', {
    requestId,
    method: c.req.method,
    path: c.req.path,
    status: c.res.status,
    durationMs: Date.now() - start,
  })
})

// 本地优先模式：把请求 ID 写入 AsyncLocalStorage，供 PGlite 事务闸门区分请求。
// 仅监听回环地址，并拒绝非本机 Host 与不受信任的浏览器来源。
if (config.localMode) {
  app.use('*', async (c, next) => {
    return localDbContext.run({ requestId: c.get('requestId') }, next)
  })

  app.use('*', async (c, next) => {
    const host = c.req.header('host') ?? ''
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) {
      return jsonError(c, 403, errorCodes.forbidden, '本机服务仅接受回环地址访问')
    }
    const origin = c.req.header('origin')
    if (origin && !config.corsOrigin.includes(origin)) {
      return jsonError(c, 403, errorCodes.forbidden, '请求来源不受信任')
    }
    await next()
  })
}

// 本地模式由 API 直接提供 web/dist 静态文件（不使用 Vite 开发服务器）。
// 命中真实文件时直接返回，未命中则交给后续 API 路由或 SPA 回退。
if (config.webRoot) {
  const root = path.relative(process.cwd(), config.webRoot) || '.'
  app.use('*', serveStatic({ root }))
}

app.get('/health', async (c) => {
  let db = 'up'
  try {
    await pool.query('SELECT 1')
  } catch {
    db = 'down'
  }
  return c.json(
    ok({
      status: 'ok',
      db,
      service: config.localMode ? 'relation-local-api' : 'relation-api',
      localMode: config.localMode,
      // 本机模式把启动期提示（如数据密钥缺失）上报给 Launcher 显示在状态栏。
      ...(config.localMode
        ? { pid: process.pid, warnings: getStartupWarnings() }
        : {}),
      timestamp: new Date().toISOString(),
    }),
  )
})

app.route('/api/v1/analysis/sessions', analysisRoutes)
app.route('/api/v1/analysis/projects', projectRoutes)
app.route('/api/v1/archives', archiveRoutes)
app.route('/api/v1/advisor', advisorRoutes)
app.route('/api/v1/auth', authRoutes)
app.route('/api/v1/backup', backupRoutes)
app.route('/api/v1/contacts', contactRoutes)
app.route('/api/v1/conversations', conversationRoutes)
app.route('/api/v1/devices', deviceRoutes)
app.route('/api/v1/exports', exportRoutes)
app.route('/api/v1/feedback', feedbackRoutes)
app.route('/api/v1/import-batches', importBatchRoutes)
app.route('/api/v1/legacy-imports', legacyRoutes)
app.route('/api/v1/local-migration', localMigrationRoutes)
app.route('/api/v1/media', mediaRoutes)
app.route('/api/v1/memories', memoryRoutes)
app.route('/api/v1/messages', messageRoutes)
app.route('/api/v1/qq', qqRoutes)
app.route('/api/v1/qq-avatars', qqAvatarRoutes)
app.route('/api/v1/qq-assets', qqAssetRoutes)
app.route('/api/v1/reports', reportRoutes)
app.route('/api/v1/settings', settingsRoutes)
app.route('/api/v1/styles', styleRoutes)
app.route('/api/v1/todos', todoRoutes)
app.route('/api/v1/wechat', wechatRoutes)

/** SPA 路由刷新：非 /api 路径未命中静态文件时返回 index.html，由前端路由接管。 */
app.notFound(async (c) => {
  if (config.webRoot && c.req.method === 'GET' && !c.req.path.startsWith('/api/')) {
    try {
      const html = await readFile(path.join(config.webRoot, 'index.html'))
      return c.newResponse(html, 200, { 'content-type': 'text/html; charset=utf-8' })
    } catch {
      // 静态文件缺失时继续返回标准 404，便于诊断安装不完整。
    }
  }
  return jsonError(c, 404, errorCodes.notFound, '接口不存在')
})
app.onError((err, c) => handleError(err, c))
