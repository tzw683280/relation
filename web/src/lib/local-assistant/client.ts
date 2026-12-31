import { apiRequest } from '@/lib/api-client'
import { AppError, errorCodes } from '@/lib/errors'

/**
 * 本机助手直连客户端。
 *
 * - 浏览器只与本机回环端口通信，云端 API 不再访问用户的 127.0.0.1；
 * - 本机长期绑定由助手保存在 Windows Credential Manager，浏览器拿不到；
 * - 浏览器每次登录后换取短期本机会话，只保存在内存，不写入 localStorage；
 * - 本机助手未启动或未配对时，调用方收到明确错误码，页面不应崩溃。
 */

/**
 * 本机助手的实际地址。Launcher 在页面加载前注入 window.__RELATION_ENGINE_URL__，
 * 以便端口冲突后自动切换时前端仍能找到 Bridge；未注入时回退默认端口。
 */
export function assistantBaseUrl(): string {
  if (typeof window !== 'undefined') {
    const injected = window.__RELATION_ENGINE_URL__
    if (
      typeof injected === 'string' &&
      /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(injected)
    ) {
      return injected.replace(/\/$/, '')
    }
  }
  return 'http://127.0.0.1:47653'
}
const SESSION_HEADER = 'x-relation-session'
const HEALTH_TIMEOUT_MS = 3_000
const ATTACH_TIMEOUT_MS = 8_000
const PAIR_TIMEOUT_MS = 20_000
const REQUEST_TIMEOUT_MS = 30_000

export interface AssistantAccount {
  id: string
  email: string
}

export interface AssistantStatus {
  reachable: boolean
  paired: boolean
  accountEmail: string | null
  engineVersion: string | null
  credentialStore: 'available' | 'unavailable'
  error?: string
}

interface AssistantSession {
  sessionToken: string
  expiresAt: string
  account: AssistantAccount
  deviceId: string
}

interface Envelope<T> {
  ok: boolean
  data?: T
  error?: { code?: string; message?: string }
}

let cachedSession: { cloudToken: string; sessionToken: string; expiresAt: number } | null = null

function unavailable(message: string, cause?: unknown): AppError {
  return new AppError({
    code: errorCodes.assistantUnavailable,
    message,
    cause,
    retryable: true,
  })
}

function errorFrom(status: number, code: string, message: string | undefined): AppError {
  if (code === 'PROVIDER_NOT_SENT')
    return new AppError({
      code: errorCodes.assistantUnavailable,
      context: { status, notSent: true },
      retryable: true,
      message: '尚未连接到模型服务',
    })
  if (code === 'DEVICE_NOT_PAIRED' || code === 'DEVICE_REVOKED') {
    return new AppError({
      code: errorCodes.assistantUnpaired,
      message: message || undefined,
      context: { status },
    })
  }
  if (code === 'ACCOUNT_MISMATCH' || code === 'DEVICE_ACCOUNT_MISMATCH') {
    return new AppError({
      code: errorCodes.assistantAccountMismatch,
      message: message || undefined,
      context: { status },
    })
  }
  if (status === 401 && code === 'SESSION_REQUIRED') {
    return new AppError({
      code: errorCodes.assistantUnpaired,
      message: message || undefined,
      context: { status },
    })
  }
  if (status === 401 && code === 'UNAUTHORIZED') {
    return new AppError({
      code: errorCodes.authRequired,
      message: message || undefined,
      context: { status },
    })
  }
  return new AppError({
    code: errorCodes.engineUnavailable,
    message: message || '本机助手操作失败，请重试',
    context: { status },
    retryable: status >= 500,
  })
}

