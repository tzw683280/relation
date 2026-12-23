import { pool } from '../../db/pool.js'

/** Only identifiers and seconds, never message bodies. Matches qq_reader._verified_cursor. */
export async function qqCoverage(userId: string, sessions: string[]) {
  const { rows } = await pool.query<{ externalId: string; count: number; digest: string }>(
    `WITH saved AS (
       SELECT c.external_id AS session, floor(extract(epoch FROM m.sent_at))::bigint AS ts,
              split_part(m.external_id, ':', 4) AS mid
       FROM conversations c
       JOIN contacts p ON p.id=c.contact_id AND p.user_id=c.user_id AND p.source='qq'
                      AND p.external_id=c.external_id
       JOIN messages m ON m.conversation_id=c.id AND m.user_id=c.user_id
       WHERE c.user_id=$1 AND c.external_id=ANY($2::text[])
         AND c.kind=CASE WHEN split_part(c.external_id, ':', 3)='group' THEN 'group' ELSE 'direct' END
         AND m.external_id ~ '^qq:[0-9]+:(private|group):-?[0-9]{1,20}$'
         AND split_part(m.external_id, ':', 2)=split_part(c.external_id, ':', 2)
         AND split_part(m.external_id, ':', 3)=split_part(c.external_id, ':', 3)
     )
     SELECT session AS "externalId", count(*)::int AS count,
       encode(sha256(convert_to(string_agg(ts::text || ':' || mid || chr(10), ''
         ORDER BY ts, mid::numeric), 'UTF8')), 'hex') AS digest
     FROM saved GROUP BY session`,
    [userId, sessions],
  )
  return rows
}
