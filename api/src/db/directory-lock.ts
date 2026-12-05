import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'

/** Hold an OS-owned endpoint for the lifetime of the database process. */
export async function lockDatabaseDirectory(directory: string): Promise<() => Promise<void>> {
  mkdirSync(directory, { recursive: true })
  const canonical = realpathSync.native(directory)
  const windows = process.platform === 'win32'
  const key = createHash('sha256')
    .update(windows ? canonical.toLowerCase() : canonical)
    .digest('hex')
  const address = windows
    ? `\\\\.\\pipe\\relation-db-${key}`
    : process.platform === 'linux'
      ? `\0relation-db-${key}`
      : path.join(canonical, '.relation-db.sock')
  const lock = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    lock.once('error', reject)
    lock.listen(address, resolve)
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') throw new Error('本机数据目录已被另一 Relation 进程占用')
    throw error
  })
  lock.unref()
  return () => new Promise<void>((resolve, reject) => {
    lock.close((error) => error ? reject(error) : resolve())
  })
}
