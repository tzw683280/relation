import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'
import { dpapiCommand } from '../../lib/dpapi.js'

// The snapshot is for local rollback. DPAPI binds it to this Windows user and device.
export async function protectSnapshot(bytes: Uint8Array, destination: string): Promise<void> {
  const { program, args } = dpapiCommand('Protect')
  const child = spawn(program, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(120_000),
  })
  const finished = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('DPAPI 快照加密失败')))
  })
  try {
    await Promise.all([
      pipeline(Readable.from([bytes]), child.stdin),
      pipeline(child.stdout, createWriteStream(destination, { flags: 'wx' })),
      finished,
    ])
  } catch (error) {
    child.kill()
    await finished.catch(() => undefined)
    throw error
  }
}
