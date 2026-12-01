import { useEffect, useMemo, useRef } from 'react'

import { PageHeader } from '@/components/common/PageHeader'
import { Card } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { Select } from '@/components/ui/Input'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { useToast } from '@/components/ui/Toast'
import { localModels } from '@/constants/model-catalog'
import {
  featureDescriptions,
  featureIds,
  featureLabels,
  providers,
  providerName,
  type FeatureId,
} from '@/constants/providers'
import { useAuthStore } from '@/features/auth/store'
import { AssistantPairingCard } from '@/features/local-assistant/PairingCard'
import { useLocalEngineStatus } from '@/features/local-engine/status'
import { useModelCatalog } from '@/features/model-catalog/store'
import { ProviderConfigCard } from '@/features/provider-settings/ProviderConfigCard'
import { saveProviderConfig } from '@/features/provider-settings/storage'
import { useProviderSettings } from '@/features/provider-settings/store'
import { useHelpStore } from '@/store/useHelpStore'

/**
 * 模型接入：一个供应商一份 Key，可挂多个模型，并为不同功能指定默认模型。
 * 页面只负责操作；详细说明集中在右上角帮助面板。
 */
export function ModelsPage() {
  const openHelp = useHelpStore((state) => state.openHelp)
  const configs = useProviderSettings((state) => state.configs)
  const orphaned = useProviderSettings((state) => state.orphaned)
  const featureDefaults = useProviderSettings((state) => state.featureDefaults)
  const status = useProviderSettings((state) => state.status)
  const load = useProviderSettings((state) => state.load)
  const setFeatureDefault = useProviderSettings((state) => state.setFeatureDefault)
  const ensureLocal = useModelCatalog((state) => state.ensureLocal)
  const authStatus = useAuthStore((state) => state.status)
  const { status: engineStatus } = useLocalEngineStatus()
  const toast = useToast()
  const recoveredRef = useRef(false)

  useEffect(() => {
    for (const provider of providers) ensureLocal(provider.id)
  }, [ensureLocal])

  // 凭据读取依赖登录态：登录恢复后再读取，退出登录时清掉内存摘要，避免显示上一个账号的状态。
  useEffect(() => {
    if (authStatus !== 'authenticated') {
      useProviderSettings.getState().reset()
      return
    }
    void load()
  }, [authStatus, load])

  // 换端口/换地址后静默恢复：凭据仍在管理器里，重建当前地址的模型配置，不打扰用户。
  useEffect(() => {
    if (recoveredRef.current || status !== 'ready' || engineStatus !== 'online') return
    if (orphaned.length === 0) return
    recoveredRef.current = true
    void (async () => {
      try {
        for (const providerId of orphaned) {
          const fallback = localModels(providerId).find(
            (model) => !model.inputModalities.includes('image'),
          )
          if (!fallback) continue
          await saveProviderConfig({
            providerId,
            apiKey: '',
            keepExistingKey: true,
            model: fallback.modelId,
          })
        }
        await load()
      } catch {
        // 恢复失败不弹提示；用户仍可正常保存，Key 不会丢失。
      }
    })()
  }, [engineStatus, load, orphaned, status])

  const configured = useMemo(
    () => providers.filter((provider) => Boolean(configs[provider.id])),
    [configs],
  )

  async function handleFeatureChange(feature: FeatureId, value: string) {
    const [providerId, model] = value.split('|')
    if (!providerId || !model) return
    try {
      await setFeatureDefault(feature, { providerId: providerId as typeof providers[number]['id'], model })
      toast.show({ title: `${featureLabels[feature]}默认模型已更新`, tone: 'success' })
    } catch (cause) {
      toast.show({
        title: '默认模型保存失败',
        description: cause instanceof Error ? cause.message : '未知错误',
        tone: 'danger',
      })
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow="模型"
        title="模型接入"
        description="一个供应商一份 API Key，可为不同功能指定模型。"
        accent="amber"
        actions={
          <button
            type="button"
            onClick={() => openHelp('usage')}
            className="text-[13px] text-accent hover:underline"
          >
            查看说明
          </button>
        }
      />

      <AssistantPairingCard onPaired={() => void load()} />

      <Card tone="muted" className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <p className="text-[13px] text-ink-soft">
          模型请求由本机助手读取 API Key 并直连供应商；Key 不上传云端，也不进入日志、备份或界面。
        </p>
        <button
          type="button"
          onClick={() => openHelp('privacy')}
          className="text-[13px] text-accent hover:underline"
        >
          数据与隐私
        </button>
      </Card>

      <div className="grid gap-4 sm:grid-cols-2">
        {providers.map((provider) => (
          <ProviderConfigCard key={provider.id} provider={provider} />
        ))}
      </div>

      <section className="flex flex-col gap-3">
        <SectionHeading
          title="功能默认模型"
          description="未指定时使用第一个已配置供应商的默认模型。"
          level={2}
        />
        <Card className="flex flex-col gap-4 p-4">
          {status === 'loading' ? <p className="text-sm text-ink-muted">读取配置…</p> : null}
          {status === 'error' ? (
            <p className="text-sm text-danger">
              读取本机模型配置失败：请确认本机助手已运行并与当前账号配对，然后刷新页面重试。
            </p>
          ) : null}
          {status !== 'loading' && configured.length === 0 ? (
            <EmptyState
              title="还没有已配置的供应商"
              description="保存 API Key 后即可在此指定默认模型。"
            />
          ) : (
            <div className="grid gap-4 sm:grid-cols-3">
              {featureIds.map((feature) => {
                const selection = featureDefaults[feature]
                const value = selection ? `${selection.providerId}|${selection.model}` : ''
                return (
                  <Select
                    key={feature}
                    label={featureLabels[feature]}
                    hint={featureDescriptions[feature]}
                    value={value}
                    onChange={(event) => void handleFeatureChange(feature, event.target.value)}
                  >
                    <option value="">未指定</option>
                    {configured.map((provider) => {
                      const config = configs[provider.id]
                      if (!config) return null
                      const models = config.models.length > 0 ? config.models : [config.model]
                      return (
                        <optgroup key={provider.id} label={provider.name}>
                          {models.map((model) => (
                            <option key={model} value={`${provider.id}|${model}`}>
                              {provider.name} · {model}
                            </option>
                          ))}
                        </optgroup>
                      )
                    })}
                  </Select>
                )
              })}
            </div>
          )}
          {configured.length > 0 ? (
            <p className="text-xs text-ink-muted">
              当前解析：
              {featureIds
                .map((feature) => {
                  const selection = featureDefaults[feature]
                  return `${featureLabels[feature]} ${
                    selection ? `${providerName(selection.providerId)} / ${selection.model}` : '未指定'
                  }`
                })
                .join('；')}
            </p>
          ) : null}
        </Card>
      </section>

      <Card tone="muted" className="px-4 py-3">
        <p className="text-xs text-ink-muted">
          模型清单由 Relation 统一维护，所有用户看到的模型 ID 与能力信息一致。是否可调用取决于你自己的
          API Key 与账号权限，可在模型列表中测试当前账号。
        </p>
      </Card>
    </div>
  )
}
