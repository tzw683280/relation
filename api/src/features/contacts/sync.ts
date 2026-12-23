import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { createAvatarResolver, sameQqAvatar } from './avatars.js'
import { platformKind } from '../conversations/identity.js'
import { isWechatImportableExternalId } from '../wechat/scope.js'

const schema = z.object({
  source: z.enum(['wechat', 'qq']),
  account: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  items: z
    .array(
      z.object({
        id: z.uuid(),
        key: z.string().min(1).max(200),
        name: z.string().trim().min(1).max(200),
        kind: z.enum(['direct', 'group']),
        avatarUrl: z.string().max(2000).nullish(),
        remark: z.string().trim().max(500).nullish(),
        cleared: z.array(z.enum(['avatar', 'remark'])).optional(),
        bindLegacy: z.boolean().optional(),
        updatedAt: z.string(),
      }),
    )
    .max(500),
})

// Update existing contacts only. The timestamp prevents a late response from
// undoing a manual edit or a newer import. Never match on a display name.
export async function syncProfiles(user: string, raw: unknown) {
  const { source, account, items } = schema.parse(raw)
  const resolver = createAvatarResolver()
  const rows = await pool.query(
    'SELECT * FROM contacts WHERE user_id=$1 AND source=$2 AND id=ANY($3::uuid[])',
    [user, source, items.map((i) => i.id)],
  )
  const byId = new Map(rows.rows.map((r) => [String(r.id), r]))
  let changed = 0,
    skipped = 0
  for (const item of items) {
    const row = byId.get(item.id)
    const m = (row?.metadata ?? {}) as Record<string, unknown>
    const legacy = source === 'wechat' && !item.key.startsWith('wx:')
    const scoped =
      source === 'qq'
        ? item.key.startsWith('qq:' + account + ':')
        : isWechatImportableExternalId(item.key) &&
          (legacy
            ? m.accountWxid === account || (!m.accountWxid && item.bindLegacy && items.length === 1)
            : item.key.startsWith('wx:' + account + ':'))
    if (
      !row ||
      !scoped ||
      item.key !== row.external_id ||
      item.kind !== platformKind(source, item.key) ||
      new Date(row.updated_at as string).getTime() !== Date.parse(item.updatedAt)
    ) {
      skipped++
      continue
    }
    const avatar = item.avatarUrl
      ? await resolver.resolve({
          source,
          externalId: item.key,
          displayName: item.name,
          avatarUrl: item.avatarUrl,metadata:{...m,stableGroupAvatar:true},
        })
      : null
    const peer=source==='qq'?item.key.split(':')[3]:item.key.replace(/^wx:[^:]+:/,'')
    const fallbackName=item.name===peer || item.name==='QQ群 '+peer || item.name===peer?.replace(/@chatroom$/,'')
    const name = m.manualName||fallbackName ? row.display_name : item.name
    const picture =
      m.manualAvatar || (source === 'qq' && sameQqAvatar(avatar, row.avatar_url))
        ? row.avatar_url
        : item.cleared?.includes('avatar')
          ? null
          : (avatar ?? row.avatar_url)
    const sourceRemark = item.cleared?.includes('remark') ? null : item.remark || m.sourceRemark
    const remark =
      m.manualRemark || (row.remark && row.remark !== m.sourceRemark)
        ? row.remark
        : (sourceRemark ?? null)
    const accountField = source === 'wechat' ? 'accountWxid' : 'accountUin'
    if (
      name === row.display_name &&
      picture === row.avatar_url &&
      remark === row.remark &&
      m[accountField] === account &&
      sourceRemark === m.sourceRemark
    ) {
      if (item.avatarUrl && !avatar) skipped++
      continue
    }
    const result = await pool.query(
      `WITH updated AS (UPDATE contacts SET display_name=$4,avatar_url=$5,remark=$6,metadata=metadata||$7::jsonb,updated_at=now()
        WHERE id=$1 AND user_id=$2 AND source=$3 AND external_id=$8 AND date_trunc('milliseconds',updated_at)=$9::timestamptz
        RETURNING id)
       , titles AS (UPDATE conversations SET title=$4
           WHERE user_id=$2 AND contact_id IN (SELECT id FROM updated) AND external_id=$8 AND title=$10)
       SELECT id FROM updated`,
      [
        item.id,
        user,
        source,
        name,
        picture,
        remark,
        JSON.stringify({ [accountField]: account, sourceRemark }),
        item.key,
        item.updatedAt,row.display_name,
      ],
    )
    if (result.rows.length) {
      changed++
    } else skipped++
  }
  return { changed, skipped }
}

const presenceSchema = z.object({
  source: z.enum(['wechat', 'qq']),
  account: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  presentKeys: z.array(z.string().min(1).max(200)).max(5000),
})

function belongsToAccount(
  source: 'wechat' | 'qq',
  account: string,
  externalId: string,
  metadata: Record<string, unknown>,
) {
  if (source === 'qq') return externalId.startsWith('qq:' + account + ':')
  if (externalId.startsWith('wx:' + account + ':')) return true
  return metadata.accountWxid === account
}

function isPresent(
  source: 'wechat' | 'qq',
  account: string,
  externalId: string,
  present: Set<string>,
) {
  if (present.has(externalId)) return true
  if (source !== 'wechat') return false
  const peer = externalId.startsWith('wx:' + account + ':')
    ? externalId.slice(account.length + 4)
    : externalId
  return present.has(peer) || present.has('wx:' + account + ':' + peer)
}

/** 按当前账号会话目录标记来源是否仍可提取。不删除联系人，也不改消息。 */
export async function markSourcePresence(user: string, raw: unknown) {
  const { source, account, presentKeys } = presenceSchema.parse(raw)
  const present = new Set(presentKeys)
  const rows = await pool.query<{
    id: string
    external_id: string
    metadata: Record<string, unknown> | null
  }>('SELECT id, external_id, metadata FROM contacts WHERE user_id=$1 AND source=$2', [
    user,
    source,
  ])
  let marked = 0,
    restored = 0
  for (const row of rows.rows) {
    const metadata = (row.metadata ?? {}) as Record<string, unknown>
    if (!belongsToAccount(source, account, row.external_id, metadata)) continue
    const unavailable = !isPresent(source, account, row.external_id, present)
    if (Boolean(metadata.sourceUnavailable) === unavailable) continue
    await pool.query(
      `UPDATE contacts SET metadata = COALESCE(metadata,'{}'::jsonb) || $3::jsonb
       WHERE id=$1 AND user_id=$2`,
      [row.id, user, JSON.stringify({ sourceUnavailable: unavailable })],
    )
    if (unavailable) marked++
    else restored++
  }
  return { marked, restored }
}
