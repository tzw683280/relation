import { Link } from 'react-router-dom'

import { routes } from '@/constants/navigation'
import { linkButtonClass } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { BrandMark } from '@/components/layout/Sidebar'

export function NotFoundPage() {
  return (
    <div className="paper-grain flex min-h-dvh flex-col items-center justify-center gap-5 px-4 text-center">
      <div className="flex items-center gap-2.5">
        <BrandMark />
        <span className="text-sm font-semibold tracking-[0.08em] text-ink">RELATION</span>
      </div>
      <p className="font-mono text-[11px] tracking-[0.3em] text-ink-muted">404</p>
      <h1 className="text-2xl font-semibold tracking-tight text-ink">这个页面不存在</h1>
      <p className="max-w-sm text-[13px] text-ink-muted text-pretty">
        链接可能已失效，或路由尚未建立。你的本地数据不受影响。
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Link to={routes.workbench} className={linkButtonClass('primary', 'md')}>
          <Icon name="home" size={16} />
          返回工作台
        </Link>
        <Link to={routes.contacts} className={linkButtonClass('secondary', 'md')}>
          联系人目录
        </Link>
      </div>
    </div>
  )
}
