import { Hono } from 'hono'

import type { AppEnv } from '../../lib/auth.js'
import { requireAuth } from '../../lib/auth.js'
import { fail } from '../../lib/http.js'

/**
 * 微信读取代理（已停用）。
 *
 * 旧实现由云端 API 通过回环地址访问本机引擎并下发长期令牌，
 * 这在公网部署下既不可达，也会把本机长期凭据暴露给任意登录用户。
 *
 * 新链路：浏览器 <-> 本机助手（一次性配对 + 短期会话），见 local-engine/bridge.mjs。
 * 保留路由是为了让旧客户端收到明确、可解释的 410，而不是 404 或超时。
 */

export const wechatRoutes = new Hono<AppEnv>()

wechatRoutes.use('*', requireAuth)

wechatRoutes.all('*', (c) =>
  c.json(
    fail(
      'WECHAT_ENGINE_DIRECT_ONLY',
      '微信读取已改为浏览器直连本机助手，请先在网页中完成本机助手配对',
    ),
    410,
  ),
)
