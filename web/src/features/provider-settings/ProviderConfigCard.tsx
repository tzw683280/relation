import { useEffect, useMemo, useState } from 'react'

import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { Input, Select } from '@/components/ui/Input'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { Spinner } from '@/components/ui/Spinner'
import { useToast } from '@/components/ui/Toast'
import { sourceLabel, splitByModality, type ModelMeta } from '@/constants/model-catalog'
import type { ProviderInfo } from '@/constants/providers'
import { useAuthStore } from '@/features/auth/store'
import { catalogFor, useModelCatalog } from '@/features/model-catalog/store'
import { modelsEndpoint } from '@/features/provider-settings/connection'
import { loadProviderConfig } from '@/features/provider-settings/storage'
import { useProviderSettings } from '@/features/provider-settings/store'
import {
  checkModelAccess,
  clearProviderModelAccess,
  listModelAccess,
  modelAccessLabels,
  saveModelAccess,
  untestedAccess,
  type ModelAccessRecord,
  type ModelAccessStatus,
} from '@/features/provider-settings/verification'

function capabilityTags(model: ModelMeta): string[] {
  const tags: string[] = [model.inputModalities.includes('image') ? '视觉' : '文本']
  if (model.isFree) tags.push('免费')
  if (model.contextWindow) tags.push(`${Math.round(model.contextWindow / 1000)}k 上下文`)
  if (model.supportsThinking) tags.push('思考模式')
  if (model.supportsStructuredOutput) tags.push('结构化输出')
  return tags
}

function accessTone(status: ModelAccessStatus) {
  if (status === 'ok') return 'success' as const
  if (status === 'no_permission') return 'danger' as const
  if (status === 'quota' || status === 'error') return 'warn' as const
  return 'outline' as const
}

interface ProviderConfigCardProps {
  provider: ProviderInfo
}

/**
 * 单个供应商的配置入口：一份 Key + 多个模型。
 * 对话框中不预填、不回显已保存的 Key。
 */
