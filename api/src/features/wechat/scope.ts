/**
 * 微信导入范围白名单（与 local-engine 的 session_kind 保持一致）。
 *
 * Relation 只接收好友一对一私聊与用户参与的微信群聊。
 * 公众号、服务号、小程序、微信支付、系统账号等外部标识一律拒绝，
 * 避免客户端绕过读取阶段过滤后直接写入云端。
 */

const SYSTEM_ACCOUNTS = new Set([
  'filehelper',
  'weixin',
  'weixinremind',
  'weixinpay',
  'notifymessage',
  'notification_messages',
  'fmessage',
  'medianote',
  'newsapp',
  'qqmail',
  'tmessage',
  'qmessage',
  'officialaccounts',
  'brandsessionholder',
  'brandservicesessionholder',
  'wechatpay',
  'tenpay',
  'wechatteam',
])

const SYSTEM_PREFIXES = [
  'weixin',
  'brandsession',
  'brandservice',
  'notifymessage',
  'notification_messages',
  'officialaccounts',
  'wechat',
]

const NON_FRIEND_SUFFIXES = [
  '@openim',
  '@kefu.openim',
  '@app',
  '@im.chatroom',
  '@placeholder_foldgroup',
]

/** 是否是允许导入的微信会话标识（好友私聊或微信群）。 */
export function isWechatImportableExternalId(externalId: string): boolean {
  const scoped = /^wx:([A-Za-z0-9_-]{1,100}):([^:]+)$/.exec(externalId)
  if (externalId.startsWith('wx:') && !scoped) return false
  const id = (scoped?.[2] ?? externalId).trim()
  if (!id) return false
  const low = id.toLowerCase()
  if (low.endsWith('@chatroom')) return true
  if (low.startsWith('gh_') || low.startsWith('local-msg:')) return false
  if (NON_FRIEND_SUFFIXES.some((suffix) => low.endsWith(suffix))) return false
  if (SYSTEM_ACCOUNTS.has(low) || SYSTEM_PREFIXES.some((prefix) => low.startsWith(prefix))) {
    return false
  }
  return true
}
