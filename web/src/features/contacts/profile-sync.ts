import { apiRequest } from '@/lib/api-client'
import type { CloudContactOverview } from '../import/cloud'
import { useWechatStore } from '../import/wechat-store'
import { detectQqClient, listQqSessions } from '../import/qq'
import { markSourcePresence, sourceUnavailable, wechatPresentKeys } from './source-presence'

export function wxKey(account: string, peer: string) {
  return 'wx:' + account + ':' + peer
}
export function legacyWechat(c: CloudContactOverview) {
  return c.source === 'wechat' && !c.externalId?.startsWith('wx:') && !c.metadata?.accountWxid
}

export async function refreshProfiles(
  token: string,
  source: 'wechat' | 'qq',
  contacts: CloudContactOverview[],
  bindAccount?: string,
  expectedAccount = bindAccount,
) {
  let account: string
  let partial = false
  type Profile = {
    name: string
    group: boolean
    avatarUrl?: string | null
    remark?: string | null
    cleared?: string[]
  }
  const lookup = new Map<string, Profile>()
  let presentKeys: string[] = []
  if (source === 'wechat') {
    await useWechatStore.getState().refreshSessions(token)
    const current = useWechatStore.getState()
    if (
      !current.account ||
      current.status !== 'connected' ||
      (expectedAccount && expectedAccount !== current.account)
    )
      throw new Error('微信账号变化，请核对后重试')
    account = current.account
    partial = !!current.partial
    for (const s of current.sessions)
      lookup.set(s.username, {
        name: s.displayName,
        group: s.isGroup,
        avatarUrl: s.avatarUrl,
        remark: s.remark,
        cleared: partial ? [] : s.cleared,
      })
    presentKeys = wechatPresentKeys(
      account,
      current.sessions.map((s) => s.username),
    )
  } else {
    const signal = new AbortController().signal
    const status = await detectQqClient(token, signal)
    if (!status.account || status.client !== 'verified' || status.login === 'not-logged-in')
      throw new Error('请先登录 QQ 后重试')
    account = status.account.uin
    if (expectedAccount && account !== expectedAccount) throw new Error('QQ 账号变化，请重新检测')
    const sessions = await listQqSessions(token, signal, { account })
    for (const s of sessions.sessions)
      lookup.set(s.externalId, {
        name: s.displayName,
        group: s.kind === 'group',
        avatarUrl: s.avatarUrl,
        remark: s.remark,
        cleared: s.cleared,
      })
    presentKeys = sessions.sessions.map((s) => s.externalId)
  }
  const presence = await markSourcePresence(token, source, account, presentKeys)
  let changed = 0,
    skipped = 0,
    unbound = 0
  const items = contacts.flatMap((c) => {
    if (c.source !== source) return []
    if (legacyWechat(c) && !bindAccount) {
      unbound++
      return []
    }
    const key = c.externalId
    const profile = lookup.get(
      source === 'wechat' && key.startsWith('wx:' + account + ':')
        ? key.slice(account.length + 4)
        : key,
    )
    if (
      !profile ||
      !profile.name.trim() ||
      profile.group !== (c.kind === 'group') ||
      c.needsReview
    ) {
      skipped++
      return []
    }
    return [
      {
        ...profile,
        id: c.id,
        key,
        kind: c.kind,
        updatedAt: c.updatedAt,
        bindLegacy: !!bindAccount,
      },
    ]
  })
  for (let i = 0; i < items.length; i += 500) {
    const result = await apiRequest<{ changed: number; skipped: number }>(
      '/api/v1/contacts/sync-profiles',
      { token, method: 'POST', body: { account, source, items: items.slice(i, i + 500) } },
    )
    changed += result.changed
    skipped += result.skipped
  }
  const missing = contacts.filter((c) => c.source === source && sourceUnavailable(c)).length
  return [
    partial || skipped || unbound ? '部分资料未同步' : '',
    changed ? '已更新 ' + changed + ' 位联系人' : '没有资料变化',
    presence.marked ? presence.marked + ' 位已从源端删除，本机档案仍保留' : '',
    skipped && !presence.marked ? skipped + ' 项不可用，请核对账号后重试' : '',
    unbound ? unbound + ' 位历史联系人需在详情页确认归属' : '',
    missing && !presence.marked ? missing + ' 位仅保留本机档案，无法重新提取' : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