async function localFetch(
  pathname: string,
  init: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
    body?: unknown
    headers?: Record<string, string>
    signal?: AbortSignal
    timeoutMs?: number
  } = {},
): Promise<Response> {
  init.signal?.throwIfAborted()
  const timeoutMs = init.timeoutMs ?? REQUEST_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = () => controller.abort()
  init.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    return await fetch(`${assistantBaseUrl()}${pathname}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(init.headers ?? {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    })
  } catch (error) {
    if (init.signal?.aborted) throw error
    if (timedOut) {
      throw unavailable('本机助手响应超时，请确认助手正在运行后重试', error)
    }
    throw unavailable('无法连接本机助手：请确认 Relation 本地助手已安装并启动', error)
  } finally {
    clearTimeout(timer)
    init.signal?.removeEventListener('abort', onAbort)
  }
}

async function readEnvelope<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => null)) as Envelope<T> | null
  if (!response.ok || !payload || payload.ok !== true) {
    throw errorFrom(response.status, payload?.error?.code ?? '', payload?.error?.message)
  }
  return payload.data as T
}

/** 检测助手是否运行、是否已配对；失败不抛错，交给界面展示离线状态。 */
export async function getAssistantStatus(): Promise<AssistantStatus> {
  try {
    const response = await localFetch('/pair/status', { timeoutMs: HEALTH_TIMEOUT_MS })
    const data = await readEnvelope<{
      reachable: boolean
      paired: boolean
      accountEmail: string | null
      engineVersion: string | null
      credentialStore: 'available' | 'unavailable'
      error?: string
    }>(response)
    return {
      reachable: data.reachable !== false,
      paired: data.paired === true,
      accountEmail: data.accountEmail ?? null,
      engineVersion: data.engineVersion ?? null,
      credentialStore: data.credentialStore === 'available' ? 'available' : 'unavailable',
      ...(data.error ? { error: data.error } : {}),
    }
  } catch (error) {
    return {
      reachable: false,
      paired: false,
      accountEmail: null,
      engineVersion: null,
      credentialStore: 'unavailable',
      error: error instanceof Error ? error.message : undefined,
    }
  }
}

/** 向云端申请一次性配对码；配对码只在内存中短暂存在，不写日志。 */
export async function createPairingCode(
  token: string,
): Promise<{ code: string; expiresAt: string }> {
  return apiRequest<{ code: string; expiresAt: string; expiresInSeconds: number }>(
    '/api/v1/devices/pairing-codes',
    { method: 'POST', token },
  )
}

/** 一键配对：申请配对码 → 交给本机助手兑换 → 建立短期会话。 */
export async function pairAssistant(token: string): Promise<AssistantAccount> {
  const { code } = await createPairingCode(token)
  const response = await localFetch('/pair/claim', {
    method: 'POST',
    body: { code, token },
    timeoutMs: PAIR_TIMEOUT_MS,
  })
  const data = await readEnvelope<AssistantSession>(response)
  cachedSession = {
    cloudToken: token,
    sessionToken: data.sessionToken,
    expiresAt: new Date(data.expiresAt).getTime(),
  }
  return data.account
}

async function attachSession(token: string, force = false): Promise<string> {
  if (!token) {
    throw new AppError({ code: errorCodes.authRequired })
  }
  const now = Date.now()
  if (
    !force &&
    cachedSession &&
    cachedSession.cloudToken === token &&
    cachedSession.expiresAt - now > 60_000
  ) {
    return cachedSession.sessionToken
  }
  const response = await localFetch('/session/attach', {
    method: 'POST',
    body: { token },
    timeoutMs: ATTACH_TIMEOUT_MS,
  })
  const data = await readEnvelope<AssistantSession>(response)
  cachedSession = {
    cloudToken: token,
    sessionToken: data.sessionToken,
    expiresAt: new Date(data.expiresAt).getTime(),
  }
  return data.sessionToken
}

/** 清除内存中的短期会话（退出登录、解绑或切换账号时调用）。 */
export function clearAssistantSession(): void {
  cachedSession = null
}

export async function unbindAssistant(
  token: string,
): Promise<{ success: boolean; cloudRevoked: boolean }> {
  const sessionToken = await attachSession(token)
  try {
    const response = await localFetch('/pair/unbind', {
      method: 'POST',
      body: { token },
      headers: { [SESSION_HEADER]: sessionToken },
      timeoutMs: ATTACH_TIMEOUT_MS,
    })
    return await readEnvelope<{ success: boolean; cloudRevoked: boolean }>(response)
  } finally {
    cachedSession = null
  }
}

/**
 * 调用本机助手受保护接口。
 * 会话过期时自动重新 attach 一次；网络错误、未配对、账号不一致都会转成稳定错误码。
 */
export async function localRequest<T>(
  pathname: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
    body?: unknown
    token: string
    signal?: AbortSignal
    timeoutMs?: number
  },
): Promise<T> {
  options.signal?.throwIfAborted()
  const sessionToken = await attachSession(options.token)
  const send = (currentSession: string) =>
    localFetch(pathname, {
      method: options.method,
      body: options.body,
      headers: { [SESSION_HEADER]: currentSession },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })

  let response = await send(sessionToken)
  if (response.status === 401) {
    options.signal?.throwIfAborted()
    cachedSession = null
    const refreshed = await attachSession(options.token, true)
    response = await send(refreshed)
  }
  return readEnvelope<T>(response)
}

export interface ProviderInvokeInput {
  providerId: string
  endpoint: 'chat' | 'models'
  payload?: unknown
  signal?: AbortSignal
}

/** 通过本机助手代理模型请求：Key 只在助手内读取，浏览器最多拿到供应商响应。 */
export async function invokeLocalProvider(
  input: ProviderInvokeInput,
  token: string,
): Promise<Response> {
  const data = await localRequest<{
    status: number
    contentType: string | null
    retryAfter?: string | null
    body: string
  }>('/provider/invoke', {
    method: 'POST',
    body: {
      providerId: input.providerId,
      endpoint: input.endpoint,
      payload: input.payload,
    },
    token,
    signal: input.signal,
    timeoutMs: input.endpoint === 'chat' ? 310_000 : 180_000,
  })
  return new Response(data.body, {
    status: data.status,
    headers: {
      'content-type': data.contentType ?? 'application/json',
      ...(data.retryAfter ? { 'retry-after': data.retryAfter } : {}),
    },
  })
}
