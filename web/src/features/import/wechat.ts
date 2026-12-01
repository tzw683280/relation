import { localRequest } from '@/lib/local-assistant/client'
import {
  kindFromWechatType,
  type NormalizedMessage,
} from './types'

export interface WechatStatus {
  installPath: string | null
  xwechatRoot: string | null
  loggedInWxids: string[]
  runningProcesses: Array<{ pid: number; memMb: number }>
  accounts: Array<{ wxid: string; dirName: string; dbStorage: string }>
  engineVersion?: string
  python?: string
}

export interface WechatConnectResult {
  wxid: string
  cacheDir: string
  cached: boolean
  decrypted?: number
  failed?: Array<{ db: string; reason: string }>
  messageDbs: number
  elapsedMs?: number
}

export interface WechatSession {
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
  return localRequest<WechatStatus>('/wechat/status', { token })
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

export async function listWechatSessions(token: string): Promise<WechatSession[]> {
  const data = await localRequest<{ sessions: WechatSession[] }>('/wechat/sessions', { token })
  // 助手已在读取阶段过滤；这里再兜底一次，避免旧缓存或旧助手把非好友会话带进界面。
  return data.sessions.filter(
    (session) => session.kind === 'friend' || session.kind === 'group',
  )
}

export async function fetchWechatMessages(
  token: string,
  params: { session: string; start?: number; end?: number; limit?: number; offset?: number },
): Promise<{ items: WechatMessage[]; total: number; displayName: string; isGroup: boolean }> {
  const search = new URLSearchParams({ session: params.session })
  if (params.start !== undefined) search.set('start', String(params.start))
  if (params.end !== undefined) search.set('end', String(params.end))
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  if (params.offset !== undefined) search.set('offset', String(params.offset))
  return localRequest(`/wechat/messages?${search.toString()}`, { token })
}

/** 引擎消息 → 统一结构。非文本消息不填正文，只在 metadata 里保留原始载荷片段。 */
export function toNormalizedMessage(message: WechatMessage, fallbackSender: string): NormalizedMessage {
  const kind = kindFromWechatType(message.type)
  return {
    externalId: message.serverId || `local-${message.localId}`,
    senderId: message.senderWxid,
    senderName: message.senderName || fallbackSender,
    senderIsSelf: message.senderIsSelf,
    kind,
    content: kind === 'text' ? message.text : '',
    timestamp: message.timestamp * 1000,
    metadata: {
      localType: message.type,
      typeName: message.typeName,
      localId: message.localId,
      ...(message.rawContent ? { raw: message.rawContent.slice(0, 400) } : {}),
    },
  }
}
