import { lazy } from 'react'
import { Route, Routes } from 'react-router-dom'

import { AppShell } from '@/components/layout/AppShell'
import { WorkbenchPage } from '@/pages/WorkbenchPage'
import { NotFoundPage } from '@/pages/NotFoundPage'

const ExportPage = lazy(() =>
  import('@/pages/ExportPage').then(({ ExportPage }) => ({ default: ExportPage })),
)
const ImportPage = lazy(() =>
  import('@/pages/ImportPage').then(({ ImportPage }) => ({ default: ImportPage })),
)
const ContactsPage = lazy(() =>
  import('@/pages/ContactsPage').then(({ ContactsPage }) => ({ default: ContactsPage })),
)
const TodosPage = lazy(() =>
  import('@/pages/TodosPage').then(({ TodosPage }) => ({ default: TodosPage })),
)
const ContactDetailPage = lazy(() =>
  import('@/pages/ContactDetailPage').then(({ ContactDetailPage }) => ({
    default: ContactDetailPage,
  })),
)
const AnalysisPage = lazy(() =>
  import('@/pages/AnalysisPage').then(({ AnalysisPage }) => ({ default: AnalysisPage })),
)
const AdvisorPage = lazy(() =>
  import('@/pages/AdvisorPage').then(({ AdvisorPage }) => ({ default: AdvisorPage })),
)
const MemoryPage = lazy(() =>
  import('@/pages/MemoryPage').then(({ MemoryPage }) => ({ default: MemoryPage })),
)
const ModelsPage = lazy(() =>
  import('@/pages/ModelsPage').then(({ ModelsPage }) => ({ default: ModelsPage })),
)
const DataPage = lazy(() =>
  import('@/pages/DataPage').then(({ DataPage }) => ({ default: DataPage })),
)
const SettingsPage = lazy(() =>
  import('@/pages/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })),
)

/** 主页面 + 联系人详情 + 404。路由集中定义，便于测试与导航元数据对齐。 */
export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<WorkbenchPage />} />
        <Route path="export" element={<ExportPage />} />
        <Route path="import" element={<ImportPage />} />
        <Route path="contacts" element={<ContactsPage />} />
        <Route path="contacts/:contactId" element={<ContactDetailPage />} />
        <Route path="todos" element={<TodosPage />} />
        <Route path="analysis" element={<AnalysisPage />} />
        <Route path="advisor" element={<AdvisorPage />} />
        <Route path="memory" element={<MemoryPage />} />
        <Route path="models" element={<ModelsPage />} />
        <Route path="data" element={<DataPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
