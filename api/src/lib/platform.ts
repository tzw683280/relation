import { z } from 'zod'

import { AppError, errorCodes } from './errors.js'

export const platformSchema = z.enum(['wechat', 'qq'])
export type Platform = z.infer<typeof platformSchema>

/**
 * 平台对应的联系人 source。
 * 历史文件导入的联系人继续归入微信视图，避免旧数据在平台切换后消失。
 */
export function platformSources(platform: Platform): string[] {
  return platform === 'qq' ? ['qq'] : ['wechat', 'file']
}

export function platformOfQuery(value: string | undefined): Platform | null {
  if (!value) return null
  const parsed = platformSchema.safeParse(value)
  if (!parsed.success) throw new AppError(errorCodes.validation, '平台参数不正确')
  return parsed.data
}

// Only the owner of an imported contact determines its view. Legacy WeChat
// peers need a confirmed binding. Contradictory identifiers never match.
export const contactAccountSql = `CASE
  WHEN ct.source='wechat' AND ct.external_id ~ '^wx:[A-Za-z0-9_-]{1,100}:[^:]+$'
    AND coalesce(nullif(ct.metadata->>'accountWxid',''),split_part(ct.external_id,':',2))=split_part(ct.external_id,':',2)
    THEN split_part(ct.external_id,':',2)
  WHEN ct.source='wechat' AND ct.external_id !~ '^wx:' AND ct.metadata->>'accountWxid' ~ '^[A-Za-z0-9_-]{1,100}$'
    THEN ct.metadata->>'accountWxid'
  WHEN ct.source='qq' AND ct.external_id ~ '^qq:[1-9][0-9]{4,19}:(private|group):[^:]+$'
    AND coalesce(nullif(ct.metadata->>'accountUin',''),split_part(ct.external_id,':',2))=split_part(ct.external_id,':',2)
    THEN split_part(ct.external_id,':',2)
END`

// Keep non-view callers (import, backup, etc.) on their existing contract.
export function accountViewSql(platform: Platform | null, view: string, params: unknown[], reports = false) {
  if (platform === 'wechat' && view === 'local') {
    const local = `ct.source='file' OR (ct.source='wechat' AND ct.external_id !~ '^wx:' AND coalesce(ct.metadata->>'accountWxid','')='')`
    return reports ? `(${local} OR (rr.contact_id IS NULL AND rr.conversation_id IS NULL))` : `(${local})`
  }
  const account = view.startsWith('account:') ? view.slice(8) : ''
  if (!platform || !(platform === 'qq' ? /^[1-9]\d{4,19}$/ : /^[A-Za-z0-9_-]{1,100}$/).test(account))
    throw new AppError(errorCodes.validation, '请核对平台和来源账号')
  params.push(platform, account)
  return `(ct.source = $${params.length - 1} AND (${contactAccountSql}) = $${params.length})`
}
