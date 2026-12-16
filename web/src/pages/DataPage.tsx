import { PageHeader } from '@/components/common/PageHeader'
import { CloudBackupPanel } from '@/features/cloud-backup/CloudBackupPanel'
import { DataManagementPanel } from '@/features/data-management/DataManagementPanel'
import { LocalMigrationPanel } from '@/features/local-migration/LocalMigrationPanel'

/**
 * 数据管理页：本机全量备份与跨设备恢复、旧版本数据迁移与旧版本机数据清理。
 * 隐私与数据说明已合并到右上角帮助面板，这里只放可执行操作。
 */
export function DataPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow="数据管理"
        title="数据与备份"
        description="联系人与聊天记录保存在本机；需要换电脑时导出加密备份并导入恢复。"
        accent="amber"
      />

      <CloudBackupPanel />

      <details className="surface-plain rounded-lg p-4">
        <summary className="cursor-pointer text-sm font-semibold text-ink">
          旧版本数据迁移与备份
        </summary>
        <div className="mt-4 flex flex-col gap-5">
          <LocalMigrationPanel />
          <DataManagementPanel />
        </div>
      </details>
    </div>
  )
}
