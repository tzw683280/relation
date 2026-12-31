import { retryAfterMs } from './retry'
import { env } from '@/lib/env'
import { AppError, errorCodes, type ErrorCode } from '@/lib/errors'

/** 后端统一响应：{ ok: true, data } 或 { ok: false, error: { code, message } }。 */
interface ApiEnvelope<T> {
  ok: boolean
  data?: T
  error?: { code?: string; message?: string }
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  token?: string | null
  signal?: AbortSignal
}

const STATUS_TO_CODE: Record<number, ErrorCode> = {
  400: errorCodes.validationFailed,
  401: errorCodes.authRequired,
  403: errorCodes.authRequired,
  404: errorCodes.notFound,
  409: errorCodes.validationFailed,
  429: errorCodes.rateLimited,
}

/**
 * 调用 Relation 后端。失败时抛出 AppError：
 * - 401/403 统一视为未登录，调用方负责清理登录态；
 * - 网络异常归类为 networkFailed（可重试）。
 */
export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const { method = 'GET', body, token, signal } = options
  let response: Response
  try {
    response = await fetch(`${env.apiBaseUrl}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new AppError({
      code: errorCodes.networkFailed,
      message: '无法连接 Relation 服务，请检查后端是否已启动',
      cause: error,
      retryable: true,
    })
  }

  let payload: ApiEnvelope<T> | null = null
  try {
    payload = (await response.json()) as ApiEnvelope<T>
  } catch {
    signal?.throwIfAborted()
    payload = null
  }

  if (!response.ok || payload?.ok === false) {
    const serverMessage = payload?.error?.message?.trim()
    const fallbackCode = STATUS_TO_CODE[response.status] ?? errorCodes.unknown
    throw new AppError({
      code:
        response.status === 401 || response.status === 403 ? errorCodes.authRequired : fallbackCode,
      message: serverMessage || undefined,
      context: {
        status: response.status,
        retryAfterMs: retryAfterMs(response.headers?.get('retry-after') ?? null),
      },
      retryable: response.status >= 500,
    })
  }

  if (response.status !== 204 && payload?.ok !== true)
    throw new AppError({
      code: errorCodes.networkFailed,
      message: '本机响应不完整，请核对操作结果后重试',
      retryable: true,
    })
  return payload?.data as T
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof AppError && error.code === errorCodes.authRequired
}
