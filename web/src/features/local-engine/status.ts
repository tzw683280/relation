import { useCallback, useEffect, useRef, useState } from 'react'

import { useAuthStore } from '@/features/auth/store'
import { getAssistantStatus } from '@/lib/local-assistant/client'

export type LocalEngineStatus =
  'checking' | 'online' | 'unpaired' | 'mismatch' | 'offline' | 'signed-out'

/**
 * 自动检测 Relation 本机助手是否可用、是否已与当前账号配对。
 *
 * - 首次挂载、页面重新可见/聚焦时检测；
 * - 每 30 秒轻量轮询一次，助手重启或配对后无需刷新页面即可恢复；
 * - 只调用本机 /pair/status，不读取密钥，不产生任何供应商费用。
 */
export function useLocalEngineStatus() {
  const authStatus = useAuthStore((state) => state.status)
  const [status, setStatus] = useState<LocalEngineStatus>('checking')
  const [accountEmail, setAccountEmail] = useState<string | null>(null)
  const [detail, setDetail] = useState<string | null>(null)

  const revision = useRef(0)
  const check = useCallback(async () => {
    const request = ++revision.current
    // 先让出一次事件循环，避免在 effect 内同步触发状态更新。
    await Promise.resolve()
    if (authStatus !== 'authenticated') {
      setStatus('signed-out')
      setAccountEmail(null)
      setDetail(null)
      return
    }
    const info = await getAssistantStatus()
    if (request !== revision.current) return
    setAccountEmail(info.accountEmail)
    setDetail(info.error ?? null)
    if (!info.reachable) {
      setStatus('offline')
      return
    }
    if (!info.paired || info.credentialStore !== 'available') {
      setStatus('unpaired')
      return
    }
    const currentEmail = useAuthStore.getState().user?.email ?? null
    if (currentEmail && info.accountEmail && currentEmail !== info.accountEmail) {
      setStatus('mismatch')
      return
    }
    setStatus('online')
  }, [authStatus])

  /** 用户主动重试时先进入检测中，避免按钮看起来没反应。 */
  const retry = useCallback(async () => {
    setStatus('checking')
    await check()
  }, [check])

  useEffect(() => {
    // 通过定时器回调触发首次检测，避免在 effect 内同步 setState。
    const initial = window.setTimeout(() => {
      void check()
    }, 0)
    const quiet = () =>
      document.visibilityState === 'hidden' ||
      document.documentElement.dataset.hostPaused === 'true'
    const onFocus = () => {
      if (!quiet()) void check()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    const timer = window.setInterval(onFocus, 30_000)
    return () => {
      window.clearTimeout(initial)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
      window.clearInterval(timer)
    }
  }, [check])

  return { status, retry, accountEmail, detail }
}
