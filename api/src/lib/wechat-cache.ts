import { config } from '../config.js'
import { logger } from './logger.js'

/**
 * 清理微信解密缓存。
 *
 * 解密副本由本机助手（Python）管理，API 只做受控转发：
 * - 仅本地模式、且引擎地址为本机回环时开放；
 * - 使用本机访问令牌调用 Bridge，不把令牌写入 URL 或日志；
 * - 返回删除数量，不返回账号、路径或聊天内容。
 */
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

export interface WechatCachePurgeResult {
  deleted: number
  skipped: boolean
}

/** 清理全部微信解密缓存（删除账号或删除全部数据时使用）。 */
export async function purgeWechatDecryptedCache(
  account?: string,
): Promise<WechatCachePurgeResult> {
  // 测试环境不连接本机助手，也不产生待清理任务。
  if (process.env.NODE_ENV === 'test') return { deleted: 0, skipped: true }
  if (!config.localMode || !isLoopbackEngine(config.wechatEngineUrl)) {
    return { deleted: 0, skipped: true }
  }
  try {
    const response = await fetch(`${config.wechatEngineUrl}/wechat/cache/purge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.localApiToken}`,
      },
      body: JSON.stringify(account ? { account } : {}),
      signal: AbortSignal.timeout(90_000),
    })
    if (!response.ok) throw new Error(`bridge_${response.status}`)
    const payload = (await response.json()) as {
      ok?: boolean
      data?: { deleted?: number }
    }
    if (payload.ok !== true) throw new Error('bridge_rejected')
    return { deleted: Number(payload.data?.deleted) || 0, skipped: false }
  } catch {
    logger.warn('wechat_cache_purge_failed')
    throw new Error('微信解密缓存清理失败')
  }
}