export function ProviderConfigCard({ provider }: ProviderConfigCardProps) {
  const summary = useProviderSettings((state) => state.configs[provider.id])
  const save = useProviderSettings((state) => state.save)
  const remove = useProviderSettings((state) => state.remove)
  const test = useProviderSettings((state) => state.test)
  const byProvider = useModelCatalog((state) => state.byProvider)
  const ensureLocal = useModelCatalog((state) => state.ensureLocal)
  const refreshModels = useModelCatalog((state) => state.refresh)
  const registerConfigured = useModelCatalog((state) => state.registerConfigured)
  const toast = useToast()

  const catalog = catalogFor(byProvider, provider.id)

  useEffect(() => {
    ensureLocal(provider.id)
    registerConfigured(provider.id, summary?.models ?? [])
  }, [ensureLocal, registerConfigured, provider.id, summary?.models])

  const [open, setOpen] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [defaultModel, setDefaultModel] = useState('')
  const [search, setSearch] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [busyAction, setBusyAction] = useState<'save' | 'delete' | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testConsentOpen, setTestConsentOpen] = useState(false)
  const [, refreshAccess] = useState(0)
  const [checkTarget, setCheckTarget] = useState<string | null>(null)
  const [checkingModel, setCheckingModel] = useState<string | null>(null)
  const user = useAuthStore((state) => state.user)

  // 每次渲染读取本机检测结果；refreshAccess 用于在检测或清除后触发刷新。
  const access: Record<string, ModelAccessRecord> = user
    ? listModelAccess(user.id, provider.id)
    : {}

  const { text: textModels, vision: visionModels } = useMemo(
    () => splitByModality(catalog.models),
    [catalog.models],
  )

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return textModels
    return textModels.filter(
      (model) =>
        model.modelId.toLowerCase().includes(keyword) ||
        model.displayName.toLowerCase().includes(keyword),
    )
  }, [search, textModels])

  function openDialog() {
    const initial = summary?.models?.length
      ? [...summary.models]
      : summary?.model
        ? [summary.model]
        : textModels[0]
          ? [textModels[0].modelId]
          : []
    setApiKey('')
    setSelected(initial)
    setDefaultModel(summary?.model || initial[0] || '')
    setSearch('')
    setError(null)
    setConfirmingDelete(false)
    setOpen(true)
  }

  function toggleModel(modelId: string, checked: boolean) {
    setSelected((prev) => {
      const next = checked ? [...new Set([...prev, modelId])] : prev.filter((id) => id !== modelId)
      if (!next.includes(defaultModel)) {
        setDefaultModel(next[0] ?? '')
      }
      return next
    })
  }

  async function handleSave() {
    if (selected.length === 0) {
      setError('至少选择一个模型')
      return
    }
    setBusy(true)
    setBusyAction('save')
    setError(null)
    try {
      const effectiveKey = apiKey.trim()
      if (!effectiveKey) {
        // 留空表示沿用本机已有 Key：只更新模型配置，不读取、不重写明文。
        const existing = await useProviderSettings.getState().read(provider.id)
        if (!existing) {
          setError('请填写 API Key')
          return
        }
      }
      await save({
        providerId: provider.id,
        apiKey: effectiveKey,
        keepExistingKey: !effectiveKey,
        model: defaultModel || selected[0] || '',
        models: selected,
      })
      registerConfigured(provider.id, selected)
      if (user) {
        clearProviderModelAccess(user.id, provider.id)
        refreshAccess((value) => value + 1)
      }
      toast.show({ title: `${provider.name} 配置已保存`, tone: 'success' })
      setOpen(false)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '保存失败'
      setError(message)
      toast.show({ title: `${provider.name} 保存失败`, description: message, tone: 'danger' })
    } finally {
      setBusy(false)
      setBusyAction(null)
    }
  }

  async function handleDelete() {
    setBusy(true)
    setBusyAction('delete')
    setError(null)
    try {
      await remove(provider.id)
      if (user) {
        clearProviderModelAccess(user.id, provider.id)
        refreshAccess((value) => value + 1)
      }
      toast.show({ title: `${provider.name} 配置已删除`, tone: 'info' })
      setOpen(false)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '删除失败'
      setError(message)
      toast.show({ title: `${provider.name} 删除失败`, description: message, tone: 'danger' })
    } finally {
      setBusy(false)
      setBusyAction(null)
    }
  }

  async function handleTest() {
    setTesting(true)
    try {
      const result = await test(provider.id)
      toast.show({
        title: result.ok ? `${provider.name} 连接正常（${result.latencyMs}ms）` : '连接测试失败',
        description: result.ok ? undefined : result.message,
        tone: result.ok ? 'success' : 'danger',
      })
    } catch (cause) {
      toast.show({
        title: '连接测试失败',
        description: cause instanceof Error ? cause.message : '未知错误',
        tone: 'danger',
      })
    } finally {
      setTesting(false)
    }
  }

  async function handleCheckModel(modelId: string) {
    if (!user) {
      toast.show({ title: '请先登录后再测试当前账号', tone: 'warn' })
      return
    }
    setCheckTarget(null)
    setCheckingModel(modelId)
    try {
      const config = await loadProviderConfig(provider.id)
      if (!config) {
        toast.show({ title: '该供应商还没有保存 API Key', tone: 'warn' })
        return
      }
      const record = await checkModelAccess(config, modelId)
      saveModelAccess(user.id, provider.id, modelId, record)
      refreshAccess((value) => value + 1)
      toast.show({
        title: modelAccessLabels[record.status],
        description: record.message || undefined,
        tone: record.status === 'ok' ? 'success' : 'warn',
      })
    } catch (cause) {
      toast.show({
        title: '模型检测失败',
        description: cause instanceof Error ? cause.message : '未知错误',
        tone: 'danger',
      })
    } finally {
      setCheckingModel(null)
    }
  }

  const statusTone =
    catalog.status === 'synced' ? 'success' : catalog.status === 'failed' ? 'warn' : 'outline'
  const statusText =
    catalog.status === 'synced'
      ? `已刷新供应商模型列表 · ${catalog.models.length} 个模型`
      : catalog.status === 'failed'
        ? '暂时无法读取供应商模型列表，继续使用已确认的内置清单'
        : catalog.status === 'loading'
          ? '正在读取供应商模型列表…'
          : '使用已确认的内置模型清单'

  return (
    <Card className="flex h-full flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-ink">{provider.name}</h3>
            <Badge tone={summary ? 'success' : 'outline'} dot>
              {summary ? '已配置' : '未配置'}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-ink-muted">{provider.vendor}</p>
        </div>
        <Badge tone={statusTone}>
          {catalog.status === 'synced'
            ? '列表已刷新'
            : catalog.status === 'loading'
              ? '读取中'
              : '官方模型'}
        </Badge>
      </div>

      <dl className="flex flex-col gap-2 border-t border-line pt-3 text-[13px]">
        <div className="flex items-center justify-between gap-2">
          <dt className="text-ink-muted">默认模型</dt>
          <dd className="truncate font-mono text-xs text-ink-soft">{summary?.model ?? '—'}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-ink-muted">可选模型</dt>
          <dd className="tabular-nums text-ink-soft">{summary?.models?.length ?? 0} 个</dd>
        </div>
      </dl>

      <p className="text-xs text-ink-muted">{statusText}</p>

      {summary?.keyStorage === 'legacy-indexeddb' ? (
        <p className="rounded-md border border-warn/25 bg-warn-soft px-2.5 py-2 text-[11px] leading-relaxed text-warn">
          该 Key
          仍存放在旧本地存储。请确认本机助手已运行并与当前账号配对，然后重新保存一次，即可迁移到
          Windows 凭据管理器；迁移完成前不会删除旧副本。
        </p>
      ) : null}

      <div className="mt-auto flex flex-wrap gap-2 pt-1">
        <Button size="sm" variant="secondary" onClick={openDialog}>
          配置模型
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!summary || testing}
          onClick={() => setTestConsentOpen(true)}
        >
          {testing ? '测试中…' : '测试 Key 连接'}
        </Button>
      </div>

      <Dialog
        open={testConsentOpen}
        onClose={() => setTestConsentOpen(false)}
        title="测试连接前确认"
        description="只验证 Key 是否可用，不读取任何聊天数据。"
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setTestConsentOpen(false)}>
              取消
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setTestConsentOpen(false)
                void handleTest()
              }}
            >
              授权并测试
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2 text-[13px] text-ink-soft">
          <p className="font-mono text-xs text-ink-muted">GET {modelsEndpoint(provider.id)}</p>
          <p>使用已保存的 API Key 发起一次最小请求，不会发送任何聊天记录。</p>
        </div>
      </Dialog>

      <Dialog
        open={checkTarget !== null}
        onClose={() => setCheckTarget(null)}
        title="测试当前账号的模型可用性"
        description="使用已保存的 Key 发送一次最小测试请求。"
        size="sm"
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setCheckTarget(null)}>
              取消
            </Button>
            <Button
              size="sm"
              onClick={() => {
                if (checkTarget) void handleCheckModel(checkTarget)
              }}
            >
              授权并测试
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2 text-[13px] text-ink-soft">
          <p className="font-mono text-xs text-ink-muted">{checkTarget}</p>
          <p>测试结果只对当前账号有效，不会影响其他用户，也不会删除该模型。</p>
          <p className="text-[11px] text-ink-muted">
            请求会消耗少量 token，费用由你的供应商账号承担。
          </p>
        </div>
      </Dialog>

      <Dialog
        open={open}
        onClose={() => {
          if (!busy) setOpen(false)
        }}
        title={`${provider.name} · 模型配置`}
        description="同一供应商的多个模型共享这份 API Key。"
        size="lg"
        footer={
          <>
            {summary ? (
              confirmingDelete ? (
                <>
                  <span className="mr-auto text-xs text-danger">确认删除该供应商配置？</span>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmingDelete(false)}>
                    取消
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => void handleDelete()}
                  >
                    {busyAction === 'delete' ? '删除中…' : '确认删除'}
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="mr-auto text-danger"
                  onClick={() => setConfirmingDelete(true)}
                >
                  删除配置
                </Button>
              )
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
              取消
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void handleSave()}>
              {busyAction === 'save' ? '保存中…' : '保存配置'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <Input
            type="password"
            label="API Key"
            autoComplete="off"
            spellCheck={false}
            placeholder={summary ? '留空则沿用已保存的 Key' : 'sk-...'}
            hint="保存在本机 Windows 凭据管理器，不上传服务器，也不写入日志或备份。"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
          {summary ? (
            <p className="-mt-2 text-[11px] text-ink-muted">
              当前 Key 只显示「已配置」，不会回显完整内容；如需修改，请直接输入新的 Key。
            </p>
          ) : null}

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-ink-soft">可选模型</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={catalog.status === 'loading'}
                onClick={() => void refreshModels(provider.id)}
              >
                {catalog.status === 'loading' ? <Spinner size={14} /> : null}
                刷新模型列表
              </Button>
            </div>
            <p className="text-xs text-ink-muted">
              {statusText}
              {catalog.status === 'synced' && catalog.fetchedAt
                ? ` · ${new Date(catalog.fetchedAt).toLocaleString()}`
                : ''}
            </p>
            {catalog.status === 'failed' && catalog.message ? (
              <p className="text-xs text-warn">{catalog.message}</p>
            ) : null}

            <Input
              label="搜索模型"
              placeholder="按名称或 model ID 过滤"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />

            <div
              data-slot="scroll"
              className="max-h-64 overflow-y-auto rounded-md border border-line"
            >
              {filtered.length === 0 ? (
                <p className="px-3 py-6 text-center text-sm text-ink-muted">没有匹配的模型</p>
              ) : (
                <div className="option-group">
                  <LiquidIndicator value={selected.join(',')} />
                  <ul className="divide-y divide-line">
                    {filtered.map((model) => {
                      const checked = selected.includes(model.modelId)
                      const check = access[model.modelId] ?? untestedAccess
                      return (
                        <li
                          key={model.modelId}
                          data-selected={checked}
                          className={`option-card mx-1 my-1 flex items-start gap-3 px-3 py-2.5 ${
                            checked ? '' : 'border-transparent bg-transparent shadow-none'
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="mt-1 accent-accent"
                            aria-label={`选择模型 ${model.displayName}`}
                            checked={checked}
                            onChange={(event) => toggleModel(model.modelId, event.target.checked)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm text-ink">{model.displayName}</span>
                              <Badge tone="outline">官方模型</Badge>
                            </div>
                            <p className="font-mono text-[11px] text-ink-muted">{model.modelId}</p>
                            <p className="mt-1 text-xs text-ink-muted">
                              {sourceLabel[model.source]} · {model.description}
                            </p>
                            <div className="mt-1 flex flex-wrap gap-1">
                              {capabilityTags(model).map((tag) => (
                                <Badge key={tag} tone="neutral">
                                  {tag}
                                </Badge>
                              ))}
                            </div>
                            <div className="mt-1.5 flex flex-wrap items-center gap-2">
                              <Badge tone={accessTone(check.status)} dot>
                                {modelAccessLabels[check.status]}
                              </Badge>
                              <button
                                type="button"
                                disabled={!summary || !user || checkingModel !== null}
                                onClick={() => setCheckTarget(model.modelId)}
                                className="text-[11px] text-accent transition-colors hover:text-accent-hover disabled:text-ink-muted disabled:no-underline"
                              >
                                {checkingModel === model.modelId ? '测试中…' : '测试当前账号'}
                              </button>
                            </div>
                          </div>
                          <label className="flex shrink-0 items-center gap-1 text-xs text-ink-muted">
                            <input
                              type="radio"
                              className="accent-accent"
                              name={`default-model-${provider.id}`}
                              aria-label={`设为默认 ${model.displayName}`}
                              checked={defaultModel === model.modelId}
                              disabled={!checked}
                              onChange={() => setDefaultModel(model.modelId)}
                            />
                            默认
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>

            {visionModels.length > 0 ? (
              <div className="rounded-md border border-line bg-surface-muted/50 px-3 py-2">
                <p className="text-xs font-medium text-ink-soft">视觉模型（不用于文本分析）</p>
                <ul className="mt-1 flex flex-col gap-1">
                  {visionModels.map((model) => (
                    <li
                      key={model.modelId}
                      className="flex items-center gap-2 text-xs text-ink-muted"
                    >
                      <Badge tone="neutral">视觉</Badge>
                      <span className="font-mono">{model.modelId}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <Select
              label="该供应商的默认模型"
              value={defaultModel}
              onChange={(event) => setDefaultModel(event.target.value)}
            >
              {textModels
                .filter((model) => selected.includes(model.modelId))
                .map((model) => (
                  <option key={model.modelId} value={model.modelId}>
                    {model.displayName}（{model.modelId}）
                  </option>
                ))}
            </Select>
          </div>

          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
        </div>
      </Dialog>
    </Card>
  )
}
