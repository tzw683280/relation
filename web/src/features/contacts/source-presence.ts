import { apiRequest } from '@/lib/api-client'
import type { CloudContactOverview } from '../import/cloud'

export function sourceUnavailable(contact: { metadata?: Record<string, unknown> | null }) {
  return contact.metadata?.sourceUnavailable === true
}

export function wechatPresentKeys(account: string, usernames: string[]) {
  return [...usernames, ...usernames.map((name) => 'wx:' + account + ':' + name)]
}

export async function markSourcePresence(
  token: string,
  source: 'wechat' | 'qq',
  account: string,
  presentKeys: string[],
) {
  return apiRequest<{ marked: number; restored: number }>('/api/v1/contacts/source-presence', {
    token,
    method: 'POST',
    body: { source, account, presentKeys },
  })
}

export function sourceUnavailableCopy(contact: CloudContactOverview) {
  const platform = contact.source === 'qq' ? 'QQ' : '微信'
  return `该联系人已从${platform}删除或当前账号不可见。本机已保存的聊天、报告仍保留，无法再从${platform}重新提取。`
}
