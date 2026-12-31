import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { createNativeExportService, sanitizeExportFileName } from './save.js'

const temps: string[] = []

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function bytes(text: string): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from([Buffer.from(text)])) as ReadableStream<Uint8Array>
}

describe('native export save', () => {
  it('rejects path-like file names', () => {
    expect(() => sanitizeExportFileName('../secret.txt')).toThrow()
    expect(() => sanitizeExportFileName('a/b.txt')).toThrow()
    expect(() => sanitizeExportFileName('CON.txt')).toThrow()
    expect(sanitizeExportFileName('关系报告.html')).toBe('关系报告.html')
  })

  it('writes only after a dialog grant and remembers the directory after success', async () => {
    const dataDir = await tempDir('relation-export-data-')
    const exportDir = await tempDir('relation-export-out-')
    const service = createNativeExportService({
      dataDir,
      pickDirectory: async () => exportDir,
    })
    await expect(service.write('user', 'missing', 'chat.txt', bytes('nope'))).rejects.toThrow(
      '保存位置已失效',
    )
    const chosen = await service.choose('user')
    expect(chosen.cancelled).toBe(false)
    const written = await service.write('user', chosen.grantId!, 'chat.txt', bytes('完整内容'))
    expect(await readFile(path.join(exportDir, 'chat.txt'), 'utf8')).toBe('完整内容')
    expect(written.fileName).toBe('chat.txt')
    expect(await service.readRememberedDirectory()).toBe(exportDir)
  })

  it('keeps the original file and removes the temp file when writing fails', async () => {
    const dataDir = await tempDir('relation-export-data-')
    const exportDir = await tempDir('relation-export-out-')
    const target = path.join(exportDir, 'chat.txt')
    await writeFile(target, '原文件', 'utf8')
    const service = createNativeExportService({
      dataDir,
      pickDirectory: async () => exportDir,
    })
    const chosen = await service.choose('user')
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('半截'))
        controller.error(new Error('stream failed'))
      },
    })
    await expect(service.write('user', chosen.grantId!, 'chat.txt', failing)).rejects.toThrow()
    expect(await readFile(target, 'utf8')).toBe('原文件')
    const leftover = await readFile(path.join(dataDir, 'export-directory.json'), 'utf8').catch(
      () => '',
    )
    expect(leftover).toBe('')
  })

  it('does not remember a cancelled folder choice', async () => {
    const dataDir = await tempDir('relation-export-data-')
    const service = createNativeExportService({
      dataDir,
      pickDirectory: async () => null,
    })
    await expect(service.choose('user')).resolves.toEqual({ cancelled: true })
    expect(await service.readRememberedDirectory()).toBeNull()
  })
})
