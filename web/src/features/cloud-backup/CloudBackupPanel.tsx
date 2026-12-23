import { useEffect, useState } from 'react'

import { requireToken, useAuthStore } from '@/features/auth/store'
import {
  deleteCloudData,
  exportCloudData,
  fetchHealth,
  restoreCloudData,
} from '@/features/cloud-backup/cloud'
import {
  cloudBackupFileName,
  decryptCloudBackup,
  encryptCloudBackup,
  type CloudBackupData,
  type CloudBackupPreview,
} from '@/features/cloud-backup/file'
import { toAppError } from '@/lib/errors'
import { clearLegacyBusinessData } from '@/lib/db/legacy-cleanup'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { Input } from '@/components/ui/Input'
import { useToast } from '@/components/ui/Toast'

function messageOf(error: unknown): string {
  return toAppError(error).message
}

function downloadFile(fileName: string, content: string): void {
  const blob = new Blob([content], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

function countLabel(counts: Record<string, number>): string {
  return Object.entries(counts)
    .map(([table, count]) => `${table} ${count}`)
    .join(' · ')
}

/**
 * 本机数据备份：导出当前用户在本机数据库中的全部业务数据，
 * 由浏览器用独立备份密码加密后下载；API Key 只在本机凭据管理器，从不进入备份。
 */
export function CloudBackupPanel() {
  const toast = useToast()
  const user = useAuthStore((state) => state.user)
  const [localMode, setLocalMode] = useState(false)

  useEffect(() => {
    void fetchHealth()
      .then((health) => setLocalMode(health.localMode))
      .catch(() => undefined)
  }, [])

  const [exportOpen, setExportOpen] = useState(false)
  const [exportPassword, setExportPassword] = useState('')
  const [exportConfirm, setExportConfirm] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  // 媒体二进制默认不进入备份：体积可能很大；由用户显式选择是否一起打包。
  const [exportIncludeMedia, setExportIncludeMedia] = useState(false)

  const closeExport = () => {
    setExportOpen(false)
    setExportPassword('')
    setExportConfirm('')
    setExportError(null)
    setExportIncludeMedia(false)
  }

  const handleExport = async () => {
    setExportError(null)
    if (exportPassword.length < 8) {
      setExportError('备份密码至少 8 个字符')
      return
    }
    if (exportPassword !== exportConfirm) {
      setExportError('两次输入的备份密码不一致')
      return
    }
    setExporting(true)
    try {
      const token = requireToken()
      const data = await exportCloudData(token, exportIncludeMedia)
      const content = await encryptCloudBackup(data, exportPassword)
      downloadFile(cloudBackupFileName(), content)
      const total = Object.values(data.tables).reduce((sum, rows) => sum + rows.length, 0)
      closeExport()
      toast.show({
        title: '本机数据加密备份已导出',
        description: `${total} 条记录${exportIncludeMedia ? '（含媒体文件）' : '（不含媒体文件）'}，包含聊天正文与关系档案，不包含 API Key。请妥善保管备份密码，忘记后无法恢复。`,
        tone: 'success',
      })
    } catch (error) {
      setExportError(messageOf(error))
    } finally {
      setExporting(false)
    }
  }

  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restoreFile, setRestoreFile] = useState<{ name: string; content: string } | null>(null)
  const [restorePassword, setRestorePassword] = useState('')
  const [restoreData, setRestoreData] = useState<CloudBackupData | null>(null)
  const [restorePreview, setRestorePreview] = useState<CloudBackupPreview | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [rebindConfirmed, setRebindConfirmed] = useState(false)

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deletePhrase, setDeletePhrase] = useState('')
  const [deleteConfirming, setDeleteConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const closeRestore = () => {
    setRestoreOpen(false)
    setRestoreFile(null)
    setRestorePassword('')
    setRestoreData(null)
    setRestorePreview(null)
    setRestoreError(null)
    setRebindConfirmed(false)
  }

  const accountMismatch = Boolean(restorePreview && user && restorePreview.accountId !== user.id)
  // 本地模式下允许把旧版本云端账号的备份导入本机数据空间，但必须由用户明确确认。
  const canRebind = accountMismatch && localMode
  const restoreAllowed = !accountMismatch || (canRebind && rebindConfirmed)

  const handleInspect = async () => {
    setRestoreError(null)
    setRebindConfirmed(false)
    if (!restoreFile) {
      setRestoreError('请先选择备份文件')
      return
    }
    setRestoring(true)
    try {
      const opened = await decryptCloudBackup(restoreFile.content, restorePassword)
      setRestoreData(opened.data)
      setRestorePreview(opened.preview)
      if (user && opened.preview.accountId !== user.id && !localMode) {
        setRestoreError('该备份来自其他账号，不能恢复到当前账号。')
      }
    } catch (error) {
      setRestoreData(null)
      setRestorePreview(null)
      setRestoreError(messageOf(error))
    } finally {
      setRestoring(false)
    }
  }

  const handleRestore = async () => {
    if (!restoreData || !restorePreview || !restoreAllowed) return
    setRestoreError(null)
    setRestoring(true)
    try {
      const token = requireToken()
      const result = await restoreCloudData(token, restoreData, canRebind && rebindConfirmed)
      closeRestore()
      const counts = result.counts
        ? `联系人 ${result.counts.contacts} · 会话 ${result.counts.conversations} · 消息 ${result.counts.messages} · 报告 ${result.counts.reports} · 档案 ${result.counts.archives} · 待办 ${result.counts.todos}`
        : ''
      toast.show({
        title: '本机数据恢复完成',
        description: `合并写入 ${result.totalRecords} 条记录${counts ? `；当前数据：${counts}` : ''}。现有数据未被清空，恢复后可继续增量导入。`,
        tone: 'success',
      })
    } catch (error) {
      setRestoreError(messageOf(error))
    } finally {
      setRestoring(false)
    }
  }

  const closeDelete = () => {
    setDeleteOpen(false)
    setDeletePhrase('')
    setDeleteError(null)
    setDeleteConfirming(false)
  }

  /** 第一次点击只做校验并进入二次确认，真正的删除只能由第二次点击触发。 */
  const requestDelete = () => {
    setDeleteError(null)
    if (deletePhrase.trim() !== '删除全部本机数据') {
      setDeleteError('请输入完整确认短语「删除全部本机数据」')
      return
    }
    setDeleteConfirming(true)
  }

  const handleDelete = async () => {
    setDeleteError(null)
    if (deletePhrase.trim() !== '删除全部本机数据') {
      setDeleteError('请输入完整确认短语「删除全部本机数据」')
      return
    }
    setDeleting(true)
    try {
      const token = requireToken()
      const result = await deleteCloudData(token)
      // 当前业务库已删除后，再清理历史 IndexedDB 中的旧业务数据；设备密钥保留。
      const legacyCleared = await clearLegacyBusinessData().catch(() => null)
      closeDelete()
      toast.show({
        title: '本机业务数据已删除',
        description:
          `共删除 ${result.totalRecords} 条记录；本机 API Key、账号与程序文件不受影响。` +
          (legacyCleared && legacyCleared.total > 0
            ? '旧版本地 IndexedDB 业务数据已清理（设备密钥保留）。'
            : '') +
          '微信/QQ 本地缓存会在下次启动或清理任务中处理；不会删除你自行保存的备份文件。',
        tone: 'success',
      })
    } catch (error) {
      setDeleteError(messageOf(error))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <section
        aria-label="本机数据备份"
        className="surface-plain flex flex-col gap-4 rounded-lg p-5 lg:flex-row lg:items-center lg:justify-between"
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-ink">
              <Icon name="shield" size={16} className="text-accent" />
              本机数据备份（可跨设备恢复）
            </span>
            <Badge tone="accent">RCBK v1</Badge>
            <Badge tone="outline">不含 API Key</Badge>
          </div>
          <p className="max-w-3xl text-[12px] leading-relaxed text-ink-muted text-pretty">
            导出本机的联系人、群聊、完整聊天正文、分析报告、长期档案、阶段、人物风格、顾问历史、现实反馈与待办。
            文件在你的浏览器内用独立密码加密，密码不发送到服务器；换电脑时安装 Relation
            后导入该文件即可恢复。
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button size="sm" leadingIcon="download" onClick={() => setExportOpen(true)}>
            导出加密备份
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setRestoreOpen(true)}>
            导入备份恢复
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              setDeletePhrase('')
              setDeleteError(null)
              setDeleteConfirming(false)
              setDeleteOpen(true)
            }}
          >
            删除本机数据
          </Button>
        </div>
      </section>

      <Dialog
        open={exportOpen}
        onClose={closeExport}
        title="导出本机数据加密备份"
        description="备份密码独立于 AI API Key，仅用于这份文件。"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={closeExport} disabled={exporting}>
              取消
            </Button>
            <Button leadingIcon="download" onClick={() => void handleExport()} disabled={exporting}>
              {exporting ? '正在加密…' : '导出'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Input
            label="备份密码"
            type="password"
            autoComplete="new-password"
            value={exportPassword}
            onChange={(event) => setExportPassword(event.target.value)}
            hint="至少 8 个字符；请妥善保存，忘记后无法恢复"
            disabled={exporting}
          />
          <Input
            label="确认备份密码"
            type="password"
            autoComplete="new-password"
            value={exportConfirm}
            onChange={(event) => setExportConfirm(event.target.value)}
            disabled={exporting}
          />
          <label
            aria-label="同时备份聊天媒体文件"
            className="flex items-start gap-2 rounded-md border border-line bg-surface-plain px-3 py-2.5"
          >
            <input
              type="checkbox"
              checked={exportIncludeMedia}
              onChange={(event) => setExportIncludeMedia(event.target.checked)}
              disabled={exporting}
              className="mt-0.5 size-4 accent-accent"
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-[12px] font-medium text-ink">同时备份聊天媒体文件</span>
              <span className="text-[10px] leading-relaxed text-ink-muted">
                包含已提取的图片与静态/动态表情（按内容去重，单次最多 256 MiB）。
                不勾选时只备份媒体元数据与图片识别缓存，备份体积更小。
              </span>
            </span>
          </label>
          {exportError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {exportError}
            </p>
          ) : null}
          <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2 text-[10px] leading-relaxed text-ink-muted">
            备份包含聊天正文与关系分析结果，但不包含任何 API Key、访问令牌或设备密钥。
            文件由你自行保存，Relation 不会上传到网盘或第三方存储。{' '}
          </div>
        </div>
      </Dialog>

      <Dialog
        open={restoreOpen}
        onClose={closeRestore}
        title="从加密备份恢复"
        description="先解密并预览内容，确认后才写入本机数据库；失败不会留下半完成数据。"
        size="md"
        footer={
          restorePreview ? (
            <>
              <Button variant="ghost" onClick={() => setRestorePreview(null)} disabled={restoring}>
                重新选择
              </Button>
              <Button onClick={() => void handleRestore()} disabled={restoring || !restoreAllowed}>
                {restoring ? '正在恢复…' : '确认恢复'}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={closeRestore} disabled={restoring}>
                取消
              </Button>
              <Button onClick={() => void handleInspect()} disabled={restoring || !restoreFile}>
                {restoring ? '正在校验…' : '解密并预览'}
              </Button>
            </>
          )
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="cloud-backup-file" className="text-[13px] font-medium text-ink-soft">
              备份文件
            </label>
            <input
              id="cloud-backup-file"
              type="file"
              accept=".json,.rcbk,application/json"
              disabled={restoring}
              onChange={(event) => {
                const file = event.target.files?.[0]
                setRestoreData(null)
                setRestorePreview(null)
                setRestoreError(null)
                if (!file) {
                  setRestoreFile(null)
                  return
                }
                void file
                  .text()
                  .then((content) => setRestoreFile({ name: file.name, content }))
                  .catch((error: unknown) => setRestoreError(messageOf(error)))
              }}
              className="block w-full rounded-md border border-line-strong bg-surface px-3 py-2 text-xs text-ink-muted file:mr-3 file:rounded-md file:border-0 file:bg-surface-muted file:px-2.5 file:py-1.5 file:text-xs file:font-medium file:text-ink-soft"
            />
            {restoreFile ? <p className="text-[10px] text-ink-muted">{restoreFile.name}</p> : null}
          </div>

          <Input
            label="备份密码"
            type="password"
            autoComplete="current-password"
            value={restorePassword}
            onChange={(event) => {
              setRestorePassword(event.target.value)
              setRestoreData(null)
              setRestorePreview(null)
              setRestoreError(null)
            }}
            disabled={restoring}
          />

          {restorePreview ? (
            <div className="flex flex-col gap-2 rounded-md border border-line bg-surface-muted/40 px-3 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="success">解密与校验通过</Badge>
                <span className="text-[11px] text-ink-muted">
                  共 {restorePreview.totalRecords} 条记录 · schema v{restorePreview.schemaVersion}
                </span>
              </div>
              <p className="text-[11px] text-ink-soft">
                联系人：{restorePreview.contacts.map((contact) => contact.name).join('、') || '无'}
              </p>
              <p className="text-[10px] break-words text-ink-muted">
                {countLabel(restorePreview.entityCounts)}
              </p>
              <p className="text-[11px] text-ink-muted">
                备份创建时间：{new Date(restorePreview.createdAt).toLocaleString()}
              </p>
              <div className="rounded-md border border-line bg-surface px-3 py-2 text-[10px] leading-relaxed text-ink-muted">
                恢复方式：合并写入。备份中同 ID
                的记录会更新为备份内容，现有但备份中不存在的记录会被保留；
                不会清空本机数据，也不会恢复任何 API Key。恢复前会自动保存一份本机数据库快照。
              </div>
              {accountMismatch ? (
                canRebind ? (
                  <div className="flex flex-col gap-2 rounded-md border border-warn/40 bg-warn-soft/30 px-3 py-2">
                    <p className="text-[11px] font-medium text-ink-soft">
                      该备份来自旧版本云端账号。确认后会把其中的数据导入本机数据空间，不会影响其他设备上的原账号。
                    </p>
                    <label className="flex items-center gap-2 text-[11px] text-ink-soft">
                      <input
                        type="checkbox"
                        checked={rebindConfirmed}
                        onChange={(event) => setRebindConfirmed(event.target.checked)}
                        disabled={restoring}
                      />
                      我确认将该备份导入本机
                    </label>
                  </div>
                ) : (
                  <p className="text-[11px] font-medium text-danger">
                    该备份属于其他账号，不能恢复到当前账号。
                  </p>
                )
              ) : null}
            </div>
          ) : null}

          {restoreError ? (
            <p role="alert" className="flex items-start gap-1 text-xs text-danger">
              <Icon name="alert" size={13} className="mt-0.5" />
              {restoreError}
            </p>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={deleteOpen}
        onClose={closeDelete}
        title="删除本机全部业务数据"
        description="会删除联系人、聊天记录、报告、档案、风格、顾问历史、反馈与待办；本机 API Key、账号与设置中的非敏感项保留。"
        size="sm"
        footer={
          deleteConfirming ? (
            <>
              <Button
                variant="ghost"
                onClick={() => setDeleteConfirming(false)}
                disabled={deleting}
              >
                返回
              </Button>
              <Button variant="danger" onClick={() => void handleDelete()} disabled={deleting}>
                {deleting ? '正在删除…' : '我已知晓，永久删除'}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={closeDelete} disabled={deleting}>
                取消
              </Button>
              <Button variant="danger" onClick={requestDelete} disabled={deleting}>
                永久删除
              </Button>
            </>
          )
        }
      >
        <div className="flex flex-col gap-3">
          <div className="rounded-md border border-danger/25 bg-danger-soft/50 px-3 py-2 text-[11px] leading-relaxed text-ink-soft">
            此操作不可撤销。建议先导出加密备份；删除后不会影响其它 Windows 用户的数据。 历史
            IndexedDB 旧业务数据也会一并清理（保留设备密钥）；微信/QQ
            本地缓存会在下次启动或清理任务中处理，你自行保存的备份文件不会被删除。
          </div>
          {deleteConfirming ? (
            <div className="rounded-md border border-danger/40 bg-danger-soft/70 px-3 py-2 text-[11px] leading-relaxed text-danger">
              <p className="font-medium">最后确认：删除后无法恢复。</p>
              <p className="mt-1 text-ink-soft">
                请确认已经导出加密备份并试过打开它。继续后将立即删除本机联系人、聊天记录、报告、关系档案、长期记忆、顾问记录与待办；本机
                API Key 与账号不受影响。
              </p>
            </div>
          ) : (
            <Input
              label="输入确认短语"
              value={deletePhrase}
              onChange={(event) => setDeletePhrase(event.target.value)}
              placeholder="删除全部本机数据"
              hint="必须完整输入「删除全部本机数据」"
              disabled={deleting}
            />
          )}
          {deleteError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {deleteError}
            </p>
          ) : null}
        </div>
      </Dialog>
    </>
  )
}
