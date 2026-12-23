import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'

/**
 * 备份导出/恢复与媒体 SHA-256 校验回归测试。
 * 使用临时 PGlite 目录与临时媒体目录，绝不触碰真实用户数据。
 */

const USER_A = '00000000-0000-4000-8000-000000000001'
const TOKEN_A = 'backup-test-local-api-token-a'
const CONTACT_ID = 'b0000000-0000-4000-8000-000000000001'
const CONVERSATION_ID = 'b0000000-0000-4000-8000-000000000002'
const MESSAGE_ID = 'b0000000-0000-4000-8000-000000000003'
const SESSION_ID = 'b0000000-0000-4000-8000-000000000004'
const CALL_DONE_ID = 'b0000000-0000-4000-8000-000000000005'
const CALL_PENDING_ID = 'b0000000-0000-4000-8000-000000000006'
const UNIT_FIRST_ID = 'b0000000-0000-4000-8000-000000000007'
const REPORT_ID = 'b0000000-0000-4000-8000-000000000008'

let tempRoot: string
let pool: Pool
let app: typeof import('../../app.js').app
let closeDatabase: typeof import('../../db/pool.js').closeDatabase
let encryptJson: typeof import('../../lib/data-crypto.js').encryptJson
let decryptJson: typeof import('../../lib/data-crypto.js').decryptJson
let hashToken: typeof import('../../lib/crypto.js').hashToken
let readMediaFile: typeof import('../../lib/media-store.js').readMediaFile
let writeMediaFile: typeof import('../../lib/media-store.js').writeMediaFile
let deleteAllUserData: typeof import('../../lib/data-deletion.js').deleteAllUserData

