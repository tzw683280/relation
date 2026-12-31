import { apiRequest } from '@/lib/api-client'
import { env } from '@/lib/env'

export interface NativeSaveResult {
  fileName: string
  directory: string
  grantId: string
  openFile: () => Promise<void>
  openFolder: () => Promise<void>
}

interface ChooseResponse {
  cancelled: boolean
  grantId?: string
  directory?: string
}

interface WriteResponse {
  fileName: string
  directory: string
  grantId: string
}

const HIGH_WATER = 8 * 1024 * 1024

function cancelledError(): DOMException {
  return new DOMException('已取消导出', 'AbortError')
}

function streamFromWriter(
  produce: (write: (chunk: string | Uint8Array) => Promise<void>) => Promise<void>,
  signal?: AbortSignal,
): { stream: ReadableStream<Uint8Array>; finished: Promise<void> } {
  const encoder = new TextEncoder()
  const pending: Uint8Array[] = []
  let buffered = 0
  let notify: (() => void) | null = null
  let drain: (() => void) | null = null
  let done = false
  let failed: unknown = null

  const wake = () => {
    notify?.()
    notify = null
  }

  const write = async (chunk: string | Uint8Array) => {
    signal?.throwIfAborted()
    if (failed) throw failed instanceof Error ? failed : new Error('导出写入失败')
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk
    pending.push(bytes)
    buffered += bytes.byteLength
    wake()
    while (buffered > HIGH_WATER && !failed && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        drain = resolve
      })
    }
    signal?.throwIfAborted()
  }

  const finished = produce(write).then(
    () => {
      done = true
      wake()
    },
    (error: unknown) => {
      failed = error
      done = true
      wake()
      drain?.()
      throw error
    },
  )

  return {
    finished,
    stream: new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (!pending.length && !done) {
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
        if (failed) {
          controller.error(failed)
          return
        }
        const next = pending.shift()
        if (next) {
          buffered -= next.byteLength
          drain?.()
          drain = null
          controller.enqueue(next)
          return
        }
        controller.close()
      },
      cancel(reason) {
        failed = reason ?? cancelledError()
        drain?.()
        wake()
      },
    }),
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: { message?: string } }
    return payload.error?.message?.trim() || '写入导出文件失败'
  } catch {
    return '写入导出文件失败'
  }
}

export async function openNativeExport(
  token: string,
  grantId: string,
  target: 'file' | 'folder',
): Promise<void> {
  await apiRequest('/api/v1/exports/open', {
    method: 'POST',
    token,
    body: { grantId, target },
  })
}

export async function chooseNativeExport(
  token: string,
  signal?: AbortSignal,
): Promise<{ grantId: string; directory: string }> {
  signal?.throwIfAborted()
  const chosen = await apiRequest<ChooseResponse>('/api/v1/exports/choose', {
    method: 'POST',
    token,
    signal,
  })
  if (chosen.cancelled || !chosen.grantId || !chosen.directory) throw cancelledError()
  return { grantId: chosen.grantId, directory: chosen.directory }
}

export async function writeNativeExport(options: {
  token: string
  grantId: string
  fileName: string
  signal?: AbortSignal
  produce: (write: (chunk: string | Uint8Array) => Promise<void>) => Promise<void>
}): Promise<NativeSaveResult> {
  options.signal?.throwIfAborted()
  const { stream, finished } = streamFromWriter(options.produce, options.signal)
  let response: Response
  try {
    response = await fetch(`${env.apiBaseUrl}/api/v1/exports/files`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.token}`,
        'content-type': 'application/octet-stream',
        'x-export-grant': options.grantId,
        'x-export-name': encodeURIComponent(options.fileName),
      },
      body: stream,
      signal: options.signal,
      duplex: 'half',
    } as RequestInit)
  } catch (error) {
    await finished.catch(() => undefined)
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new Error('无法连接 Relation 服务，请检查后端是否已启动')
  }
  await finished
  if (!response.ok) throw new Error(await readError(response))
  const payload = (await response.json()) as { ok?: boolean; data?: WriteResponse }
  if (!payload.ok || !payload.data) throw new Error('写入导出文件失败')
  const saved = payload.data
  return {
    ...saved,
    openFile: () => openNativeExport(options.token, saved.grantId, 'file'),
    openFolder: () => openNativeExport(options.token, saved.grantId, 'folder'),
  }
}

export async function saveNativeFile(options: {
  token: string
  fileName: string
  signal?: AbortSignal
  produce: (write: (chunk: string | Uint8Array) => Promise<void>) => Promise<void>
}): Promise<NativeSaveResult> {
  const chosen = await chooseNativeExport(options.token, options.signal)
  return writeNativeExport({ ...options, grantId: chosen.grantId })
}
