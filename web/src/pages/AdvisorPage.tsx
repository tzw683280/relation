import { useSearchParams } from 'react-router-dom'

import { PageHeader } from '@/components/common/PageHeader'
import { AdvisorWorkbench } from '@/features/advisor/AdvisorWorkbench'

export function AdvisorPage() {
  const [params] = useSearchParams()
  const contactId = params.get('contactId')
  return (
    <>
      <PageHeader
        title="沟通顾问"
        description="关联一份关系报告，和顾问持续讨论你的沟通问题。"
        accent="lilac"
      />

      <AdvisorWorkbench key={contactId ?? 'select'} initialContactId={contactId} />
    </>
  )
}
