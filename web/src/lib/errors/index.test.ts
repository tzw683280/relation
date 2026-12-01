import { describe, expect, it } from 'vitest'

import {
  AppError,
  errorCodes,
  isAppError,
  sanitizeError,
  toAppError,
  userMessages,
} from '@/lib/errors'

describe('AppError', () => {
  it('默认 message 使用已登记的用户文案', () => {
    const error = new AppError({ code: errorCodes.vaultLocked })
    expect(error.message).toBe(userMessages.E_VAULT_LOCKED)
    expect(error.userMessage).toBe(userMessages.E_VAULT_LOCKED)
    expect(error.retryable).toBe(false)
    expect(error.code).toBe('E_VAULT_LOCKED')
  })

  it('保留白名单 context 与可重试标记', () => {
    const error = new AppError({
      code: errorCodes.networkFailed,
      context: { requestId: 'req-1', attempt: 2 },
      retryable: true,
      cause: new Error('socket hang up'),
    })
    expect(error.context).toEqual({ requestId: 'req-1', attempt: 2 })
    expect(error.retryable).toBe(true)
    expect(error.cause).toBeInstanceOf(Error)
  })
})

describe('toAppError', () => {
  it('原样返回 AppError', () => {
    const original = new AppError({ code: errorCodes.importFailed })
    expect(toAppError(original)).toBe(original)
  })

  it('把普通 Error 包装为指定错误码并保留 cause', () => {
    const cause = new Error('boom')
    const wrapped = toAppError(cause, errorCodes.validationFailed)
    expect(wrapped.code).toBe('E_VALIDATION_FAILED')
    expect(wrapped.cause).toBe(cause)
  })

  it('非 Error 值也能安全包装', () => {
    expect(toAppError('oops').code).toBe('E_UNKNOWN')
    expect(isAppError(toAppError('oops'))).toBe(true)
  })
})

describe('sanitizeError', () => {
  it('不把原始 message 或堆栈带到界面', () => {
    const view = sanitizeError(new Error('secret: sk-live-123456'))
    expect(view.message).toBe(userMessages.E_UNKNOWN)
    expect(JSON.stringify(view)).not.toContain('sk-live')
    expect(JSON.stringify(view)).not.toContain('stack')
  })

  it('保留错误码与可重试性', () => {
    const view = sanitizeError(new AppError({ code: errorCodes.rateLimited, retryable: true }))
    expect(view.code).toBe('E_RATE_LIMITED')
    expect(view.retryable).toBe(true)
  })
})
