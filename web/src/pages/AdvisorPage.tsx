import { Link, useSearchParams } from 'react-router-dom'

import { routes } from '@/constants/navigation'
import { linkButtonClass } from '@/components/ui/Button'
import { PageHeader } from '@/components/common/PageHeader'
import { AdvisorWorkbench } from '@/features/advisor/AdvisorWorkbench'

export function AdvisorPage() {
  const [params] = useSearchParams()
  const contactId = params.get('contactId')
  return (
    <>
      <PageHeader
        eyebrow="沟通顾问"
        title="有边界的沟通建议"
        description="读取关系档案或报告，帮你理清困境并给出可直接使用的回复。"
        accent="lilac"
        actions={
          <Link to={routes.analysis} className={linkButtonClass('secondary', 'md')}>
            查看分析报告
          </Link>
        }
      />

      <AdvisorWorkbench initialContactId={contactId} />
    </>
  )
}
