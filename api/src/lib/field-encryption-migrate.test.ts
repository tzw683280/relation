import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'

/**
 * 历史明文自动加密：使用临时 PGlite 与临时数据目录，不触碰真实用户数据。
 */

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CONTACT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab'
const CONVERSATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac'
const MESSAGE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad'
const REPORT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaae'
const PLAIN_MESSAGE = '历史明文消息，启动后应自动加密'
const PLAIN_REPORT = { headline: '历史明文报告' }

let tempRoot: string
let pool: Pool
let closeDatabase: typeof import('../db/pool.js').closeDatabase
let encryptHistoricalPlaintext: typeof import('./field-encryption-migrate.js').encryptHistoricalPlaintext
let decryptText: typeof import('./data-crypto.js').decryptText
let decryptJson: typeof import('./data-crypto.js').decryptJson
let isEncryptedField: typeof import('./data-crypto.js').isEncryptedField
let resetDataKeyCache: typeof import('./data-crypto.js').resetDataKeyCache
let dataKeyFileExists: typeof import('./data-crypto.js').dataKeyFileExists
let encryptText: typeof import('./data-crypto.js').encryptText

describe('历史明文自动加密', () => {
  beforeAll(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'relation-encrypt-test-'))
    process.env.RELATION_LOCAL_MODE = 'true'
    process.env.RELATION_DATA_DIR = path.join(tempRoot, 'data')
    process.env.RELATION_FIELD_ENCRYPTION = 'true'
    process.env.NODE_ENV = 'test'

    const [migrateModule, poolModule, fieldModule, cryptoModule] = await Promise.all([
      import('../db/migrate.js'),
      import('../db/pool.js'),
      import('./field-encryption-migrate.js'),
      import('./data-crypto.js'),
    ])
    pool = poolModule.pool
    closeDatabase = poolModule.closeDatabase
    encryptHistoricalPlaintext = fieldModule.encryptHistoricalPlaintext
    decryptText = cryptoModule.decryptText
    decryptJson = cryptoModule.decryptJson
    isEncryptedField = cryptoModule.isEncryptedField
    resetDataKeyCache = cryptoModule.resetDataKeyCache
    dataKeyFileExists = cryptoModule.dataKeyFileExists
    encryptText = cryptoModule.encryptText
    await migrateModule.runMigrations(path.resolve(process.cwd(), 'migrations'))
    await pool.query(
      `INSERT INTO users (id, email, username, password_hash) VALUES ($1, 'encrypt@example.com', 'encrypt', 'hash')`,
      [USER],
    )
    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source) VALUES ($1, $2, 'peer', 'peer', 'wechat')`,
      [CONTACT, USER],
    )
    await pool.query(
      `INSERT INTO conversations (id, user_id, contact_id, title, kind) VALUES ($1, $2, $3, 'peer', 'direct')`,
      [CONVERSATION, USER, CONTACT],
    )
  })

  afterAll(async () => {
    await closeDatabase?.()
    await rm(tempRoot, { recursive: true, force: true })
  })

  it('密钥缺失且已有密文时跳过，不生成新密钥，也不改写明文', async () => {
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at)
       VALUES ($1, $2, $3, $4, now())`,
      [MESSAGE, USER, CONVERSATION, 'enc:missingkey:aaaa'],
    )
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at)
       VALUES ($1, $2, $3, $4, now())`,
      ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf', USER, CONVERSATION, PLAIN_MESSAGE],
    )
    resetDataKeyCache()
    expect(dataKeyFileExists()).toBe(false)

    const result = await encryptHistoricalPlaintext({ snapshot: false })
    expect(result).toMatchObject({ skipped: true, reason: 'missing-key', converted: 0 })
    expect(dataKeyFileExists()).toBe(false)

    const plain = await pool.query<{ content: string }>(
      `SELECT content FROM messages WHERE id = $1`,
      ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf'],
    )
    expect(plain.rows[0]?.content).toBe(PLAIN_MESSAGE)
  })

  it('把历史明文消息和报告加密，且可解密回原文', async () => {
    await pool.query(`DELETE FROM messages WHERE user_id = $1`, [USER])
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at)
       VALUES ($1, $2, $3, $4, now())`,
      [MESSAGE, USER, CONVERSATION, PLAIN_MESSAGE],
    )
    await pool.query(
      `INSERT INTO relationship_reports (id, user_id, contact_id, conversation_id, title, content)
       VALUES ($1, $2, $3, $4, '报告', $5::jsonb)`,
      [REPORT, USER, CONTACT, CONVERSATION, JSON.stringify(PLAIN_REPORT)],
    )

    const result = await encryptHistoricalPlaintext({ snapshot: true, batch: 10 })
    expect(result.skipped).toBe(false)
    expect(result.failed).toBe(0)
    expect(result.converted).toBeGreaterThanOrEqual(2)
    expect(result.remainingPlain).toBe(0)
    expect(result.snapshot).toMatch(/^encryption-snapshot-/)
    expect(existsSync(path.join(tempRoot, 'data', 'backups', result.snapshot ?? ''))).toBe(true)

    const message = await pool.query<{ content: string }>(`SELECT content FROM messages WHERE id = $1`, [MESSAGE])
    expect(isEncryptedField(message.rows[0]?.content)).toBe(true)
    expect(decryptText(message.rows[0]?.content)).toBe(PLAIN_MESSAGE)

    const report = await pool.query<{ content: unknown }>(
      `SELECT content FROM relationship_reports WHERE id = $1`,
      [REPORT],
    )
    expect(isEncryptedField(report.rows[0]?.content)).toBe(true)
    expect(decryptJson(report.rows[0]?.content)).toEqual(PLAIN_REPORT)
  })

  it('空字符串加密后仍可解密为空', async () => {
    const encrypted = encryptText('')
    expect(isEncryptedField(encrypted)).toBe(true)
    expect(decryptText(encrypted)).toBe('')
  })

  it('再次执行时不再改写已加密数据', async () => {
    const before = await pool.query<{ content: string }>(`SELECT content FROM messages WHERE id = $1`, [MESSAGE])
    const result = await encryptHistoricalPlaintext({ snapshot: false })
    expect(result).toMatchObject({ skipped: false, converted: 0, failed: 0, remainingPlain: 0 })
    const after = await pool.query<{ content: string }>(`SELECT content FROM messages WHERE id = $1`, [MESSAGE])
    expect(after.rows[0]?.content).toBe(before.rows[0]?.content)
  })

  it('超过 1 MiB 的快照可落盘、回读和恢复，原有密文不会重复写入', async () => {
    const { restoreEncryptionSnapshot, listAvailableFields } = await import('./field-encryption-migrate.js')
    const text = randomBytes(1200 * 1024).toString('base64')
    const existing = await pool.query('SELECT content FROM relationship_reports WHERE id = $1', [REPORT])
    await pool.query('UPDATE messages SET content = $1 WHERE id = $2', [text, MESSAGE])
    const result = await encryptHistoricalPlaintext()
    expect(result).toMatchObject({ converted: 1, failed: 0, remainingPlain: 0 })
    const file = path.join(tempRoot, 'data', 'backups', result.snapshot!)
    expect((await stat(file)).size).toBeGreaterThan(1024 * 1024)
    const message = await pool.query('SELECT content FROM messages WHERE id = $1', [MESSAGE])
    expect(isEncryptedField(message.rows[0].content)).toBe(true)
    expect(decryptText(message.rows[0].content) === text).toBe(true)
    const kept = await pool.query('SELECT content FROM relationship_reports WHERE id = $1', [REPORT])
    expect(kept.rows).toEqual(existing.rows)
    await restoreEncryptionSnapshot(file, await listAvailableFields())
    const restored = await pool.query('SELECT content FROM messages WHERE id = $1', [MESSAGE])
    expect(restored.rows[0].content === text).toBe(true)
    const report = await pool.query('SELECT content FROM relationship_reports WHERE id = $1', [REPORT])
    expect(report.rows[0].content).toEqual(PLAIN_REPORT)
  }, 30_000)

  it.runIf(process.platform === 'win32')('快照被截断时不发布、不迁移，保留已有快照', async () => {
    const backup = await import('../features/backup/protect-snapshot.js')
    const dir = path.join(tempRoot, 'data', 'backups')
    const files = await readdir(dir)
    await pool.query('UPDATE messages SET content = $1 WHERE id = $2', [PLAIN_MESSAGE, MESSAGE])
    const spy = vi.spyOn(backup, 'protectSnapshot').mockImplementationOnce(async (_, file) => {
      await writeFile(file, Buffer.from([1, 2, 3]))
    })
    try {
      await expect(encryptHistoricalPlaintext()).rejects.toThrow(/DPAPI/)
      expect(await readdir(dir)).toEqual(files)
      const row = await pool.query('SELECT content FROM messages WHERE id = $1', [MESSAGE])
      expect(row.rows[0].content).toBe(PLAIN_MESSAGE)
    } finally {
      spy.mockRestore()
    }
  }, 15_000)

  it('回读不一致时回滚同批写入，恢复后可继续且不重复迁移', async () => {
    const { migrateField } = await import('./field-encryption-migrate.js')
    const field = { table: 'messages', column: 'content', kind: 'text', idColumn: 'id' } as const
    const second = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf'
    await pool.query('UPDATE messages SET content = $1 WHERE id = $2', [PLAIN_MESSAGE, MESSAGE])
    await pool.query(
      'INSERT INTO messages (id, user_id, conversation_id, content, sent_at) VALUES ($1,$2,$3,$4,now())',
      [second, USER, CONVERSATION, '第二条'],
    )
    await pool.query(`
      CREATE FUNCTION simulate_bad_write() RETURNS trigger AS $$
      BEGIN
        IF OLD.content = '第二条' THEN NEW.content := '错误写入'; END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER bad_write BEFORE UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION simulate_bad_write();
    `)
    try {
      await expect(migrateField(field, { plaintextOnly: true })).rejects.toThrow(/回读校验失败/)
      const rows = await pool.query('SELECT content FROM messages ORDER BY id')
      expect(rows.rows.map(row => row.content)).toEqual([PLAIN_MESSAGE, '第二条'])
    } finally {
      await pool.query('DROP TRIGGER bad_write ON messages; DROP FUNCTION simulate_bad_write()')
    }
    expect((await migrateField(field, { plaintextOnly: true, batch: 1 })).converted).toBe(2)
    expect((await migrateField(field, { plaintextOnly: true })).converted).toBe(0)
  })
})
