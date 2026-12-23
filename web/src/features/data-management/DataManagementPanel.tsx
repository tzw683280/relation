import { useCallback, useEffect, useRef, useState } from 'react'

import { env } from '@/lib/env'
import { toAppError } from '@/lib/errors'
import {
  clearAllLocalData,
  getDataCounts,
  runIntegrityCheck,
  seedDemoData,
  type DataCounts,
  type IntegrityReport,
} from '@/lib/db/maintenance'
import {
  cleanupLegacyBusinessData,
  inspectLegacyBusinessData,
  type LegacyCleanupStatus,
} from '@/lib/db/legacy-cleanup'
import { createBackup, inspectBackup, restoreBackup, type BackupPreview } from '@/lib/db/backup'
import { useVaultStore } from '@/store/useVaultStore'
import { useProviderSettings } from '@/features/provider-settings/store'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { Input, Select } from '@/components/ui/Input'
import { Spinner } from '@/components/ui/Spinner'
import { useToast } from '@/components/ui/Toast'

function messageOf(error: unknown): string {
  return toAppError(error).message
}

const LEGACY_STORE_LABELS: Record<string, string> = {
  contacts: '联系人',
  conversations: '会话',
  participants: '会话成员',
  messages: '消息',
  importJobs: '导入任务',
  reports: '报告',
  reportSnapshots: '报告快照',
  evidence: '证据',
  personas: '人物设定',
  personaMemories: '人物记忆',
  advisorSessions: '顾问会话',
  advisorMessages: '顾问消息',
  simulationSessions: '模拟会话',
  simulationMessages: '模拟消息',
  usageLogs: '用量日志',
  providerConfigs: '旧版模型配置',
  jobs: '后台任务',
  contactKeys: '联系人子密钥',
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

function countLabel(entityCounts: Record<string, number>): string {
  return Object.entries(entityCounts)
    .map(([store, count]) => `${store} ${count}`)
    .join(' · ')
}

export function DataManagementPanel() {
  const status = useVaultStore((state) => state.status)
  const toast = useToast()
  const unlocked = status === 'ready'

  const [counts, setCounts] = useState<DataCounts | null>(null)
  const [integrity, setIntegrity] = useState<IntegrityReport | null>(null)
  const [checking, setChecking] = useState(false)
  const [seeding, setSeeding] = useState(false)

  const revision = useRef(0)
  const [refreshing, setRefreshing] = useState(false)
  const refreshCounts = useCallback(
    async (previous?: DataCounts | null) => {
      const request = ++revision.current
      if (!unlocked) {
        setCounts(null)
        setRefreshing(false)
        return
      }
      try {
        setRefreshing(true)
        const next = await getDataCounts()
        if (request !== revision.current) return
        setCounts(next)
        if (previous !== undefined)
          toast.show({
            title:
              JSON.stringify(next) === JSON.stringify(previous) ? '统计没有变化' : '统计已更新',
          })
      } catch (error) {
        if (request !== revision.current) return
        toast.show({ title: '读取数据统计失败', description: messageOf(error), tone: 'danger' })
      } finally {
        if (request === revision.current) setRefreshing(false)
      }
    },
    [unlocked, toast],
  )

  useEffect(() => {
    // 放到下一轮事件循环，避免 effect 内同步 setState 造成级联渲染。
    const timer = window.setTimeout(() => {
      void refreshCounts()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [refreshCounts])

  const handleIntegrity = async () => {
    setChecking(true)
    try {
      const report = await runIntegrityCheck()
      setIntegrity(report)
      toast.show({
        title:
          report.status === 'ok'
            ? '完整性检查通过'
            : report.status === 'warning'
              ? '完整性检查完成，存在警告'
              : '完整性检查发现问题',
        description:
          report.status === 'ok'
            ? `引用关系正常，抽样解密 ${report.sampledMessages} 条消息。`
            : `错误 ${report.summary.error} 个 · 警告 ${report.summary.warning} 个，未自动修复。`,
        tone: report.status === 'ok' ? 'success' : report.status === 'warning' ? 'warn' : 'danger',
      })
      await refreshCounts()
    } catch (error) {
      toast.show({ title: '完整性检查失败', description: messageOf(error), tone: 'danger' })
    } finally {
      setChecking(false)
    }
  }

  const handleSeedDemo = async () => {
    setSeeding(true)
    try {
      await seedDemoData()
      await refreshCounts()
      toast.show({
        title: '演示数据已写入本地加密库',
        description: '联系人名称带「演示」前缀，可随时通过「清空全部本地数据」删除。',
        tone: 'success',
      })
    } catch (error) {
      toast.show({ title: '写入演示数据失败', description: messageOf(error), tone: 'danger' })
    } finally {
      setSeeding(false)
    }
  }

  // 导出备份
  const [exportOpen, setExportOpen] = useState(false)
  const [exportPassword, setExportPassword] = useState('')
  const [exportConfirm, setExportConfirm] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  const closeExport = () => {
    setExportOpen(false)
    setExportPassword('')
    setExportConfirm('')
    setExportError(null)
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
      const result = await createBackup({ password: exportPassword })
      downloadFile(result.fileName, result.content)
      closeExport()
      toast.show({
        title: '加密备份已导出',
        description: `${result.preview.totalRecords} 条记录，不含 API Key。请妥善保管备份密码。`,
        tone: 'success',
      })
    } catch (error) {
      setExportError(messageOf(error))
    } finally {
      setExporting(false)
    }
  }

  // 恢复备份
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restoreFile, setRestoreFile] = useState<{ name: string; content: string } | null>(null)
  const [restorePassword, setRestorePassword] = useState('')
  const [restorePreview, setRestorePreview] = useState<BackupPreview | null>(null)
  const [restoreMode, setRestoreMode] = useState<'merge' | 'replace'>('merge')
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)

  const closeRestore = () => {
    setRestoreOpen(false)
    setRestoreFile(null)
    setRestorePassword('')
    setRestorePreview(null)
    setRestoreMode('merge')
    setRestoreError(null)
  }

  const handleInspect = async () => {
    setRestoreError(null)
    if (!restoreFile) {
      setRestoreError('请先选择备份文件')
      return
    }
    setRestoring(true)
    try {
      const preview = await inspectBackup(restoreFile.content, restorePassword)
      setRestorePreview(preview)
      toast.show({ title: '备份校验通过', description: '可以继续选择恢复方式。', tone: 'success' })
    } catch (error) {
      setRestorePreview(null)
      setRestoreError(messageOf(error))
    } finally {
      setRestoring(false)
    }
  }

  const handleRestore = async () => {
    if (!restoreFile || !restorePreview) return
    setRestoreError(null)
    setRestoring(true)
    try {
      const result = await restoreBackup({
        content: restoreFile.content,
        password: restorePassword,
        mode: restoreMode,
      })
      await refreshCounts()
      setIntegrity(null)
      closeRestore()
      toast.show({
        title: '备份恢复完成',
        description: `${result.totalRecords} 条记录，${result.contacts} 个联系人（${result.mode === 'merge' ? '合并' : '替换'}）。`,
        tone: 'success',
      })
    } catch (error) {
      setRestoreError(messageOf(error))
    } finally {
      setRestoring(false)
    }
  }

  // 清空全部数据
  const [clearOpen, setClearOpen] = useState(false)
  const [clearPhrase, setClearPhrase] = useState('')
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState<string | null>(null)

  // 只清理旧版业务数据（保留设备密钥与 RABK 备份结构）
  const [legacyOpen, setLegacyOpen] = useState(false)
  const [legacyStatus, setLegacyStatus] = useState<LegacyCleanupStatus | null>(null)
  const [legacyChecking, setLegacyChecking] = useState(false)
  const [legacyClearing, setLegacyClearing] = useState(false)
  const [legacyPhrase, setLegacyPhrase] = useState('')
  const [legacyError, setLegacyError] = useState<string | null>(null)

  const closeClear = () => {
    setClearOpen(false)
    setClearPhrase('')
    setClearError(null)
  }

  const handleClear = async () => {
    setClearError(null)
    if (clearPhrase.trim() !== '清空旧版数据') {
      setClearError('请输入完整确认短语「清空旧版数据」')
      return
    }
    setClearing(true)
    try {
      await clearAllLocalData()
      useProviderSettings.getState().reset()
      void useVaultStore.getState().reinitialize()
      setCounts(null)
      setIntegrity(null)
      closeClear()
      toast.show({
        title: '本地数据已清空',
        description: '本地聊天数据、设备密钥与 API Key 配置均已删除，此操作不可撤销。',
        tone: 'success',
      })
    } catch (error) {
      setClearError(messageOf(error))
    } finally {
      setClearing(false)
    }
  }

  const openLegacyCleanup = async () => {
    setLegacyOpen(true)
    setLegacyStatus(null)
    setLegacyPhrase('')
    setLegacyError(null)
    setLegacyChecking(true)
    try {
      setLegacyStatus(await inspectLegacyBusinessData())
    } catch (error) {
      setLegacyError(messageOf(error))
    } finally {
      setLegacyChecking(false)
    }
  }

  const handleLegacyCleanup = async () => {
    if (!legacyStatus?.canCleanup) return
    if (legacyPhrase.trim() !== '清理旧版业务数据') {
      setLegacyError('请输入完整确认短语「清理旧版业务数据」')
      return
    }
    setLegacyClearing(true)
    setLegacyError(null)
    try {
      const result = await cleanupLegacyBusinessData({ confirm: true })
      await refreshCounts()
      setIntegrity(null)
      setLegacyOpen(false)
      setLegacyStatus(null)
      setLegacyPhrase('')
      toast.show({
        title: `已清理 ${result.total} 条旧版业务记录`,
        description: '设备密钥、迁移标记与备份结构已保留；此操作不可撤销。',
        tone: 'success',
      })
    } catch (error) {
      setLegacyError(messageOf(error))
    } finally {
      setLegacyClearing(false)
    }
  }

  return (
    <>
      <section aria-label="本地数据管理" className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <section className="surface-plain flex flex-col gap-3 rounded-lg p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="inline-flex items-center gap-2 text-[13px] font-medium text-ink">
              <Icon name="database" size={15} className="text-accent" />
              本机旧数据概览
            </h3>
            <Badge tone={unlocked ? 'success' : 'outline'} dot>
              {unlocked ? '可读取' : '不可用'}
            </Badge>
          </div>
          <p className="text-[10px] leading-relaxed text-ink-muted">
            以下数量与检查只针对本机 IndexedDB
            中的旧版本地数据，不包含当前本机业务数据库（PGlite）。
          </p>

          <div className="grid grid-cols-2 gap-2">
            {[
              { label: '联系人', value: counts?.contacts },
              { label: '会话', value: counts?.conversations },
              { label: '消息', value: counts?.messages },
              { label: '联系人子密钥', value: counts?.contactKeys },
            ].map((item) => (
              <div
                key={item.label}
                className="rounded-md border border-line bg-surface-muted/40 px-3 py-2"
              >
                <p className="text-[10px] text-ink-muted">{item.label}</p>
                <p className="text-lg font-semibold text-ink tabular-nums">
                  {unlocked ? (item.value ?? '—') : '—'}
                </p>
              </div>
            ))}
          </div>

          {integrity ? (
            <div className="rounded-md border border-line px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  tone={
                    integrity.status === 'ok'
                      ? 'success'
                      : integrity.status === 'warning'
                        ? 'warn'
                        : 'danger'
                  }
                >
                  {integrity.status === 'ok'
                    ? '检查通过'
                    : integrity.status === 'warning'
                      ? '存在警告'
                      : '发现问题'}
                </Badge>
                <span className="text-[10px] text-ink-muted">
                  错误 {integrity.summary.error} · 警告 {integrity.summary.warning} · 抽样解密{' '}
                  {integrity.sampledMessages} 条
                </span>
              </div>
              {integrity.issues.length > 0 ? (
                <div className="mt-2 flex flex-col gap-2">
                  {Object.entries(
                    integrity.issues.reduce<Record<string, { count: number; sample: string }>>(
                      (groups, issue) => {
                        const key = `${issue.severity}:${issue.code}`
                        const current = groups[key]
                        if (current) current.count += 1
                        else groups[key] = { count: 1, sample: issue.reason }
                        return groups
                      },
                      {},
                    ),
                  ).map(([key, group]) => {
                    const [severity, code] = key.split(':')
                    return (
                      <div key={key} className="rounded border border-line/70 px-2 py-1.5">
                        <p
                          className={
                            severity === 'error'
                              ? 'text-[10px] font-medium text-danger'
                              : 'text-[10px] font-medium text-warn'
                          }
                        >
                          {code} · {group.count} 项
                        </p>
                        <p className="text-[10px] leading-relaxed text-ink-muted">{group.sample}</p>
                      </div>
                    )
                  })}
                  <details className="text-[10px] text-ink-muted">
                    <summary className="cursor-pointer select-none">查看每条定位信息</summary>
                    <ul
                      data-slot="scroll"
                      className="mt-1 flex max-h-40 flex-col gap-1 overflow-y-auto"
                    >
                      {integrity.issues.map((issue) => (
                        <li key={`${issue.code}:${issue.entity}:${issue.id}`}>
                          <span className="text-ink-soft">{issue.code}</span> · {issue.entity} ·{' '}
                          {issue.id.slice(0, 8)} — {issue.reason}
                        </li>
                      ))}
                    </ul>
                  </details>
                </div>
              ) : (
                <p className="mt-1 text-[10px] leading-relaxed text-ink-muted">
                  计数、引用关系与抽样解密均正常。
                </p>
              )}
              <div className="mt-2 flex flex-col gap-1 border-t border-line/70 pt-2 text-[10px] text-ink-muted">
                {integrity.notes.map((note) => (
                  <p key={note}>{note}</p>
                ))}
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="mt-1 px-0"
                onClick={() => {
                  const payload = {
                    checkedAt: new Date(integrity.checkedAt).toISOString(),
                    status: integrity.status,
                    summary: integrity.summary,
                    counts: integrity.counts,
                    sampledMessages: integrity.sampledMessages,
                    issues: integrity.issues,
                    notes: integrity.notes,
                  }
                  downloadFile(
                    `relation-integrity-${new Date().toISOString().slice(0, 10)}.json`,
                    JSON.stringify(payload, null, 2),
                  )
                }}
              >
                导出诊断报告
              </Button>
            </div>
          ) : null}

          <div className="mt-auto flex flex-wrap gap-2 pt-1">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void refreshCounts(counts)}
              disabled={!unlocked || refreshing}
            >
              {refreshing ? '刷新中…' : '刷新统计'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void handleIntegrity()}
              disabled={!unlocked || checking}
            >
              {checking ? '检查中…' : '完整性检查'}
            </Button>
          </div>
          {!unlocked ? (
            <p className="text-[10px] text-ink-muted">
              本地存储尚未就绪，暂时无法读取数量与执行检查。
            </p>
          ) : null}
        </section>

        <section className="surface-plain flex flex-col gap-3 rounded-lg p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="inline-flex items-center gap-2 text-[13px] font-medium text-ink">
              <Icon name="download" size={15} className="text-accent" />
              本机加密数据备份（旧本地库）
            </h3>
            <Badge tone="outline">RABK v1</Badge>
          </div>
          <p className="text-[11px] leading-relaxed text-ink-muted">
            仅覆盖本机 IndexedDB 中保留的旧版数据。当前版本的数据请使用上方的「导出加密备份」。
            本机备份使用独立密码整体加密，包含解密后的聊天内容，但永远不包含 API Key。
          </p>
          <div className="rounded-md border border-warn/25 bg-warn-soft/40 px-3 py-2">
            <p className="text-[10px] leading-relaxed text-ink-soft">
              忘记备份密码将无法恢复，本项目不提供任何找回方式。
            </p>
          </div>
          <div className="mt-auto flex flex-wrap gap-2 pt-1">
            <Button
              size="sm"
              leadingIcon="download"
              onClick={() => setExportOpen(true)}
              disabled={!unlocked}
            >
              导出备份
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setRestoreOpen(true)}
              disabled={!unlocked}
            >
              从备份恢复
            </Button>
          </div>
        </section>

        <section className="surface-plain flex flex-col gap-3 rounded-lg p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="inline-flex items-center gap-2 text-[13px] font-medium text-ink">
              <Icon name="trash" size={15} className="text-danger" />
              删除与清理
            </h3>
            <Badge tone="danger">不可撤销</Badge>
          </div>
          <p className="text-[11px] leading-relaxed text-ink-muted">
            删除联系人时先销毁对应子密钥，再分批清理数据；即使清理中断，残留密文也无法解密。清空旧版本机数据会同时删除
            旧版本地密钥与旧版 API Key 配置；当前本机业务数据请使用上方「删除本机数据」。
          </p>
          {env.demoMode ? (
            <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
              <p className="text-[10px] leading-relaxed text-ink-muted">
                演示模式：可写入带「演示」前缀的样例联系人与消息，用于体验加密存储、备份和检查流程。
              </p>
              <Button
                size="sm"
                variant="ghost"
                className="mt-1 px-0"
                onClick={() => void handleSeedDemo()}
                disabled={!unlocked || seeding || (counts?.contacts ?? 0) > 0}
              >
                {seeding ? '写入中…' : '写入演示数据'}
              </Button>
              {counts && counts.contacts > 0 ? (
                <p className="text-[10px] text-ink-muted">已有数据时不再写入，避免重复演示。</p>
              ) : null}
            </div>
          ) : null}
          <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
            <p className="text-[11px] leading-relaxed text-ink-soft">
              仅清理旧版业务数据：先检测并展示记录数量，完成迁移后才允许清理；设备密钥、迁移标记与
              RABK 备份结构会保留。
            </p>
            <Button
              size="sm"
              variant="ghost"
              className="mt-1 px-0"
              onClick={() => void openLegacyCleanup()}
            >
              检测并清理旧版业务数据
            </Button>
          </div>
          <div className="mt-auto flex flex-wrap gap-2 pt-1">
            <Button size="sm" variant="danger" onClick={() => setClearOpen(true)}>
              清空全部本地数据
            </Button>
          </div>
        </section>
      </section>

      <Dialog
        open={exportOpen}
        onClose={closeExport}
        title="导出加密备份"
        description="备份文件使用独立密码重新加密，恢复时必须输入该密码。"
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
            hint="至少 8 个字符；仅用于这份备份文件"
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
          {exportError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {exportError}
            </p>
          ) : null}
          <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2 text-[10px] leading-relaxed text-ink-muted">
            备份包含联系人、会话、消息等已解密的业务内容，整体用备份密码重新加密；不包含 API
            Key、联系人子密钥或设备密钥。
          </div>
        </div>
      </Dialog>

      <Dialog
        open={restoreOpen}
        onClose={closeRestore}
        title="从加密备份恢复"
        description="先校验密码与完整性，确认预览后再写入正式库；失败不会留下半成品。"
        size="md"
        footer={
          restorePreview ? (
            <>
              <Button variant="ghost" onClick={() => setRestorePreview(null)} disabled={restoring}>
                重新选择
              </Button>
              <Button onClick={() => void handleRestore()} disabled={restoring}>
                {restoring ? '正在恢复…' : '确认恢复'}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={closeRestore} disabled={restoring}>
                取消
              </Button>
              <Button onClick={() => void handleInspect()} disabled={restoring || !restoreFile}>
                {restoring ? '正在校验…' : '校验并预览'}
              </Button>
            </>
          )
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="backup-file" className="text-[13px] font-medium text-ink-soft">
              备份文件
            </label>
            <input
              id="backup-file"
              type="file"
              accept=".json,.rabk,application/json"
              disabled={restoring}
              onChange={(event) => {
                const file = event.target.files?.[0]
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
              setRestorePreview(null)
            }}
            disabled={restoring}
          />

          {restorePreview ? (
            <div className="flex flex-col gap-3 rounded-md border border-line bg-surface-muted/40 px-3 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="success">校验通过</Badge>
                <span className="text-[11px] text-ink-muted">
                  共 {restorePreview.totalRecords} 条记录 · schema v{restorePreview.schemaVersion}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-ink-soft">
                联系人：
                {restorePreview.contacts.map((contact) => contact.displayName).join('、') || '无'}
              </p>
              <p className="text-[10px] break-words text-ink-muted">
                {countLabel(restorePreview.entityCounts)}
              </p>
              <Select
                label="恢复方式"
                value={restoreMode}
                onChange={(event) =>
                  setRestoreMode(event.target.value === 'replace' ? 'replace' : 'merge')
                }
                disabled={restoring}
              >
                <option value="merge">合并：按记录 ID 覆盖已有同名记录</option>
                <option value="replace">替换：先清空备份中联系人的现有数据</option>
              </Select>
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
        open={clearOpen}
        onClose={closeClear}
        title="清空旧版本机数据"
        description="此操作会删除旧版本机 IndexedDB 数据、联系人子密钥与旧版 API Key 配置，且不可撤销；不影响当前本机业务数据库。"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={closeClear} disabled={clearing}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void handleClear()} disabled={clearing}>
              {clearing ? '正在删除…' : '永久删除'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="rounded-md border border-danger/25 bg-danger-soft/50 px-3 py-2 text-[11px] leading-relaxed text-ink-soft">
            建议先导出加密备份。清空后无法通过旧密码或浏览器缓存恢复数据。
          </div>
          <Input
            label="输入确认短语"
            value={clearPhrase}
            onChange={(event) => setClearPhrase(event.target.value)}
            placeholder="清空旧版数据"
            hint="必须完整输入「清空旧版数据」"
            disabled={clearing}
          />
          {clearError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {clearError}
            </p>
          ) : null}
        </div>
      </Dialog>
      <Dialog
        open={legacyOpen}
        onClose={() => {
          if (!legacyClearing) setLegacyOpen(false)
        }}
        title="清理旧版业务数据"
        description="只清理 IndexedDB 中旧版联系人、会话、消息、报告等业务表；不会删除整个数据库。"
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setLegacyOpen(false)} disabled={legacyClearing}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => void handleLegacyCleanup()}
              disabled={
                legacyChecking ||
                legacyClearing ||
                !legacyStatus?.canCleanup ||
                legacyPhrase.trim() !== '清理旧版业务数据'
              }
            >
              {legacyClearing ? '正在清理…' : '永久清理旧版业务数据'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {legacyChecking ? (
            <p className="flex items-center gap-2 text-[11px] text-ink-muted">
              <Spinner size={14} />
              正在检测旧版业务数据…
            </p>
          ) : null}

          {legacyStatus ? (
            <>
              <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
                <p className="text-[12px] font-medium text-ink">
                  {legacyStatus.total > 0
                    ? `检测到 ${legacyStatus.total} 条旧版业务记录`
                    : '没有检测到旧版业务数据'}
                </p>
                {legacyStatus.total > 0 ? (
                  <ul
                    data-slot="scroll"
                    className="mt-1 flex max-h-32 flex-col gap-0.5 overflow-y-auto text-[10px] text-ink-muted"
                  >
                    {Object.entries(legacyStatus.stores).map(([store, count]) => (
                      <li key={store}>
                        <span className="text-ink-soft">{LEGACY_STORE_LABELS[store] ?? store}</span>{' '}
                        · {count} 条
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>

              <div className="rounded-md border border-line px-3 py-2 text-[10px] leading-relaxed text-ink-muted">
                保留项：设备密钥、保险库元数据、迁移标记与全部表结构（RABK v1
                备份恢复仍可用）。独立的 relation_ai_secrets 不受影响。
              </div>

              {!legacyStatus.canCleanup ? (
                <p role="alert" className="text-[11px] leading-relaxed text-warn">
                  {legacyStatus.reason || '当前不满足清理条件。'}
                </p>
              ) : (
                <>
                  <div className="rounded-md border border-danger/25 bg-danger-soft/50 px-3 py-2 text-[11px] leading-relaxed text-ink-soft">
                    清理后旧版业务记录无法恢复；请确认已迁移完成，并已导出需要的 RABK 备份。
                  </div>
                  <Input
                    label="输入确认短语"
                    value={legacyPhrase}
                    onChange={(event) => setLegacyPhrase(event.target.value)}
                    placeholder="清理旧版业务数据"
                    hint="必须完整输入「清理旧版业务数据」"
                    disabled={legacyClearing}
                  />
                </>
              )}
            </>
          ) : null}

          {legacyError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {legacyError}
            </p>
          ) : null}
        </div>
      </Dialog>
    </>
  )
}
