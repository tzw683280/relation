import { create } from 'zustand'

import { logger } from '@/lib/logging/logger'
import {
  connectWechat,
  getWechatStatus,
  listWechatSessions,
  resolveCurrentWechatAccount,
  type WechatSession,
  type WechatStatus,
} from '@/features/import/wechat'
import { markSourcePresence, wechatPresentKeys } from '@/features/contacts/source-presence'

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
  partial?: boolean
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
  partial?: boolean
  status: WechatConnectionStatus
  installed: boolean | null
  running: boolean | null
  /** 内部微信账号标识，仅用于缓存隔离，不渲染到界面。 */
  account: string | null
  liveAccount: string | null
  accounts: Array<{ wxid: string; loggedIn: boolean; current: boolean }>
  sessions: WechatSession[]
  syncedAt: number | null
  errorMessage: string | null
  /** 面向用户的提示（微信未登录、账号切换、缓存失效等）。 */
  notice: string | null
  restore: () => void
  check: (token: string) => Promise<void>
  connect: (token: string, options?: { force?: boolean; wxid?: string }) => Promise<void>
  refreshSessions: (token: string) => Promise<void>
  disconnect: () => void
}

function accountChoices(status: WechatStatus, current: string | null) {
  const logged = new Set(status.loggedInWxids)
  return status.accounts.map((item) => ({
    wxid: item.wxid,
    loggedIn: logged.has(item.wxid),
    current: item.wxid === current,
  }))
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

function saveSessions(account: string, sessions: WechatSession[], partial: boolean): number {
  const file = readCache()
  const syncedAt = Date.now()
  const allowed = sessions.filter(
    (session) => session.kind === 'friend' || session.kind === 'group',
  )
  file.current = account
  file.accounts[account] = { account, sessions: allowed, syncedAt, partial }
  writeCache(file)
  return syncedAt
}

function clearCurrent(): void {
  const file = readCache()
  file.current = null
  writeCache(file)
}

let revision = 0
export const useWechatStore = create<WechatState>((set, get) => ({
  status: 'idle',
  installed: null,
  running: null,
  account: null,
  liveAccount: null,
  accounts: [],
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
      partial: entry.partial,
      errorMessage: null,
      notice: entry.partial ? '上次会话读取不完整，请刷新后核对。' : null,
    })
  },

  check: async (token) => {
    const request = ++revision
    set({ status: 'checking', errorMessage: null })
    try {
      const status = await getWechatStatus(token)
      if (request !== revision) return
      const account = resolveCurrentWechatAccount(status)
      const previous = get().account
      const switched = Boolean(previous && account && account !== previous)
      set({
        installed: Boolean(status.installPath),
        running: status.runningProcesses.length > 0,
        liveAccount: account,
        accounts: accountChoices(status, account),
        account: account ?? previous,
        sessions: switched ? [] : previous === account ? get().sessions : [],
        status: !switched && previous === account && get().sessions.length > 0 ? 'connected' : 'idle',
        notice: !account
          ? '未检测到已登录的微信，请先在微信中登录后重试。'
          : switched
            ? '检测到微信账号已变化，请重新连接以读取当前账号的会话。'
            : get().notice,
      })
    } catch (error) {
      if (request !== revision) return
      set({
        status: 'error',
        errorMessage: error instanceof Error ? error.message : '无法检测微信状态',
      })
    }
  },

  connect: async (token, options) => {
    const request = ++revision
    set({ status: 'checking', errorMessage: null, notice: null })
    try {
      const live = await getWechatStatus(token)
      if (request !== revision) return
      if (!live.runningProcesses.length) {
        set({ running: false })
        throw new Error('微信未运行，请先启动并登录微信后重试。')
      }
      const target = options?.wxid ?? resolveCurrentWechatAccount(live)
      if (!target) throw new Error('未检测到可读取的微信账号，请先在微信中登录后重试。')
      if (options?.wxid && !live.accounts.some((item) => item.wxid === options.wxid))
        throw new Error('所选微信账号不在本机数据目录中，请重新检测。')
      const result = await connectWechat(token, { ...options, wxid: target })
      if (request !== revision) return
      if (result.wxid !== target || !live.accounts.some((a) => a.wxid === result.wxid))
        throw new Error('微信来源账号变化，请重新连接。')
      let partial = result.partial || Boolean(result.failed?.length)
      const sessions = await listWechatSessions(token, result.wxid, () => {
        partial = true
      })
      if (request !== revision) return
      const previous = get().account
      const same =
        previous === result.wxid && JSON.stringify(get().sessions) === JSON.stringify(sessions)
      const syncedAt = saveSessions(result.wxid, sessions, !!partial)
      try {
        await markSourcePresence(
          token,
          'wechat',
          result.wxid,
          wechatPresentKeys(
            result.wxid,
            sessions.map((session) => session.username),
          ),
        )
      } catch {
        // 标记失败不影响本次读取；联系人页刷新时会再核对。
      }
      set({
        status: 'connected',
        installed: true,
        running: true,
        account: result.wxid,
        liveAccount: resolveCurrentWechatAccount(live),
        accounts: accountChoices(live, resolveCurrentWechatAccount(live)),
        partial: !!partial,
        sessions,
        syncedAt,
        errorMessage: null,
        notice: partial
          ? '部分数据库未能读取，当前会话和消息可能不完整，请重试。'
          : previous && previous !== result.wxid
            ? '账号已切换，已重新读取当前账号的会话。'
            : same
              ? '会话没有变化'
              : `已读取 ${sessions.length} 个会话`,
      })
      logger.info('wechat_sessions_loaded', { count: sessions.length })
    } catch (error) {
      if (request !== revision) return
      set({
        status: 'error',
        errorMessage: error instanceof Error ? error.message : '读取微信会话失败',
      })
      throw error
    }
  },

  /** 仅用户主动刷新时才重新读取会话，不做自动轮询。 */
  refreshSessions: async (token) => {
    if (get().status === 'checking') throw new Error('正在读取微信，请稍候')
    await get().connect(token, { force: false })
  },

  disconnect: () => {
    revision++
    clearCurrent()
    set({
      status: 'idle',
      installed: get().installed,
      running: get().running,
      account: null,
      liveAccount: get().liveAccount,
      accounts: get().accounts,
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
