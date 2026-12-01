import { create } from 'zustand'

import { logger } from '@/lib/logging/logger'
import {
  connectWechat,
  getWechatStatus,
  listWechatSessions,
  type WechatSession,
} from '@/features/import/wechat'

/**
 * 微信读取结果的跨页面共享状态。
 *
 * - 只在应用级保存一次，离开导入页再返回不需要重新读取/解密；
 * - 会话列表按微信账号隔离缓存在本机，刷新页面后可恢复；
 * - wxid 仅用于内部隔离与缓存键，不在普通界面展示。
 */

// v2：只缓存白名单内的好友私聊与微信群聊，旧的 v1 缓存（可能含公众号等）不再读取。
const CACHE_KEY = 'relation.wechat.cache.v2'
const LEGACY_CACHE_KEY = 'relation.wechat.cache.v1'

interface CacheEntry {
  account: string
  sessions: WechatSession[]
  syncedAt: number
}

interface CacheFile {
  current: string | null
  accounts: Record<string, CacheEntry>
}

export type WechatConnectionStatus = 'idle' | 'checking' | 'connected' | 'error'

interface WechatState {
  status: WechatConnectionStatus
  installed: boolean | null
  running: boolean | null
  /** 内部微信账号标识，仅用于缓存隔离，不渲染到界面。 */
  account: string | null
  sessions: WechatSession[]
  syncedAt: number | null
  errorMessage: string | null
  /** 面向用户的提示（微信未登录、账号切换、缓存失效等）。 */
  notice: string | null
  restore: () => void
  check: (token: string) => Promise<void>
  connect: (token: string, options?: { force?: boolean }) => Promise<void>
  refreshSessions: (token: string) => Promise<void>
  disconnect: () => void
}

function readCache(): CacheFile {
  try {
    // 旧版本缓存里可能有公众号/系统账号会话，直接丢弃，避免残留与恢复。
    localStorage.removeItem(LEGACY_CACHE_KEY)
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return { current: null, accounts: {} }
    const parsed = JSON.parse(raw) as CacheFile
    if (!parsed || typeof parsed !== 'object') return { current: null, accounts: {} }
    return { current: parsed.current ?? null, accounts: parsed.accounts ?? {} }
  } catch {
    return { current: null, accounts: {} }
  }
}

function writeCache(file: CacheFile): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(file))
  } catch {
    // 隐私模式下无法持久化，只影响刷新后恢复。
  }
}

function saveSessions(account: string, sessions: WechatSession[]): number {
  const file = readCache()
  const syncedAt = Date.now()
  const allowed = sessions.filter(
    (session) => session.kind === 'friend' || session.kind === 'group',
  )
  file.current = account
  file.accounts[account] = { account, sessions: allowed, syncedAt }
  writeCache(file)
  return syncedAt
}

function clearCurrent(): void {
  const file = readCache()
  file.current = null
  writeCache(file)
}

export const useWechatStore = create<WechatState>((set, get) => ({
  status: 'idle',
  installed: null,
  running: null,
  account: null,
  sessions: [],
  syncedAt: null,
  errorMessage: null,
  notice: null,

  /** 页面加载时恢复上次成功读取的会话（按账号隔离）。 */
  restore: () => {
    if (get().status === 'connected') return
    const file = readCache()
    if (!file.current) return
    const entry = file.accounts[file.current]
    const sessions = (entry?.sessions ?? []).filter(
      (session) => session.kind === 'friend' || session.kind === 'group',
    )
    if (!entry || sessions.length === 0) {
      set({ notice: '本机会话缓存已失效，请重新读取微信会话。' })
      return
    }
    set({
      status: 'connected',
      account: entry.account,
      sessions,
      syncedAt: entry.syncedAt,
      errorMessage: null,
      notice: null,
    })
  },

  check: async (token) => {
    set({ status: 'checking', errorMessage: null })
    try {
      const status = await getWechatStatus(token)
      const account = status.accounts[0]?.wxid ?? status.loggedInWxids[0] ?? null
      const previous = get().account
      set({
        installed: Boolean(status.installPath),
        running: status.runningProcesses.length > 0,
        account,
        status: get().sessions.length > 0 ? 'connected' : 'idle',
        notice: !account
          ? '未检测到已登录的微信，请先在微信中登录后重试。'
          : previous && account !== previous
            ? '检测到微信账号已变化，请重新连接以读取当前账号的会话。'
            : get().notice,
      })
    } catch (error) {
      set({
        status: 'error',
        errorMessage: error instanceof Error ? error.message : '无法检测微信状态',
      })
    }
  },

  connect: async (token, options) => {
    set({ status: 'checking', errorMessage: null, notice: null })
    try {
      const result = await connectWechat(token, options)
      const sessions = await listWechatSessions(token)
      const syncedAt = saveSessions(result.wxid, sessions)
      set({
        status: 'connected',
        installed: true,
        running: true,
        account: result.wxid,
        sessions,
        syncedAt,
        errorMessage: null,
        notice: null,
      })
      logger.info('wechat_sessions_loaded', { count: sessions.length })
    } catch (error) {
      set({
        status: 'error',
        errorMessage: error instanceof Error ? error.message : '读取微信会话失败',
      })
      throw error
    }
  },

  /** 仅用户主动刷新时才重新读取会话，不做自动轮询。 */
  refreshSessions: async (token) => {
    try {
      const previous = get().account
      // connect 在缓存新鲜时直接复用，微信写入新消息时才会重新解密；
      // 这样“刷新会话”能拿到最新列表，又不会在进入页面时自动重复解密。
      const result = await connectWechat(token)
      const sessions = await listWechatSessions(token)
      const syncedAt = saveSessions(result.wxid, sessions)
      set({
        sessions,
        syncedAt,
        account: result.wxid,
        installed: true,
        running: true,
        status: 'connected',
        errorMessage: null,
        notice:
          previous && result.wxid !== previous
            ? '检测到微信账号已变化，已切换为当前账号的会话列表。'
            : null,
      })
    } catch (error) {
      set({ errorMessage: error instanceof Error ? error.message : '刷新会话失败' })
      throw error
    }
  },

  disconnect: () => {
    clearCurrent()
    set({
      status: 'idle',
      installed: get().installed,
      running: get().running,
      account: null,
      sessions: [],
      syncedAt: null,
      errorMessage: null,
      notice: null,
    })
  },
}))

/** 测试用：清空缓存。 */
export function clearWechatCacheForTests(): void {
  try {
    localStorage.removeItem(CACHE_KEY)
  } catch {
    // ignore
  }
}
