import { AppError } from '@/lib/errors'

export function retryAfterMs(value: string | null) {
  if (!value) return 0
  const ms = /^\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value) * 1000
    : Date.parse(value) - Date.now()
  return Number.isFinite(ms) ? Math.max(0, ms) : 0
}

export function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const abort = () => {
      clearTimeout(timer)
      reject(new DOMException('操作已取消', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

// Callers must be local reads or writes with a stable deduplication key.
export async function retryLocal<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
  onRetry?: (n: number, e: unknown) => void,
): Promise<T> {
  for (let n = 0; ; n++) {
    signal?.throwIfAborted()
    try {
      return await run()
    } catch (e) {
      const status = e instanceof AppError ? Number(e.context?.status) : 0
      const transient =
        e instanceof AppError
          ? status
            ? [408, 429, 500, 502, 503, 504].includes(status)
            : e.retryable
          : e instanceof DOMException && e.name === 'TimeoutError'
      const after = e instanceof AppError ? Number(e.context?.retryAfterMs) || 0 : 0
      if (n >= 2 || !transient || after > 30000) throw e
      onRetry?.(n + 1, e)
      await delay(Math.max(350 * 2 ** n, after), signal)
    }
  }
}
