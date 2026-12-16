import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { userIdOf, type AppEnv } from '../../lib/auth.js'
import { decryptJson, encryptJson } from '../../lib/data-crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

const count = z.number().int().nonnegative().nullable()
const claim = z.object({
  contactId: z.uuid().nullish(), sessionId: z.uuid().nullish(),
  wireHash: z.string().regex(/^[a-f0-9]{64}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/), stage: z.string().max(48),
  provider: z.string().max(40), model: z.string().max(200), attempt: z.number().int().min(1),
  confirm: z.uuid().optional(),
})
const finish = z.object({
  id: z.uuid(), status: z.enum(['success','invalid','timeout','unknown','rejected','aborted']),
  input: count, output: count, reasoning: count, cached: count, written: count,
  result: z.string().min(1).max(2000000).optional(),
})
export const calls = new Hono<AppEnv>()

calls.post('/claim', async (c) => {
  const user = userIdOf(c)
  const b = claim.parse(await c.req.json())
  const { rows: [scope] } = await pool.query(
    `SELECT ct.source,ct.external_id,ct.metadata->>'accountUin' AS uin,
      s.source AS origin,s.conversation_id,s.project_id,s.file_checksum
     FROM users u LEFT JOIN contacts ct ON ct.user_id=u.id AND ct.id=$2
     LEFT JOIN analysis_sessions s ON s.user_id=u.id AND s.id=$3
     WHERE u.id=$1 AND ($2::uuid IS NULL OR ct.id IS NOT NULL)
       AND ($3::uuid IS NULL OR (s.id IS NOT NULL AND s.contact_id IS NOT DISTINCT FROM $2::uuid))`,
    [user,b.contactId,b.sessionId],
  )
  if (!scope) throw new AppError(errorCodes.notFound,'任务或联系人不匹配',404)
  const key = createHash('sha256').update(JSON.stringify([user,b.contactId,scope,b.provider,b.model,b.stage,b.fingerprint])).digest('hex')
  if (b.confirm) {
    await pool.query(`UPDATE analysis_call_usage SET status='unknown',finished_at=now()
      WHERE user_id=$1 AND fingerprint=$2 AND id=$3 AND status='pending' AND started_at < now()-interval '15 minutes'`,[user,key,b.confirm])
  }
  const { rows: [last] } = await pool.query(
    `SELECT a.id,a.status,a.started_at < now()-interval '15 minutes' AS stale,r.result
     FROM analysis_call_usage a LEFT JOIN analysis_results r ON a.id=r.call_id
     WHERE a.user_id=$1 AND a.fingerprint=$2 AND a.status<>'reused' ORDER BY a.started_at DESC LIMIT 1`,[user,key])
  if (last?.result != null) {
    const content = decryptJson<{content:string}>(last.result)?.content
    if (!content || typeof content !== 'string') throw new AppError(errorCodes.internal,'缓存无法解密，请检查本机数据密钥。',500)
    await pool.query(`INSERT INTO analysis_call_usage(user_id,contact_id,session_id,fingerprint,stage,provider,model,attempt,status,local_hits,finished_at,wire_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,0,'reused',1,now(),$8)`,
      [user,b.contactId,b.sessionId,key,b.stage,b.provider,b.model,b.wireHash])
    return c.json(ok({ content }))
  }
  if (last && (['timeout','unknown','aborted'].includes(last.status) || (last.status==='pending' && last.stale))
    && b.confirm !== last.id) return c.json(ok({ uncertain: last.id }))
  const { rows: [ticket] } = await pool.query(
    `INSERT INTO analysis_call_usage(user_id,contact_id,session_id,fingerprint,stage,provider,model,attempt,wire_hash)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$10 WHERE
       (SELECT id FROM analysis_call_usage WHERE user_id=$1 AND fingerprint=$4 AND status<>'reused' ORDER BY started_at DESC LIMIT 1)
       IS NOT DISTINCT FROM $9::uuid ON CONFLICT DO NOTHING RETURNING id`,
    [user,b.contactId,b.sessionId,key,b.stage,b.provider,b.model,b.attempt,last?.id ?? null,b.wireHash])
  if (!ticket) throw new AppError(errorCodes.conflict,'相同请求正在处理或已更新，请稍后继续。',409)
  return c.json(ok({ id: ticket.id }))
})

calls.post('/finish', async (c) => {
  const b = finish.parse(await c.req.json())
  const saved = await pool.query(
    `WITH done AS (
      UPDATE analysis_call_usage SET status=$3,finished_at=now(),input_tokens=$4,output_tokens=$5,
        reasoning_tokens=$6,cached_tokens=$7,write_tokens=$8
      WHERE id=$1 AND user_id=$2 AND status='pending' RETURNING id,session_id
    ), stored AS (
      INSERT INTO analysis_results(call_id,session_id,result)
      SELECT id,session_id,$9::jsonb FROM done WHERE $9::jsonb IS NOT NULL
    ) SELECT id FROM done`,
    [b.id,userIdOf(c),b.status,b.input,b.output,b.reasoning,b.cached,b.written,
      b.status==='success' && b.result ? encryptJson({content:b.result}) : null])
  if (!saved.rows.length) {
    const existing = await pool.query('SELECT 1 FROM analysis_call_usage WHERE user_id=$1 AND id=$2 AND status=$3',[userIdOf(c),b.id,b.status])
    if (!existing.rows.length) throw new AppError(errorCodes.conflict,'请求状态已变化，请重新读取进度。',409)
  }
  return c.json(ok({ saved: true }))
})

calls.get('/usage', async (c) => {
  const session = z.uuid().optional().parse(c.req.query('sessionId'))
  const result = await pool.query(
    `SELECT provider,model,stage,status,count(*) FILTER (WHERE status<>'reused') AS requests,sum(local_hits) AS reused,
      sum(input_tokens) AS input,sum(output_tokens) AS output,sum(reasoning_tokens) AS reasoning,
      sum(cached_tokens) AS cached,sum(write_tokens) AS written,
      count(*) FILTER (WHERE status<>'reused' AND (input_tokens IS NULL OR output_tokens IS NULL)) AS missing_usage,
      CASE WHEN count(billed_amount)=count(*) THEN sum(billed_amount) END AS amount,
      currency,tariff_version,tariff_effective_at
      FROM analysis_call_usage WHERE user_id=$1 AND ($2::uuid IS NULL OR session_id=$2)
      GROUP BY provider,model,stage,status,currency,tariff_version,tariff_effective_at`,[userIdOf(c),session])
  return c.json(ok({ items:result.rows }))
})
