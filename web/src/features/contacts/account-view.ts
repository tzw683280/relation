import { useOutletContext } from 'react-router-dom'
import type { Platform } from '@/store/usePlatformStore'
import { detectQqClient } from '../import/qq'
import {
  getWechatStatus,
  activeWechatAccounts,
  resolveCurrentWechatAccount,
} from '../import/wechat'
import { useWechatStore } from '../import/wechat-store'

export interface AccountView {
  view: string
  live: boolean
  verify: () => Promise<boolean>
  follow: () => void
}

export function useAccountView() {
  return useOutletContext<AccountView>()
}

// Status only. Reading a saved report must not connect to sessions, reset
// an import in flight or select a historical account from the disk cache.
export async function detectViewAccount(token: string, platform: Platform, signal: AbortSignal) {
  if (platform === 'qq') {
    const status = await detectQqClient(token, signal)
    const id = status.account?.uin
    return status.client === 'verified' &&
      status.login !== 'not-logged-in' &&
      id &&
      /^[1-9]\d{4,19}$/.test(id)
      ? id
      : null
  }
  const status = await getWechatStatus(token, signal)
  const selected = useWechatStore.getState().selectedAccount
  return (
    resolveCurrentWechatAccount(status) ??
    (selected && activeWechatAccounts(status).includes(selected) ? selected : null)
  )
}
