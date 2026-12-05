import { spawn } from 'node:child_process'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'

// The snapshot is for local rollback. DPAPI binds it to this Windows user and device.
export async function protectSnapshot(bytes: Uint8Array, destination: string): Promise<void> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) {
    throw new Error('恢复保护快照需要 Windows DPAPI')
  }
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $buffer = New-Object System.IO.MemoryStream
    [Console]::OpenStandardInput().CopyTo($buffer)
    $result = [Security.Cryptography.ProtectedData]::Protect($buffer.ToArray(), $null, 'CurrentUser')
    [Console]::OpenStandardOutput().Write($result, 0, $result.Length)
  `
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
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
