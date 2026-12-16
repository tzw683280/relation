import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { ZodError } from 'zod'

import { AppError, errorCodes } from './errors.js'
import { logger, redactText } from './logger.js'

/** 统一成功响应体。 */
export function ok(data: unknown) {
  return { ok: true as const, data }
}

/** 统一失败响应体。 */
export function fail(code: string, message: string) {
  return { ok: false as const, error: { code, message } }
}

export function jsonError(c: Context, status: number, code: string, message: string) {
  return c.json(fail(code, message), status as 200)
}

/** 全局错误处理器：把各类异常映射为统一失败响应，避免泄露内部细节。 */
export function handleError(err: unknown, c: Context): Response {
  if (err instanceof AppError) {
    return jsonError(c, err.status, err.code, err.message)
  }
  if (err instanceof ZodError) {
    const message = err.issues
      .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('；')
    return jsonError(c, 400, errorCodes.validation, message)
  }
  if (err instanceof SyntaxError) {
    return jsonError(c, 400, errorCodes.validation, '请求体不是合法的 JSON')
  }
  if (err instanceof HTTPException) {
    return jsonError(c, err.status, errorCodes.internal, err.message)
  }
  logger.error('unhandled_error', {
    code: errorCodes.internal,
    summary:
      err instanceof Error ? redactText(err.message).slice(0, 200) : 'unknown non-error throw',
  })
  return jsonError(c, 500, errorCodes.internal, '服务器内部错误')
}
