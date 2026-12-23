import { localRequest } from '@/lib/local-assistant/client'
import { kindFromWechatType, type NormalizedMessage } from './types'

export interface WechatStatus {
  installPath: string | null
  xwechatRoot: string | null
  loggedInWxids: string[]
  currentWxid?: string | null
  runningProcesses: Array<{ pid: number; memMb: number }>
  accounts: Array<{ wxid: string; dirName: string; dbStorage: string; updatedAt?: number }>
  engineVersion?: string
  python?: string
}

/** 当前应读取的微信账号：优先引擎判定的登录账号，其次最近写入的本机目录。 */
export function resolveCurrentWechatAccount(status: WechatStatus): string | null {
  if (!status.runningProcesses.length) return null
  if (status.currentWxid && status.accounts.some((item) => item.wxid === status.currentWxid))
    return status.currentWxid
  const logged = new Set(status.loggedInWxids)
  const loggedAccounts = status.accounts.filter((item) => logged.has(item.wxid))
  const pool = (loggedAccounts.length ? loggedAccounts : status.accounts)
    .slice()
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return pool[0]?.wxid ?? null
}

export interface WechatConnectResult {
  wxid: string
  cacheDir: string
  partial?: boolean
  cached: boolean
  decrypted?: number
  failed?: Array<{ db: string; reason: string }>
  messageDbs: number
  elapsedMs?: number
}

export interface WechatSession {
  cleared?: string[]
  remark?: string | null
  username: string
  displayName: string
  /** 引擎按白名单判定的会话类型：friend（好友私聊）/ group（微信群聊）。 */
  kind: 'friend' | 'group'
  isGroup: boolean
  hasMessages: boolean
  summary: string
  lastTime: number
  /** 真实头像地址（微信 CDN）；为空时界面回退到统一占位图标。 */
  avatarUrl?: string
}

export interface WechatMessage {
  shard?: number
  parsedKind?: string
  quote?: NormalizedMessage['quote']
  replyId?: string
  localId: number
  serverId: string | null
  type: number
  typeName: string
  time: string
  timestamp: number
  senderIsSelf: boolean
  senderWxid: string | null
  senderName: string | null
  text: string
  rawContent: string
}

export function getWechatStatus(token: string): Promise<WechatStatus> {
  return localRequest<WechatStatus>('/engine/status', { token })
}

export function connectWechat(
  token: string,
  options: { wxid?: string; force?: boolean } = {},
): Promise<WechatConnectResult> {
  return localRequest<WechatConnectResult>('/wechat/connect', {
    method: 'POST',
    token,
    body: options,
  })
}

export async function listWechatSessions(
  token: string,
  account?: string,
  onPartial?: () => void,
): Promise<WechatSession[]> {
  const data = await localRequest<{ sessions: WechatSession[]; wxid: string; partial?: boolean }>(
    '/wechat/sessions' + (account ? '?wxid=' + encodeURIComponent(account) : ''),
    { token },
  )
  if (account && data.wxid !== account) throw new Error('微信账号发生变化，请重新连接')
  if (data.partial) onPartial?.()
  // 助手已在读取阶段过滤；这里再兜底一次，避免旧缓存或旧助手把非好友会话带进界面。
  return data.sessions.filter((session) => session.kind === 'friend' || session.kind === 'group')
}

export async function fetchWechatMessages(
  token: string,
  params: {
    wxid?: string
    session: string
    start?: number
    end?: number
    limit?: number
    offset?: number
  },
): Promise<{
  partial?: boolean
  scanned?: number
  errors?: number
  wxid?: string
  snapshot?: string
  items: WechatMessage[]
  total: number
  displayName: string
  isGroup: boolean
}> {
  const search = new URLSearchParams({ session: params.session })
  if (params.wxid) search.set('wxid', params.wxid)
  if (params.start !== undefined) search.set('start', String(params.start))
  if (params.end !== undefined) search.set('end', String(params.end))
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  if (params.offset !== undefined) search.set('offset', String(params.offset))
  return localRequest(`/wechat/messages?${search.toString()}`, { token })
}

/** 引擎消息 → 统一结构。非文本消息不填正文，只在 metadata 里保留原始载荷片段。 */
export function toNormalizedMessage(
  message: WechatMessage,
  fallbackSender: string,
): NormalizedMessage {
  const kind =
    message.parsedKind === 'quote' || message.parsedKind === 'text'
      ? 'text'
      : message.parsedKind === 'system'
        ? 'system'
        : kindFromWechatType(message.type)
  return {
    externalId:
      message.serverId && message.serverId !== '0'
        ? message.serverId
        : `local-${message.localId}${message.shard ? '-' + message.shard : ''}`,
    senderId: message.senderWxid,
    senderName: message.senderName || fallbackSender,
    senderIsSelf: message.senderIsSelf,
    kind,
    content: kind === 'text' || kind === 'system' ? message.text : '',
    quote: message.quote,
    timestamp: message.timestamp * 1000,
    metadata: {
      sourceReplyId: message.replyId,
      localType: message.type,
      typeName: message.typeName,
      localId: message.localId,
      ...(message.rawContent ? { raw: message.rawContent.slice(0, 400) } : {}),
    },
  }
}
