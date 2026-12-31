import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import {
  access,
  mkdir,
  open as openFile,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { config } from '../../config.js'
import { AppError, errorCodes } from '../../lib/errors.js'

const GRANT_TTL_MS = 30 * 60 * 1000
const MAX_EXPORT_BYTES = 4 * 1024 * 1024 * 1024
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export type DirectoryPicker = (initialDirectory: string | null) => Promise<string | null>

interface Grant {
  id: string
  userId: string
  directory: string
  expiresAt: number
  writtenPath?: string
  writing?: boolean
}

export interface ChooseResult {
  cancelled: boolean
  grantId?: string
  directory?: string
}

export interface WriteResult {
  fileName: string
  directory: string
  grantId: string
}

const FOLDER_DIALOG_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择导出保存位置'
$dialog.ShowNewFolderButton = $true
try { $dialog.UseDescriptionForTitle = $true } catch {}
$initial = $env:RELATION_EXPORT_INITIAL
if ($initial -and (Test-Path -LiteralPath $initial)) { $dialog.SelectedPath = $initial }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'CenterScreen'
$owner.FormBorderStyle = 'None'
$owner.Width = 1
$owner.Height = 1
$owner.Opacity = 0
$owner.Show()
$owner.Activate()
$result = $dialog.ShowDialog($owner)
$owner.Close()
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
  [Console]::Out.Write($dialog.SelectedPath)
}
`

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

export function sanitizeExportFileName(raw: string): string {
  const name = raw.trim()
  if (!name || name !== path.basename(name) || name.includes('..')) {
    throw new AppError(errorCodes.validation, '导出文件名无效')
  }
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name)) {
    throw new AppError(errorCodes.validation, '导出文件名无效')
  }
  if (name.length > 180) throw new AppError(errorCodes.validation, '导出文件名过长')
  const stem = name.split('.')[0] ?? name
  if (RESERVED_NAMES.test(stem)) throw new AppError(errorCodes.validation, '导出文件名无效')
  return name
}

async function resolveWritableDirectory(selected: string, dataDir: string): Promise<string> {
  if (!selected || !path.isAbsolute(selected)) {
    throw new AppError(errorCodes.validation, '请选择有效的保存位置')
  }
  let resolved: string
  try {
    resolved = await realpath(selected)
  } catch {
    throw new AppError(errorCodes.validation, '保存位置不存在，请重新选择')
  }
  const info = await stat(resolved)
  if (!info.isDirectory()) throw new AppError(errorCodes.validation, '请选择文件夹作为保存位置')
  const protectedRoot = await realpath(dataDir).catch(() => path.resolve(dataDir))
  if (isInside(protectedRoot, resolved) || samePath(protectedRoot, resolved)) {
    throw new AppError(errorCodes.forbidden, '不能把导出文件写入 Relation 数据目录', 403)
  }
  try {
    await access(resolved, constants.W_OK)
  } catch {
    throw new AppError(errorCodes.forbidden, '当前用户不能写入所选位置', 403)
  }
  return resolved
}

async function replaceFile(tempPath: string, targetPath: string): Promise<void> {
  const backupPath = `${targetPath}.${randomUUID()}.bak`
  let movedOriginal = false
  try {
    try {
      await rename(targetPath, backupPath)
      movedOriginal = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await rename(tempPath, targetPath)
    if (movedOriginal) await unlink(backupPath).catch(() => undefined)
  } catch (error) {
    if (movedOriginal) await rename(backupPath, targetPath).catch(() => undefined)
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export async function pickWindowsDirectory(initialDirectory: string | null): Promise<string | null> {
  if (process.platform !== 'win32') {
    throw new AppError(errorCodes.internal, '导出保存需要 Windows 本机服务', 500)
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', FOLDER_DIALOG_SCRIPT],
      {
        windowsHide: true,
        env: { ...process.env, RELATION_EXPORT_INITIAL: initialDirectory ?? '' },
      },
    )
    let stdout = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new AppError(errorCodes.internal, '文件夹选择超时，请重试', 500))
    }, 15 * 60 * 1000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new AppError(errorCodes.internal, '无法打开文件夹选择窗口', 500))
        return
      }
      const selected = stdout.trim()
      resolve(selected || null)
    })
  })
}

async function openNative(target: string, reveal: boolean): Promise<void> {
  if (process.platform !== 'win32') {
    throw new AppError(errorCodes.internal, '打开导出文件需要 Windows 本机服务', 500)
  }
  if (reveal) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('explorer.exe', [`/select,${target}`], { windowsHide: false })
      child.on('error', reject)
      child.on('close', () => resolve())
    })
    return
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -LiteralPath $env:RELATION_OPEN_TARGET'],
      {
        windowsHide: true,
        env: { ...process.env, RELATION_OPEN_TARGET: target },
      },
    )
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new AppError(errorCodes.internal, '无法打开导出文件', 500))
    })
  })
}

export function createNativeExportService(options?: {
  dataDir?: string
  pickDirectory?: DirectoryPicker
  openTarget?: (target: string, reveal: boolean) => Promise<void>
}) {
  const dataDir = options?.dataDir ?? config.dataDir
  const pickDirectory = options?.pickDirectory ?? pickWindowsDirectory
  const openTarget = options?.openTarget ?? openNative
  const grants = new Map<string, Grant>()
  let dialogBusy = false

  function memoryFile(): string {
    return path.join(dataDir, 'export-directory.json')
  }

  async function readRememberedDirectory(): Promise<string | null> {
    try {
      const raw = JSON.parse(await readFile(memoryFile(), 'utf8')) as { directory?: unknown }
      if (typeof raw.directory !== 'string' || !path.isAbsolute(raw.directory)) return null
      const info = await stat(raw.directory)
      return info.isDirectory() ? raw.directory : null
    } catch {
      return null
    }
  }

  async function rememberDirectory(directory: string): Promise<void> {
    await mkdir(dataDir, { recursive: true })
    await writeFile(memoryFile(), JSON.stringify({ directory }), 'utf8')
  }

  function prune(): void {
    const now = Date.now()
    for (const [id, grant] of grants) {
      if (grant.expiresAt <= now) grants.delete(id)
    }
  }

  function requireGrant(userId: string, grantId: string): Grant {
    prune()
    const grant = grants.get(grantId)
    if (!grant || grant.userId !== userId) {
      throw new AppError(errorCodes.forbidden, '保存位置已失效，请重新选择', 403)
    }
    return grant
  }

  async function choose(userId: string): Promise<ChooseResult> {
    if (!config.localMode && !options?.pickDirectory) {
      throw new AppError(errorCodes.forbidden, '导出保存仅在本机服务中可用', 403)
    }
    if (dialogBusy) throw new AppError(errorCodes.conflict, '请先完成当前的文件夹选择', 409)
    dialogBusy = true
    try {
      const selected = await pickDirectory(await readRememberedDirectory())
      if (!selected) return { cancelled: true }
      const directory = await resolveWritableDirectory(selected, dataDir)
      const grant: Grant = {
        id: randomUUID(),
        userId,
        directory,
        expiresAt: Date.now() + GRANT_TTL_MS,
      }
      grants.set(grant.id, grant)
      return { cancelled: false, grantId: grant.id, directory }
    } finally {
      dialogBusy = false
    }
  }

  async function write(
    userId: string,
    grantId: string,
    rawName: string,
    body: ReadableStream<Uint8Array> | null,
  ): Promise<WriteResult> {
    const grant = requireGrant(userId, grantId)
    if (grant.writtenPath) throw new AppError(errorCodes.conflict, '该保存位置已经写入完成', 409)
    if (grant.writing) throw new AppError(errorCodes.conflict, '正在写入导出文件', 409)
    const fileName = sanitizeExportFileName(rawName)
    const directory = await resolveWritableDirectory(grant.directory, dataDir)
    const targetPath = path.resolve(directory, fileName)
    if (!isInside(directory, targetPath) || samePath(directory, targetPath)) {
      throw new AppError(errorCodes.validation, '导出文件名无效')
    }
    grant.writing = true
    const tempPath = path.join(directory, `.relation-export-${randomUUID()}.tmp`)
    let bytes = 0
    try {
      const handle = await openFile(tempPath, 'wx')
      try {
        if (body) {
          const reader = body.getReader()
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              bytes += value.byteLength
              if (bytes > MAX_EXPORT_BYTES) {
                throw new AppError(errorCodes.validation, '导出文件超过 4 GiB')
              }
              let offset = 0
              while (offset < value.byteLength) {
                const { bytesWritten } = await handle.write(
                  value,
                  offset,
                  value.byteLength - offset,
                )
                offset += bytesWritten
              }
            }
          } finally {
            reader.releaseLock()
          }
        }
        await handle.sync()
      } finally {
        await handle.close().catch(() => undefined)
      }
      await replaceFile(tempPath, targetPath)
      grant.writtenPath = targetPath
      grant.expiresAt = Date.now() + GRANT_TTL_MS
      await rememberDirectory(directory)
      return { fileName, directory, grantId }
    } catch (error) {
      await unlink(tempPath).catch(() => undefined)
      if (error instanceof AppError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOSPC') throw new AppError(errorCodes.internal, '可用空间不足，请清理磁盘或更换位置', 507)
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        throw new AppError(errorCodes.forbidden, '无法写入所选位置，请关闭占用文件后重试', 403)
      }
      throw new AppError(errorCodes.internal, '写入导出文件失败', 500)
    } finally {
      grant.writing = false
    }
  }

  async function open(userId: string, grantId: string, target: 'file' | 'folder'): Promise<void> {
    const grant = requireGrant(userId, grantId)
    if (!grant.writtenPath) throw new AppError(errorCodes.validation, '文件尚未保存完成')
    const info = await stat(grant.writtenPath).catch(() => null)
    if (!info?.isFile()) throw new AppError(errorCodes.notFound, '导出文件不存在', 404)
    await openTarget(grant.writtenPath, target === 'folder')
  }

  return { choose, write, open, readRememberedDirectory }
}

export const nativeExports = createNativeExportService()
