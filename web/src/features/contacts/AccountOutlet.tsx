import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTodoBadgeStore } from '@/features/todos/store'
import { Link, Outlet, useLocation } from 'react-router-dom'
import { PlatformSwitcher } from '@/components/layout/Topbar'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { routes, metaForPath } from '@/constants/navigation'
import { PageHeader } from '@/components/common/PageHeader'
import { requireToken } from '@/features/auth/store'
import { maskedWechatAccount } from '@/features/import/wechat'
import { maskUin } from '@/features/import/qq'
import { apiRequest } from '@/lib/api-client'
import { type Platform, platformLabels } from '@/store/usePlatformStore'
import { type AccountView, detectViewAccount } from './account-view'

// Mounted only around the current platform's directory, dashboard and history.
// Explicit offline choices are ephemeral and never used as import credentials.
export function AccountOutlet({ platform }: { platform: Platform }) {
  const { pathname } = useLocation()
  const [account, setAccount] = useState<string | null>()
  const [manual, setManual] = useState('')
  const [offline, setOffline] = useState<string[]>([])
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(true)
  const [verifiedPath, setVerifiedPath] = useState('')
  const request = useRef<AbortController | null>(null)
  const current = useRef<string | null | undefined>(undefined)
  const label = platformLabels[platform]
  const mask = platform === 'wechat' ? maskedWechatAccount : maskUin

  const verify = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const signal = controller.signal
    setChecking(true)
    let next: string | null = null
    let message = ''
    try {
      next = await detectViewAccount(
        requireToken(),
        platform,
        AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      )
    } catch {
      message = '本机助手暂时不可用，请重新检测。'
    }
    if (signal.aborted) return false
    const same = current.current === next
    current.current = next
    if (!same) setManual('')
    setAccount(next)
    setError(message)
    if (!next) {
      try {
        const data = await apiRequest<{ accounts: string[] }>(
          '/api/v1/contacts/source-accounts?platform=' + platform,
          { token: requireToken() },
        )
        if (!signal.aborted) setOffline(data.accounts)
      } catch {
        if (!signal.aborted) {
          setOffline([])
          setError('无法读取已保存的账号，请检查本机 API 后重试。')
        }
      }
    }
    if (signal.aborted) return false
    setVerifiedPath(pathname)
    setChecking(false)
    return same
  }, [platform, pathname])

  useEffect(() => {
    let timer: number
    const check = () => {
      window.clearTimeout(timer)
      if (document.visibilityState === 'visible') timer = window.setTimeout(() => void verify(), 0)
    }
    check()
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    return () => {
      window.clearTimeout(timer)
      request.current?.abort()
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
    }
  }, [verify])

  const view = manual || (account ? 'account:' + account : '')
  useLayoutEffect(() => {
    if (!view) return
    useTodoBadgeStore.setState({ view })
    void useTodoBadgeStore.getState().refresh()
    return useTodoBadgeStore.getState().reset
  }, [view])
  const context = useMemo<AccountView>(
    () => ({ view, live: !!account && !manual, verify, follow: () => setManual('') }),
    [view, account, manual, verify],
  )
  return (
    <>
      {!view && (
        <PageHeader
          title={metaForPath(pathname).title}
          description={checking ? undefined : '请选择当前账号，或查看已保存在本机的档案。'}
        />
      )}
      <div className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
        {pathname === routes.contacts && <PlatformSwitcher />}
        <span role="status">
          {checking
            ? '正在核对账号…'
            : account
              ? label + ' · ' + mask(account)
              : error || '无法确认当前' + label + '账号，请在导入页核对。'}
        </span>
        <Button variant="ghost" size="sm" disabled={checking} onClick={() => void verify()}>
          重新检测
        </Button>
        {!account && !checking && (
          <Link className={linkButtonClass('secondary', 'sm')} to={routes.import}>
            连接{label}
          </Link>
        )}
        {platform === 'wechat' && (
          <Button
            size="sm"
            variant={manual === 'local' ? 'secondary' : 'ghost'}
            aria-pressed={manual === 'local'}
            disabled={checking}
            onClick={() => setManual(manual === 'local' ? '' : 'local')}
          >
            文件与未绑定资料
          </Button>
        )}
        {manual && account && (
          <Button size="sm" variant="ghost" onClick={() => setManual('')}>
            回到当前账号
          </Button>
        )}
      </div>
      {!account && !checking && offline.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
          离线查看本机档案
          {offline.map((id, index) => (
            <Button
              key={id}
              variant={manual === 'account:' + id ? 'primary' : 'secondary'}
              aria-pressed={manual === 'account:' + id}
              size="sm"
              onClick={() => setManual('account:' + id)}
            >
              {label} {index + 1} · {mask(id)}
            </Button>
          ))}
        </div>
      )}
      {view && (
        <div className={checking || verifiedPath !== pathname ? 'hidden' : 'contents'}>
          <Outlet key={view} context={context} />
        </div>
      )}
    </>
  )
}
