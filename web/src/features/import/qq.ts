import { z } from 'zod'

import { apiRequest } from '@/lib/api-client'
import { assistantBaseUrl } from '@/lib/local-assistant/client'

const statusSchema = z
  .object({
    client: z.enum(['verified', 'not-running', 'unverified', 'unavailable', 'unsupported']),
    databaseCandidate: z.boolean().nullable(),
    login: z.string(),
    code: z.string().optional(),
    account: z
      .object({
        uin: z.string(),
        // 本机助手不再下发数据目录与数据库体积，避免完整账号标识外泄。
        dataDir: z.string().optional(),
        dbSize: z.number().optional(),
        walSize: z.number().optional(),
      })
      .nullable(),
    keyCached: z.boolean().optional(),
  })
  .passthrough()

const statusResponseSchema = z.object({ ok: z.literal(true), data: statusSchema })

export type QqClientStatus = z.infer<typeof statusSchema>

function ensureLocalHost(): void {
  const { protocol, hostname, origin } = window.location
  const dev =
    import.meta.env.DEV && import.meta.env.MODE === 'codex' && origin === 'http://localhost:5180'
  if (!dev && (protocol !== 'http:' || hostname !== '127.0.0.1')) {
    throw new Error('QQ_LOCAL_ONLY · QQ 读取仅限本机 Relation 页面。')
  }
}

const diagnostics: Record<string, string> = {
  QQ_NOT_RUNNING: '请先启动官方 QQ。',
  QQ_NOT_LOGGED_IN: '请先在官方 QQ 登录。',
  QQ_ACCOUNT_NOT_DETECTED:
    '无法唯一确认正在使用的账号，请确认 QQ 已登录且只打开一个账号，再重新检测。',
  QQ_DATA_DIRECTORY_NOT_FOUND: '未在支持的位置找到 QQNT 消息库，请确认本机 QQ 已完成初始化。',
  QQ_DATABASE_UNAVAILABLE: '本机数据库无法读取，请检查文件权限、可用空间和 QQNT 版本。',
  QQ_MESSAGE_STATS_FAILED: '无法查询 QQ 消息统计，请检查本机数据库和客户端版本。',
  QQ_DATABASE_AUTH_UNAVAILABLE: '无法确认数据库读取授权，请检查登录状态和 QQNT 版本。',
  QQ_DATABASE_DECRYPT_FAILED: '数据库解密或格式验证失败，请检查 QQNT 版本。',
  QQ_SQLCIPHER_UNAVAILABLE: '本机助手缺少数据库读取组件。',
  QQ_CONNECTOR_NOT_READY: 'QQ 读取组件未就绪，请检查本机助手和运行环境。',
}

export function qqDiagnostic(code?: string): string {
  const key = code && Object.hasOwn(diagnostics, code) ? code : 'QQ_CONNECTOR_NOT_READY'
  return `${key} · ${diagnostics[key]}`
}

async function qqResponse(response: Response) {
  if (response.status === 401) throw new Error('本机 API 授权失效，请刷新 Relation 后重新检测。')
  if (response.status === 403) throw new Error('本机助手拒绝了当前页面来源，请检查本地连接配置。')
  if (response.status === 404) throw new Error('当前本机助手缺少 QQ 接口，请检查助手版本。')
  const raw: unknown = await response.json().catch(() => null)
  const envelope = z
    .object({ ok: z.boolean(), error: z.object({ message: z.string().optional() }).optional() })
    .safeParse(raw)
  if (!response.ok || envelope.data?.ok !== true) {
    throw new Error(qqDiagnostic(envelope.data?.error?.message))
  }
  return raw
}

export async function detectQqClient(token: string, signal: AbortSignal): Promise<QqClientStatus> {
  ensureLocalHost()
  const response = await fetch(`${assistantBaseUrl()}/qq/status`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    redirect: 'error',
  })
  const result = statusResponseSchema.safeParse(await qqResponse(response))
  if (!result.success) throw new Error('本机助手返回了无法识别的 QQ 状态。')
  return result.data.data
}

const sessionSchema = z
  .object({
    id: z.string(),
    externalId: z.string(),
    contactExternalId: z.string(),
    kind: z.enum(['friend', 'group']),
    displayName: z.string(),
    avatarUrl: z.string().nullable().optional(),
    peerUin: z.string().optional(),
    groupId: z.string().optional(),
    memberCount: z.number().optional(),
    messageCount: z.number(),
    lastMessageAt: z.string().nullable().optional(),
  })
  .passthrough()

const sessionsResponseSchema = z
  .object({
    ok: z.literal(true),
    data: z
      .object({
        // 隐私保护：数据目录不再下发，仅保留账号 UIN 用于账号隔离。
        account: z.object({ uin: z.string(), dataDir: z.string().optional() }),
        sessions: z.array(sessionSchema),
        counts: z.record(z.string(), z.number()),
        range: z
          .object({
            start: z.string().nullable().optional(),
            end: z.string().nullable().optional(),
          })
          .optional(),
      })
      .passthrough(),
  })
  .passthrough()

export type QqSession = z.infer<typeof sessionSchema>

export interface QqSessions {
  account: { uin: string; dataDir?: string }
  sessions: QqSession[]
  counts: Record<string, number>
  range?: { start?: string | null; end?: string | null }
}

