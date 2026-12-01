/** 业务错误：带稳定错误码与 HTTP 状态码，统一由错误处理中间件映射为响应。 */
export class AppError extends Error {
  public readonly code: string
  public readonly status: number

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.status = status
  }
}

export const errorCodes = {
  validation: 'VALIDATION_ERROR',
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  notFound: 'NOT_FOUND',
  conflict: 'CONFLICT',
  rateLimited: 'RATE_LIMITED',
  mailUnavailable: 'MAIL_UNAVAILABLE',
  mailDeliveryFailed: 'MAIL_DELIVERY_FAILED',
  internal: 'INTERNAL_ERROR',
} as const
