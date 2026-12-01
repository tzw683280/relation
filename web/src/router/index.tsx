import { Route, Routes } from 'react-router-dom'

import { AppShell } from '@/components/layout/AppShell'
import { WorkbenchPage } from '@/pages/WorkbenchPage'
import { ImportPage } from '@/pages/ImportPage'
import { ContactsPage } from '@/pages/ContactsPage'
import { TodosPage } from '@/pages/TodosPage'
import { ContactDetailPage } from '@/pages/ContactDetailPage'
import { AnalysisPage } from '@/pages/AnalysisPage'
import { AdvisorPage } from '@/pages/AdvisorPage'
import { ModelsPage } from '@/pages/ModelsPage'
import { DataPage } from '@/pages/DataPage'
import { NotFoundPage } from '@/pages/NotFoundPage'

/** 主页面 + 联系人详情 + 404。路由集中定义，便于测试与导航元数据对齐。 */
export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<WorkbenchPage />} />
        <Route path="import" element={<ImportPage />} />
        <Route path="contacts" element={<ContactsPage />} />
        <Route path="contacts/:contactId" element={<ContactDetailPage />} />
        <Route path="todos" element={<TodosPage />} />
        <Route path="analysis" element={<AnalysisPage />} />
        <Route path="advisor" element={<AdvisorPage />} />
        <Route path="models" element={<ModelsPage />} />
        <Route path="data" element={<DataPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