/** 读取真实好友/群会话列表及消息统计；不读取消息正文。 */
export async function listQqSessions(
  token: string,
  signal: AbortSignal,
  options: { account?: string } = {},
): Promise<QqSessions> {
  ensureLocalHost()
  const search = options.account ? `?account=${encodeURIComponent(options.account)}` : ''
  const response = await fetch(`${assistantBaseUrl()}/qq/sessions${search}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
    redirect: 'error',
  })
  const result = sessionsResponseSchema.safeParse(await qqResponse(response))
  if (!result.success) throw new Error('本机助手返回了无法识别的 QQ 会话列表。')
  if (options.account && result.data.data.account.uin !== options.account) {
    throw new Error(qqDiagnostic('QQ_ACCOUNT_NOT_DETECTED'))
  }
  return result.data.data
}

const legacyQqAssetUrl = /^\/api\/v1\/qq-assets\/([1-9]\d{4,19})\/([A-Za-z0-9._-]+)$/

interface SignedAvatarItem {
  uin: string
  file: string
  url: string | null
}

function legacyAvatarRef(url: string | null | undefined): { uin: string; file: string } | null {
  if (!url) return null
  // 兼容本机助手返回的相对地址与带 host 的绝对地址。
  const index = url.indexOf('/api/v1/qq-assets/')
  if (index < 0) return null
  const match = legacyQqAssetUrl.exec(url.slice(index))
  if (!match?.[1] || !match[2]) return null
  return { uin: match[1], file: match[2] }
}

/**
 * 把本机助手返回的旧头像地址批量换成不透明令牌地址。
 *
 * 旧地址含完整 QQ 号，不能直接放进页面；签名失败时隐藏旧地址而不是回退，
 * 由界面显示中性占位头像。
 */
export async function signQqAvatarUrls(token: string, sessions: QqSession[]): Promise<QqSession[]> {
  const refs = new Map<string, { uin: string; file: string }>()
  for (const session of sessions) {
    const ref = legacyAvatarRef(session.avatarUrl)
    if (ref) refs.set(`${ref.uin}/${ref.file}`, ref)
  }
  if (refs.size === 0) return sessions
  try {
    const result = await apiRequest<{ items?: SignedAvatarItem[] }>('/api/v1/qq-avatars/sign', {
      method: 'POST',
      token,
      body: { items: [...refs.values()] },
    })
    const signed = new Map(
      (result.items ?? []).map((item) => [`${item.uin}/${item.file}`, item.url]),
    )
    return sessions.map((session) => {
      const ref = legacyAvatarRef(session.avatarUrl)
      if (!ref) return session
      return { ...session, avatarUrl: signed.get(`${ref.uin}/${ref.file}`) ?? null }
    })
  } catch {
    return sessions.map((session) =>
      legacyAvatarRef(session.avatarUrl) ? { ...session, avatarUrl: null } : session,
    )
  }
}

const payloadSchema = z
  .object({
    account: z.object({ uin: z.string(), dataDir: z.string().optional() }),
    contacts: z.array(z.record(z.string(), z.unknown())),
    conversations: z.array(z.record(z.string(), z.unknown())),
    messages: z.array(z.record(z.string(), z.unknown())),
    counts: z.record(z.string(), z.number()).optional(),
  })
  .passthrough()

const payloadResponseSchema = z.object({ ok: z.literal(true), data: payloadSchema })

export type QqPayload = z.infer<typeof payloadSchema>

export interface QqCursor {
  afterTs?: number
  afterId?: string | number
}

export interface QqReadOptions {
  account: string
  /** 只读取选中的会话；不传表示读取全部。 */
  sessions?: Array<string | ({ externalId: string } & QqCursor)>
  /** ISO 时间；真正作用于 QQ 消息查询。 */
  start?: string
  end?: string
  limit?: number
}

export async function readQqPayload(
  token: string,
  signal: AbortSignal,
  options: QqReadOptions,
): Promise<QqPayload> {
  ensureLocalHost()
  const body: Record<string, unknown> = { account: options.account, limit: options.limit ?? 50000 }
  if (options.sessions && options.sessions.length > 0) body.sessions = options.sessions
  if (options.start) body.start = options.start
  if (options.end) body.end = options.end
  const response = await fetch(`${assistantBaseUrl()}/qq/payload`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
    redirect: 'error',
  })
  const result = payloadResponseSchema.safeParse(await qqResponse(response))
  if (!result.success) throw new Error('本机助手返回了无法识别的 QQ 数据。')
  if (result.data.data.account.uin !== options.account)
    throw new Error(qqDiagnostic('QQ_ACCOUNT_NOT_DETECTED'))
  return result.data.data
}

export interface QqImportResult {
  accountUin: string
  contacts: { received: number; imported: number; existing: number }
  conversations: {
    received: number
    imported: number
    existing: number
    items?: Array<{ id: string; contactId: string }>
  }
  messages: { received: number; imported: number; duplicates: number; failed: number }
}

export async function importQqPayload(token: string, payload: QqPayload): Promise<QqImportResult> {
  return apiRequest<QqImportResult>('/api/v1/qq/import', {
    method: 'POST',
    token,
    body: {
      accountUin: payload.account.uin,
      contacts: payload.contacts,
      conversations: payload.conversations,
      messages: payload.messages,
    },
  })
}
