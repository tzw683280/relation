import { create } from 'zustand'

import { logger } from '@/lib/logging/logger'
import {
  activeWechatAccounts,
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
 * - 完整 wxid 仅用于内部隔离与缓存键，界面仅展示尾号。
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
  /** 内部微信账号标识，禁止在界面显示完整值。 */
  account: string | null
  liveAccount: string | null
  /** 仅在多个活动账号时，由用户明确选定。本次连接有效，不写入缓存。 */
  selectedAccount: string | null
  accounts: string[]
  sessions: WechatSession[]
  syncedAt: number | null
  errorMessage: string | null
  /** 面向用户的提示（微信未登录、账号切换、缓存失效等）。 */
  notice: string | null
  check: (token: string) => Promise<void>
  connect: (token: string, options?: { force?: boolean; wxid?: string }) => Promise<void>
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

function unavailable(status: WechatStatus) {
  if (!status.runningProcesses.length) return '微信未运行，请打开微信并登录。'
  if (!status.activeWxids) return '当前助手无法核实活动账号，请更新本机助手后重试。'
  if (activeWechatAccounts(status).length > 1) return '检测到多个活动账号，请选择要连接的微信账号。'
  return '暂时无法确认活动账号，请在微信中完成登录，稍后重新连接。'
}

const emptySession = {
  account: null,
  selectedAccount: null,
  sessions: [],
  syncedAt: null,
  partial: false,
}
let revision = 0
export const useWechatStore = create<WechatState>((set, get) => ({
  status: 'idle',
  installed: null,
  running: null,
  ...emptySession,
  liveAccount: null,
  accounts: [],
  errorMessage: null,
  notice: null,

  // 缓存只在本次重新核对账号后恢复，不能先展示上个账号的会话。
  check: async (token) => {
    if (get().status === 'checking') return
    const request = ++revision
    set({ status: 'checking', errorMessage: null })
    try {
      const status = await getWechatStatus(token)
      if (request !== revision) return
      const liveAccount = resolveCurrentWechatAccount(status)
      const cache = readCache()
      const previous = get().account ?? cache.current
      const active = activeWechatAccounts(status)
      const selected = get().selectedAccount
      const account = liveAccount ?? (selected && active.includes(selected) ? selected : null)
      const entry = account && account === cache.current ? cache.accounts[account] : undefined
      const switched = Boolean(previous && account && previous !== account)
      const same = account && account === get().account
      const cached = entry && entry.account === account ? entry : null
      if (!account || switched) clearCurrent()
      const session = same
        ? { account, sessions: get().sessions, syncedAt: get().syncedAt, partial: get().partial }
        : cached
          ? {
              account,
              sessions: cached.sessions.filter((s) => s.kind === 'friend' || s.kind === 'group'),
              syncedAt: cached.syncedAt,
              partial: cached.partial,
            }
          : emptySession
      set({
        ...session,
        selectedAccount: liveAccount ? null : session.account,
        installed: Boolean(status.installPath),
        running: status.runningProcesses.length > 0,
        liveAccount,
        accounts: active,
        status: session.account ? 'connected' : 'idle',
        notice: !account
          ? unavailable(status)
          : switched
            ? '微信账号已切换，已断开旧连接。请连接新账号读取会话。'
            : session.partial
              ? '上次会话读取不完整，请刷新后核对。'
              : null,
      })
    } catch (error) {
      if (request !== revision) return
      set({
        ...emptySession,
        liveAccount: null,
        accounts: [],
        notice: null,
        status: 'error',
        errorMessage: error instanceof Error ? error.message : '无法检测微信状态',
      })
    }
  },

  connect: async (token, options) => {
    const request = ++revision
    set({ status: 'checking', errorMessage: null, notice: null, liveAccount: null, accounts: [] })
    try {
      const live = await getWechatStatus(token)
      if (request !== revision) return
      const previous = get().account
      const current = resolveCurrentWechatAccount(live)
      const active = activeWechatAccounts(live)
      const target = options?.wxid ?? current ?? get().selectedAccount
      set({
        running: !!live.runningProcesses.length,
        installed: !!live.installPath,
        liveAccount: current,
        accounts: active,
      })
      if (!target || !active.includes(target))
        throw new Error(options?.wxid ? '所选账号已不再活动，请重新连接。' : unavailable(live))
      if (previous !== target) {
        clearCurrent()
        set(emptySession)
      }
      const result = await connectWechat(token, { ...options, wxid: target })
      if (request !== revision) return
      if (result.wxid !== target || !live.accounts.some((a) => a.wxid === result.wxid))
        throw new Error('微信来源账号变化，请重新连接。')
      let partial = result.partial || Boolean(result.failed?.length)
      const sessions = await listWechatSessions(token, result.wxid, () => {
        partial = true
      })
      if (request !== revision) return
      const confirmed = await getWechatStatus(token)
      if (request !== revision) return
      if (
        !activeWechatAccounts(confirmed).includes(target) ||
        (current === target && resolveCurrentWechatAccount(confirmed) !== target)
      )
        throw new Error('读取期间微信账号发生变化，请重新连接。')
      const same =
        previous === result.wxid && JSON.stringify(get().sessions) === JSON.stringify(sessions)
      if (!partial) {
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
      }
      if (request !== revision) return
      const syncedAt = saveSessions(result.wxid, sessions, !!partial)
      set({
        status: 'connected',
        installed: true,
        running: true,
        account: result.wxid,
        selectedAccount: resolveCurrentWechatAccount(confirmed) ? null : target,
        liveAccount: resolveCurrentWechatAccount(confirmed),
        accounts: activeWechatAccounts(confirmed),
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
      clearCurrent()
      set({
        ...emptySession,
        liveAccount: null,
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
      ...emptySession,
      liveAccount: null,
      accounts: [],
      errorMessage: null,
      notice: '已断开微信连接。切换微信账号后，点击连接并读取会话。',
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