describe('备份导出与恢复（含 0020 分析复用表与媒体完整性）', () => {
  beforeAll(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'relation-backup-test-'))
    process.env.RELATION_LOCAL_MODE = 'true'
    process.env.RELATION_LOCAL_API_TOKEN = TOKEN_A
    process.env.RELATION_DATA_DIR = path.join(tempRoot, 'data')
    process.env.RELATION_MEDIA_DIR = path.join(tempRoot, 'media')
    process.env.RELATION_QQ_AVATAR_DIR = path.join(tempRoot, 'qq-avatars')
    process.env.RELATION_DATA_KEY = Buffer.alloc(32, 7).toString('base64')
    process.env.NODE_ENV = 'test'

    const [migrateModule, poolModule, appModule, cryptoModule, dataCryptoModule, mediaModule, delModule] =
      await Promise.all([
        import('../../db/migrate.js'),
        import('../../db/pool.js'),
        import('../../app.js'),
        import('../../lib/crypto.js'),
        import('../../lib/data-crypto.js'),
        import('../../lib/media-store.js'),
        import('../../lib/data-deletion.js'),
      ])
    pool = poolModule.pool
    closeDatabase = poolModule.closeDatabase
    app = appModule.app
    hashToken = cryptoModule.hashToken
    encryptJson = dataCryptoModule.encryptJson
    decryptJson = dataCryptoModule.decryptJson
    readMediaFile = mediaModule.readMediaFile
    writeMediaFile = mediaModule.writeMediaFile
    deleteAllUserData = delModule.deleteAllUserData

    await migrateModule.runMigrations(path.resolve(process.cwd(), 'migrations'))

    await pool.query(
      `INSERT INTO users (id, email, username, password_hash) VALUES ($1, 'backup@example.com', 'backup', 'hash')`,
      [USER_A],
    )
    await pool.query(
      `INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
      [USER_A, hashToken(TOKEN_A)],
    )
  }, 30_000)

  afterAll(async () => {
    await closeDatabase?.().catch(() => undefined)
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  })

  it('writeMediaFile 拒绝内容与 SHA-256 不匹配的写入', async () => {
    const content = Buffer.from('authentic-image-bytes')
    const wrongSha = createHash('sha256').update('other-bytes').digest('hex')
    await expect(writeMediaFile(wrongSha, content, 'image/png')).rejects.toThrow('SHA-256')
    expect(await readMediaFile(wrongSha)).toBeNull()
  })

  it('导出并恢复 0020 四张分析复用表，且解密/重新加密结果并把 pending 转为 unknown', async () => {
    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source) VALUES ($1,$2,'wx:a:u1','甲','wechat')`,
      [CONTACT_ID, USER_A],
    )
    await pool.query(
      `INSERT INTO conversations (id, user_id, contact_id, title, kind) VALUES ($1,$2,$3,'会话甲','direct')`,
      [CONVERSATION_ID, USER_A, CONTACT_ID],
    )
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at) VALUES ($1,$2,$3,'你好',now())`,
      [MESSAGE_ID, USER_A, CONVERSATION_ID],
    )
    await pool.query(
      `INSERT INTO analysis_sessions (id, user_id, contact_id, conversation_id, title, fingerprint, source, status)
       VALUES ($1,$2,$3,$4,'测试分析','session-fp-1','cloud','running')`,
      [SESSION_ID, USER_A, CONTACT_ID, CONVERSATION_ID],
    )
    await pool.query(
      `INSERT INTO analysis_call_usage (id, user_id, contact_id, session_id, fingerprint, wire_hash, stage, provider, model, attempt, status, input_tokens, output_tokens)
       VALUES ($1,$2,$3,$4,'fp1','wh1','read','deepseek','deepseek-chat',1,'success',120,45)`,
      [CALL_DONE_ID, USER_A, CONTACT_ID, SESSION_ID],
    )
    await pool.query(
      `INSERT INTO analysis_call_usage (id, user_id, contact_id, session_id, fingerprint, wire_hash, stage, provider, model, attempt, status)
       VALUES ($1,$2,$3,$4,'fp2','wh2','read','deepseek','deepseek-chat',1,'pending')`,
      [CALL_PENDING_ID, USER_A, CONTACT_ID, SESSION_ID],
    )
    await pool.query(
      `INSERT INTO relationship_reports (id, user_id, contact_id, conversation_id, title, content)
       VALUES ($1,$2,$3,$4,'测试报告',$5::jsonb)`,
      [REPORT_ID, USER_A, CONTACT_ID, CONVERSATION_ID, encryptJson({ headline: '加密报告摘要' })],
    )
    await pool.query(
      `INSERT INTO analysis_results (call_id, session_id, result) VALUES ($1,$2,$3::jsonb)`,
      [CALL_DONE_ID, SESSION_ID, encryptJson({ content: '分析缓存正文' })],
    )
    await pool.query(
      `INSERT INTO analysis_units (session_id, first_id, ids, invalid) VALUES ($1,$2,$3::uuid[],true)`,
      [SESSION_ID, UNIT_FIRST_ID, [MESSAGE_ID]],
    )
    await pool.query(
      `INSERT INTO analysis_changes (message_id, user_id) VALUES ($1,$2)`,
      [MESSAGE_ID, USER_A],
    )

    const exportRes = await app.request('/api/v1/backup/export', {
      headers: { Authorization: `Bearer ${TOKEN_A}`, Host: '127.0.0.1:47654' },
    })
    expect(exportRes.status).toBe(200)
    const exported = (await exportRes.json()) as {
      data: { schemaVersion: number; accountId: string; tables: Record<string, Array<Record<string, unknown>>> }
    }
    expect(exported.data.tables.analysis_call_usage).toHaveLength(2)
    expect(exported.data.tables.analysis_results).toHaveLength(1)
    expect(exported.data.tables.analysis_results?.[0]?.result).toEqual({ content: '分析缓存正文' })
    expect(exported.data.tables.analysis_units).toHaveLength(1)
    expect(exported.data.tables.analysis_changes).toHaveLength(1)

    // 删除所有业务数据，并确认删除统计涵盖 0020 的四张表。
    const deletion = await deleteAllUserData(USER_A)
    expect(deletion.deleted.analysis_results).toBe(1)
    expect(deletion.deleted.analysis_units).toBe(1)
    expect(deletion.deleted.analysis_changes).toBe(1)
    expect(deletion.deleted.analysis_call_usage).toBe(2)

    // 在恢复 payload 中附带一份篡改哈希的媒体和一份合法哈希的媒体。
    const goodBytes = Buffer.from('good-media-payload')
    const goodSha = createHash('sha256').update(goodBytes).digest('hex')
    const badBytes = Buffer.from('tampered-media-payload')
    const badSha = createHash('sha256').update('expected-different-content').digest('hex')
    exported.data.tables.media_files = [
      { sha256: goodSha, mime: 'image/png', byteSize: goodBytes.byteLength, data: goodBytes.toString('base64') },
      { sha256: badSha, mime: 'image/png', byteSize: badBytes.byteLength, data: badBytes.toString('base64') },
    ]

    const restoreRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_A}`,
        'Content-Type': 'application/json',
        Host: '127.0.0.1:47654',
      },
      body: JSON.stringify(exported.data),
    })
    expect(restoreRes.status).toBe(200)
    const restored = (await restoreRes.json()) as {
      data: { restored: Record<string, number> }
    }
    expect(restored.data.restored.analysis_call_usage).toBe(2)
    expect(restored.data.restored.analysis_results).toBe(1)
    expect(restored.data.restored.analysis_units).toBe(1)
    expect(restored.data.restored.analysis_changes).toBe(1)
    expect(restored.data.restored.media_files).toBe(1)

    // 校验合法媒体写入、篡改媒体被拒绝。
    expect((await readMediaFile(goodSha))?.data.equals(goodBytes)).toBe(true)
    expect(await readMediaFile(badSha)).toBeNull()

    // 校验 pending 已转为 unknown，且缓存结果已重新加密存储并能正确解密。
    const pendingRow = await pool.query<{ status: string }>(
      'SELECT status FROM analysis_call_usage WHERE id = $1',
      [CALL_PENDING_ID],
    )
    expect(pendingRow.rows[0]?.status).toBe('unknown')

    const resultRow = await pool.query<{ result: unknown }>(
      'SELECT result FROM analysis_results WHERE call_id = $1',
      [CALL_DONE_ID],
    )
    expect(typeof resultRow.rows[0]?.result).toBe('string')
    expect(String(resultRow.rows[0]?.result).startsWith('enc:')).toBe(true)
    expect(decryptJson<{ content: string }>(resultRow.rows[0]?.result)).toEqual({
      content: '分析缓存正文',
    })

    // 校验 relationship_reports.content 也没有被双重 JSON 编码。
    const reportRow = await pool.query<{ content: unknown }>(
      'SELECT content FROM relationship_reports WHERE id = $1',
      [REPORT_ID],
    )
    expect(typeof reportRow.rows[0]?.content).toBe('string')
    expect(String(reportRow.rows[0]?.content).startsWith('enc:')).toBe(true)
    expect(decryptJson<{ headline: string }>(reportRow.rows[0]?.content)).toEqual({
      headline: '加密报告摘要',
    })

    const unitRow = await pool.query<{ invalid: boolean; ids: string[] }>(
      'SELECT invalid, ids FROM analysis_units WHERE session_id = $1 AND first_id = $2',
      [SESSION_ID, UNIT_FIRST_ID],
    )
    expect(unitRow.rows[0]?.invalid).toBe(true)
    expect(unitRow.rows[0]?.ids).toEqual([MESSAGE_ID])
  }, 30_000)
})
