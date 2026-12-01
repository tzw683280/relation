import { linkButtonClass } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Icon } from '@/components/ui/Icon'
import { PageHeader } from '@/components/common/PageHeader'
import { AnalysisWorkbench } from '@/features/analysis/AnalysisWorkbench'
import { useHelpStore } from '@/store/useHelpStore'

export function AnalysisPage() {
  const openHelp = useHelpStore((state) => state.openHelp)
  return (
    <>
      <PageHeader
        eyebrow="关系分析"
        title="上传聊天文件，生成可回查的关系报告"
        description="支持微信、QQ 等导出的聊天文件，也可从联系人详情直接生成。"
        accent="mist"
        actions={
          <button
            type="button"
            onClick={() => openHelp('usage')}
            className={linkButtonClass('secondary', 'md')}
          >
            查看使用说明
          </button>
        }
      />

      <AnalysisWorkbench />

      <Card tone="muted" className="flex items-start gap-2 p-4">
        <Icon name="alert" size={14} className="mt-0.5 text-warn" />
        <p className="text-[11px] leading-relaxed text-ink-muted text-pretty">
          报告是对聊天记录的有限解读，不是心理测量，也不构成对任何人的判断。
          <button
            type="button"
            onClick={() => openHelp('usage')}
            className="ml-1 text-accent hover:underline"
          >
            了解证据规则
          </button>
        </p>
      </Card>
    </>
  )
}
