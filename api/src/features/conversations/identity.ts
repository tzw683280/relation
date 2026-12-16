// Native imports share the contact's platform key. Never infer ownership from a title.
export function platformKind(source: unknown, externalId: unknown) {
  if (typeof externalId !== 'string' || !externalId) return null
  if (source === 'wechat') return /@chatroom$/i.test(externalId) ? 'group' : 'direct'
  if (source === 'qq') {
    const match = /^qq:[1-9]\d{4,19}:(private|group):[^:]+$/.exec(externalId)
    return match ? (match[1] === 'group' ? 'group' : 'direct') : null
  }
  return null
}

export function matchesConversation(source: unknown, ownerKey: unknown, key: unknown, kind: unknown) {
  if (kind !== 'direct' && kind !== 'group') return false
  if (source !== 'qq' && source !== 'wechat') return true
  return ownerKey === key && platformKind(source, ownerKey) === kind
}

// Some older rows have no per-message origin. Check every identifier that is present.
export function matchesMessage(source: unknown, key: unknown, id: unknown, metadata: Record<string, unknown> | null) {
  if (source === 'wechat') {
    return (!metadata?.sessionId || metadata.sessionId === key) && !String(id ?? '').startsWith('qq:')
  }
  if (source !== 'qq') return true
  const [, account, type, peer] = String(key).split(':')
  return (!metadata?.accountUin || String(metadata.accountUin) === account) &&
    (!metadata?.chatId || String(metadata.chatId) === peer) &&
    (!id || String(id).startsWith('qq:' + account + ':' + type + ':'))
}
