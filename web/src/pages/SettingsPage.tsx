import { useEffect, useState } from 'react'
import { useAppearance } from '@/store/useAppearance'
import { Link, useNavigate } from 'react-router-dom'

import { PageHeader } from '@/components/common/PageHeader'
import { Icon, type IconName } from '@/components/ui/Icon'
import { routes } from '@/constants/navigation'
import { getAssistantStatus, type AssistantStatus } from '@/lib/local-assistant/client'
import { useHelpStore } from '@/store/useHelpStore'
import { usePlatformStore, type Platform } from '@/store/usePlatformStore'

const groups: Array<{
  title: string
  items: Array<{ icon: IconName; title: string; description: string; to: string }>
}> = [
  {
    title: '分析与模型',
    items: [
      {
        icon: 'models',
        title: '模型与 API Key',
        description: '管理供应商、凭据状态和功能使用的模型。',
        to: routes.models,
      },
    ],
  },
  {
    title: '本机数据',
    items: [
      {
        icon: 'database',
        title: '数据、备份与恢复',
        description: '导出加密备份、恢复数据或迁移旧版本记录。',
        to: routes.data,
      },
    ],
  },
]

const rowClass =
  'flex w-full items-center gap-4 px-4 py-4 text-left transition-colors hover:bg-surface-muted sm:px-5'

function AppearanceSettings() {
  const { reduced, glass, change } = useAppearance()
  return (
    <section className="appearance-settings space-y-2.5">
      <h2 className="text-sm font-semibold text-ink">外观</h2>
      <div className="surface-plain rounded-lg divide-y divide-line">
        <label className="flex cursor-pointer items-center justify-between px-4 py-3.5 text-sm font-medium">
          减少透明度
          <input
            type="checkbox"
            role="switch"
            checked={reduced}
            onChange={(e) => change({ reduced: e.currentTarget.checked })}
          />
        </label>
        <label className="appearance-level flex items-center justify-between gap-4 px-4 py-3.5 text-sm">
          玻璃透明度
          <input
            type="range"
            disabled={reduced}
            aria-label="玻璃透明度"
            min="0"
            max="100"
            value={glass}
            aria-valuetext={glass + '%'}
            className="min-w-12 max-w-48 flex-1"
            onChange={(e) => change({ glass: e.currentTarget.valueAsNumber })}
          />
          <span className="w-10 text-right text-xs text-ink-muted tabular-nums">
            {reduced ? '关闭' : glass + '%'}
          </span>
        </label>
      </div>
    </section>
  )
}

export function SettingsPage() {
  const navigate = useNavigate()
  const setPlatform = usePlatformStore((state) => state.setPlatform)
  const openHelp = useHelpStore((state) => state.openHelp)
  const [assistant, setAssistant] = useState<AssistantStatus | null>(null)
  useEffect(() => {
    let active = true
    void getAssistantStatus().then((status) => {
      if (active) setAssistant(status)
    })
    return () => {
      active = false
    }
  }, [])
  const openConnection = (platform: Platform) => {
    setPlatform(platform)
    void navigate(routes.import)
  }

  return (
    <>
      <PageHeader title="设置" description="管理本机连接、分析模型和数据。" />
      <div className="settings-groups grid items-start gap-6 xl:grid-cols-2">
        <AppearanceSettings />
        {groups.map((group) => (
          <section key={group.title} className="space-y-2.5">
            <h2 className="text-sm font-semibold text-ink">{group.title}</h2>
            <div className="divide-y divide-line rounded-lg border border-line bg-surface">
              {group.items.map((item) => (
                <Link key={item.to} to={item.to} className={rowClass}>
                  <Icon name={item.icon} size={19} className="text-accent" />
                  <span className="flex-1">
                    <span className="block font-medium">{item.title}</span>
                    <span className="block text-sm text-ink-muted">{item.description}</span>
                  </span>
                  <Icon name="chevronRight" size={15} className="text-ink-muted" />
                </Link>
              ))}
            </div>
          </section>
        ))}
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">聊天连接</h2>
            <span role="status" className="text-xs text-ink-muted">
              {!assistant
                ? '正在检查本机助手'
                : assistant.reachable
                  ? assistant.paired
                    ? '本机助手已连接 · 已绑定'
                    : '本机助手在线 · 尚未绑定'
                  : '本机助手未连接'}
            </span>
          </div>
          <div className="divide-y divide-line rounded-lg border border-line bg-surface">
            <button type="button" className={rowClass} onClick={() => openConnection('wechat')}>
              <Icon name="chat" className="text-accent" />
              <span className="flex-1">微信连接与导入</span>
              <Icon name="chevronRight" size={15} />
            </button>
            <button type="button" className={rowClass} onClick={() => openConnection('qq')}>
              <Icon name="chat" className="text-accent" />
              <span className="flex-1">QQ 连接与导入</span>
              <Icon name="chevronRight" size={15} />
            </button>
          </div>
        </section>
        <section className="space-y-2.5">
          <h2 className="text-sm font-semibold text-ink">运行与隐私</h2>
          <div className="rounded-lg border border-line bg-surface">
            <button type="button" className={rowClass} onClick={() => openHelp('usage')}>
              <Icon name="help" className="text-accent" />
              <span className="flex-1">帮助与隐私说明</span>
              <Icon name="chevronRight" size={15} />
            </button>
          </div>
        </section>
      </div>
    </>
  )
}
