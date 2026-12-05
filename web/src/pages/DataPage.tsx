import { PageHeader } from '@/components/common/PageHeader'
import { Card } from '@/components/ui/Card'
import { ThemeSwitcher } from '@/components/layout/ThemeSwitcher'
import { CloudBackupPanel } from '@/features/cloud-backup/CloudBackupPanel'
import { DataManagementPanel } from '@/features/data-management/DataManagementPanel'
import { LocalMigrationPanel } from '@/features/local-migration/LocalMigrationPanel'

/**
 * 数据管理页：本机全量备份与跨设备恢复、旧版本数据迁移与旧版本机数据清理。
 * 隐私与数据说明已合并到右上角帮助面板，这里只放可执行操作。
 */
export function DataPage() {
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        eyebrow="数据管理"
        title="数据与备份"
        description="联系人与聊天记录保存在本机；需要换电脑时导出加密备份并导入恢复。"
        accent="amber"
      />
      <Card className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between" tone="amber">
        <div className="flex flex-col gap-1">
          <h2 className="text-sm font-semibold text-ink">外观与主题</h2>
          <p className="max-w-xl text-[13px] leading-relaxed text-ink-muted text-pretty">
            仅保存在本机浏览器。
          </p>
        </div>
        <ThemeSwitcher size="md" showLabels />
      </Card>
      <CloudBackupPanel />
      <details className="rounded-xl border border-line p-4">
        <summary className="cursor-pointer text-sm font-semibold text-ink">旧版本数据迁移与备份</summary>
        <div className="mt-4 flex flex-col gap-5">
          <LocalMigrationPanel />
          <DataManagementPanel />
        </div>
      </details>
    </div>
  )
}
