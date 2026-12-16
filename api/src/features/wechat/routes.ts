import { Hono } from 'hono'

import { config } from '../../config.js'
import type { AppEnv } from '../../lib/auth.js'
import { requireAuth } from '../../lib/auth.js'
import { fail, ok } from '../../lib/http.js'

/**
 * 微信读取代理（已停用）。
 *
 * 旧实现由云端 API 通过回环地址访问本机引擎并下发长期令牌，
 * 这在公网部署下既不可达，也会把本机长期凭据暴露给任意登录用户。
 *
 * 新链路：浏览器 <-> 本机助手（一次性配对 + 短期会话），见 local-engine/bridge.mjs。
 * 保留路由是为了让旧客户端收到明确、可解释的 410，而不是 404 或超时。
 *
 * 例外：解密缓存清理必须由已登录的本机 API 触发，这里只做受控转发，
 * 且仅在本机模式、目标为本机回环地址时开放。
 */

export const wechatRoutes = new Hono<AppEnv>()

wechatRoutes.use('*', requireAuth)

const ACCOUNT_RE = /^[A-Za-z0-9_-]{1,100}$/

function isLoopbackEngine(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
    )
  } catch {
    return false
  }
}

wechatRoutes.post('/cache/purge', async (c) => {
  if (!config.localMode || !isLoopbackEngine(config.wechatEngineUrl)) {
    return c.json(fail('WECHAT_CACHE_LOCAL_ONLY', '缓存清理仅允许在本机使用'), 403)
  }

  const raw = await c.req.text()
  let body: unknown = {}
  if (raw.trim()) {
    try {
      body = JSON.parse(raw)
    } catch {
      return c.json(fail('VALIDATION', '请求体格式不正确'), 400)
    }
  }
  const account = (body as { account?: unknown } | null)?.account
  if (account !== undefined && account !== null &&
      !(typeof account === 'string' && ACCOUNT_RE.test(account))) {
    return c.json(fail('VALIDATION', '账号参数格式不正确'), 400)
  }

  const authorization = c.req.header('authorization')
  let response: Response
  try {
    response = await fetch(
      `${config.wechatEngineUrl.replace(/\/$/, '')}/wechat/cache/purge`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify(typeof account === 'string' && account ? { account } : {}),
        signal: AbortSignal.timeout(90_000),
      },
    )
  } catch {
    return c.json(fail('WECHAT_ENGINE_UNREACHABLE', '本机微信助手未运行，请重新启动 Relation'), 503)
  }

  const payload = (await response.json().catch(() => null)) as
    | { ok?: boolean; data?: { deleted?: unknown } }
    | null
  if (!response.ok || payload?.ok === false) {
    const status = response.status >= 400 && response.status < 500 ? response.status : 502
    return c.json(
      fail('WECHAT_CACHE_PURGE_FAILED', '清理本机微信解密缓存失败，请稍后重试'),
      status as 200,
    )
  }
  const deleted = typeof payload?.data?.deleted === 'number' ? payload.data.deleted : 0
  return c.json(ok({ deleted }))
})

wechatRoutes.all('*', (c) =>
  c.json(
    fail(
      'WECHAT_ENGINE_DIRECT_ONLY',
      '微信读取已改为浏览器直连本机助手，请先在网页中完成本机助手配对',
    ),
    410,
  ),
)
