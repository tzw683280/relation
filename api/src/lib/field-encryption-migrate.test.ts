import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
})
