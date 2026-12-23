// The whole selection must be valid. Dropping entries can silently turn a
// restricted request into an unrestricted one in older reader versions.
export function qqSelection(body, media = false) {
  const { account, sessions } = body ?? {}
  if (typeof account !== 'string' || !/^[1-9]\d{4,19}$/.test(account) ||
      !Array.isArray(sessions) || !sessions.length || sessions.length > 200) return null
  const ids = new Set()
  const result = []
  for (const entry of sessions) {
    const id = typeof entry === 'string' ? entry : entry?.externalId
    if (typeof id !== 'string' || !/^qq:\d{5,20}:(private|group):[\w-]{1,80}$/.test(id) ||
        !id.startsWith(`qq:${account}:`) || ids.has(id)) return null
    ids.add(id)
    if (typeof entry === 'string') {
      result.push(id)
      continue
    }
    if (media) return null
    const { coverage, afterTs, afterId } = entry
    if (coverage !== undefined) {
      if (!Number.isSafeInteger(coverage?.count) || coverage.count <= 0 ||
          typeof coverage.digest !== 'string' || !/^[0-9a-f]{64}$/.test(coverage.digest) ||
          afterTs !== undefined || afterId !== undefined) return null
      result.push({ externalId: id, coverage: { count: coverage.count, digest: coverage.digest } })
    } else if (afterTs !== undefined || afterId !== undefined) {
      if (!Number.isSafeInteger(afterTs) || afterTs <= 0 ||
          !(typeof afterId === 'string' || Number.isSafeInteger(afterId)) ||
          !/^-?\d{1,19}$/.test(String(afterId))) return null
      result.push({ externalId: id, afterTs, afterId: String(afterId) })
    } else result.push(id)
  }
  // Reserve room for the executable, script path and Windows argument quoting.
  return JSON.stringify(result).length <= 24000 ? result : null
}
