import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * 长期记忆服务测试：使用临时 PGlite 数据库与临时数据目录，
 * 不连接、不修改开发者真实数据库。测试关闭字段加密以保持速度，
 * 加密迁移本身由 field-encryption-migrate 专项验证覆盖。
 */

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CONTACT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab'
const CONTACT_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac'
const CONV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad'
const CONV_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaae'
const MSG_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf'
const MSG_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0'
const MSG_B1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'

let tempRoot: string
let pool: typeof import('../../db/pool.js').pool
let closeDatabase: typeof import('../../db/pool.js').closeDatabase
let service: typeof import('./service.js')
let deleteContact: typeof import('../../lib/data-deletion.js').deleteContact

describe('长期记忆服务', () => {
  beforeAll(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'relation-memory-test-'))
    process.env.RELATION_LOCAL_MODE = 'true'
    process.env.RELATION_DATA_DIR = path.join(tempRoot, 'data')
    process.env.RELATION_FIELD_ENCRYPTION = 'false'
    process.env.NODE_ENV = 'test'

    const [poolModule, migrateModule, memoryModule, deletionModule] = await Promise.all([
      import('../../db/pool.js'),
      import('../../db/migrate.js'),
      import('./service.js'),
      import('../../lib/data-deletion.js'),
    ])
    pool = poolModule.pool
    closeDatabase = poolModule.closeDatabase
    service = memoryModule
    deleteContact = deletionModule.deleteContact

    await migrateModule.runMigrations(path.resolve(process.cwd(), 'migrations'))
    await pool.query(
      `INSERT INTO users (id, email, username, password_hash)
       VALUES ($1, 'memory@example.com', 'memory', 'hash')`,
      [USER],
    )
    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source) VALUES
         ($1,$3,'wxid_memory_a','联系人 A','wechat'),
         ($2,$3,'qq_memory_b','联系人 B','qq')`,
      [CONTACT_A, CONTACT_B, USER],
    )
    await pool.query(
      `INSERT INTO conversations (id, user_id, contact_id, title, kind) VALUES
         ($1,$3,$4,'会话 A','direct'),
         ($2,$3,$5,'会话 B','direct')`,
      [CONV_A, CONV_B, USER, CONTACT_A, CONTACT_B],
    )
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, sender_name, content, sent_at) VALUES
         ($1,$4,$5,'我','周末去爬山吗',now() - interval '2 day'),
         ($2,$4,$5,'联系人 A','好呀，我喜欢周末爬山',now() - interval '1 day'),
         ($3,$4,$6,'联系人 B','这周一起吃饭',now())`,
      [MSG_A1, MSG_A2, MSG_B1, USER, CONV_A, CONV_B],
    )
  })

  afterAll(async () => {
    await closeDatabase?.().catch(() => undefined)
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  })

  it('三层记忆按归属隔离，上下文不包含其他联系人', async () => {
    await service.createMemory(USER, {
      scope: 'self',
      contactId: null,
      category: 'expression_style',
      content: '用户喜欢先讲事实再表达感受',
    })
    await service.createMemory(USER, {
      scope: 'contact',
      contactId: CONTACT_A,
      category: 'preference',
      content: '联系人 A 喜欢周末爬山',
      evidenceMessageIds: [MSG_A2],
    })
    await service.createMemory(USER, {
      scope: 'relationship',
      contactId: CONTACT_A,
      category: 'interaction_pattern',
      content: '两人的周末邀约通常由用户发起',
    })
    await service.createMemory(USER, {
      scope: 'contact',
      contactId: CONTACT_B,
      category: 'preference',
      content: '联系人 B 喜欢约饭',
    })

    const contactAList = await service.listMemories(USER, { contactId: CONTACT_A })
    expect(contactAList.items).toHaveLength(2)
    expect(contactAList.items.every((item) => item.scope !== 'self')).toBe(true)

    const context = await service.buildMemoryContext(USER, 'advisor', CONTACT_A)
    expect(context.text).toContain('联系人 A 喜欢周末爬山')
    expect(context.text).not.toContain('联系人 B')
    expect(context.selfCount).toBe(1)
    expect(context.contactCount).toBe(2)

    const profiles = await service.getProfiles(USER, CONTACT_A)
    expect(profiles.find((item) => item.scope === 'contact')?.profile?.total).toBe(1)
    expect(profiles.find((item) => item.scope === 'relationship')?.profile?.total).toBe(1)
  })

  it('AI 更新去重、保留版本，且不覆盖用户确认内容', async () => {
    const first = await service.applyMemoryUpdate(USER, {
      contactId: CONTACT_A,
      sourceKind: 'analysis_session',
      sourceId: 'session-memory-1',
      candidates: [
        {
          scope: 'contact',
          category: 'communication_habit',
          content: '联系人 A 回复消息通常比较及时',
          confidence: 'medium',
          evidenceMessageIds: [MSG_A2],
        },
      ],
      coveredMessageIds: [MSG_A1, MSG_A2],
    })
    expect(first.duplicate).toBe(false)
    expect(first.created).toBe(1)

    const again = await service.applyMemoryUpdate(USER, {
      contactId: CONTACT_A,
      sourceKind: 'analysis_session',
      sourceId: 'session-memory-1',
      candidates: [],
      coveredMessageIds: [],
    })
    expect(again.duplicate).toBe(true)

    const second = await service.applyMemoryUpdate(USER, {
      contactId: CONTACT_A,
      sourceKind: 'analysis_session',
      sourceId: 'session-memory-2',
      candidates: [
        {
          scope: 'contact',
          category: 'communication_habit',
          content: '联系人 A 回复消息通常比较及时，也会主动追问',
          confidence: 'high',
          evidenceMessageIds: [MSG_A2],
        },
      ],
      coveredMessageIds: [],
    })
    expect(second.updated).toBe(1)

    const list = await service.listMemories(USER, {
      contactId: CONTACT_A,
      category: 'communication_habit',
    })
    const target = list.items[0]
    expect(target).toBeDefined()
    if (!target) throw new Error('缺少记忆')
    expect(target.content).toContain('主动追问')
    const versions = await service.listVersions(USER, target.id)
    expect(versions.length).toBeGreaterThanOrEqual(1)

    await service.confirmMemory(USER, target.id)
    const conflict = await service.applyMemoryUpdate(USER, {
      contactId: CONTACT_A,
      sourceKind: 'analysis_session',
      sourceId: 'session-memory-3',
      candidates: [
        {
          scope: 'contact',
          category: 'communication_habit',
          content: '联系人 A 回复消息通常比较及时，但最近明显变慢',
          confidence: 'high',
          evidenceMessageIds: [MSG_A2],
        },
      ],
      coveredMessageIds: [],
    })
    expect(conflict.pending).toBe(1)
    const after = await service.listMemories(USER, {
      contactId: CONTACT_A,
      category: 'communication_habit',
    })
    const confirmed = after.items.find((item) => item.id === target.id)
    expect(confirmed?.content).toContain('主动追问')
    expect(confirmed?.status).toBe('confirmed')
    expect(after.items.some((item) => item.status === 'pending')).toBe(true)
  })

  it('从联系人分析提取的自我信息写入我的画像且不绑定联系人', async () => {
    const applied = await service.applyMemoryUpdate(USER, {
      contactId: CONTACT_A,
      sourceKind: 'analysis_session',
      sourceId: 'session-self-1',
      candidates: [
        {
          scope: 'self',
          category: 'communication_habit',
          content: '用户习惯在对话结尾主动确认下次时间',
          confidence: 'medium',
          evidenceMessageIds: [MSG_A1],
        },
      ],
      coveredMessageIds: [],
    })
    expect(applied.created).toBe(1)
    expect(applied.skipped).toBe(0)
    const selfList = await service.listMemories(USER, { scope: 'self', category: 'communication_habit' })
    const created = selfList.items.find((item) => item.content.includes('主动确认下次时间'))
    expect(created).toBeDefined()
    expect(created?.contactId).toBeNull()
    expect(created?.evidenceMessageIds).toContain(MSG_A1)
  })

  it('删除记忆后画像不再引用，重新整理可重建', async () => {
    const created = await service.createMemory(USER, {
      scope: 'relationship',
      contactId: CONTACT_A,
      category: 'important_event',
      content: '两人一起完成了第一次旅行',
    })
    let profiles = await service.getProfiles(USER, CONTACT_A)
    const relationship = profiles.find((item) => item.scope === 'relationship')?.profile
    expect(JSON.stringify(relationship)).toContain('第一次旅行')

    await service.deleteMemory(USER, created.id)
    profiles = await service.getProfiles(USER, CONTACT_A)
    const after = profiles.find((item) => item.scope === 'relationship')?.profile
    expect(JSON.stringify(after)).not.toContain('第一次旅行')

    await service.reprofile(USER, CONTACT_A)
    const rebuilt = (await service.getProfiles(USER, CONTACT_A)).find(
      (item) => item.scope === 'relationship',
    )
    expect(rebuilt?.profile).toBeTruthy()
  })

  it('增量待处理消息只返回未覆盖内容', async () => {
    const pending = await service.getPendingMessages(USER, CONTACT_B, 20, 12_000)
    expect(pending.items.length).toBeGreaterThan(0)
    const covered = pending.items.map((item) => item.id)
    await service.applyMemoryUpdate(USER, {
      contactId: CONTACT_B,
      sourceKind: 'manual',
      sourceId: `manual-${Date.now()}`,
      candidates: [],
      coveredMessageIds: covered,
    })
    const next = await service.getPendingMessages(USER, CONTACT_B, 20, 12_000)
    expect(next.items).toHaveLength(0)
  })

  it('删除联系人只清理该联系人的记忆，其他联系人保持不变', async () => {
    const before = await pool.query(
      'SELECT COUNT(*)::int AS total FROM memory_entries WHERE user_id = $1 AND contact_id = $2',
      [USER, CONTACT_B],
    )
    expect(Number(before.rows[0]?.total ?? 0)).toBeGreaterThan(0)

    await deleteContact(USER, CONTACT_A)

    const aRows = await pool.query(
      'SELECT COUNT(*)::int AS total FROM memory_entries WHERE user_id = $1 AND contact_id = $2',
      [USER, CONTACT_A],
    )
    expect(Number(aRows.rows[0]?.total ?? 0)).toBe(0)
    const aProfiles = await pool.query(
      'SELECT COUNT(*)::int AS total FROM memory_profiles WHERE user_id = $1 AND contact_id = $2',
      [USER, CONTACT_A],
    )
    expect(Number(aProfiles.rows[0]?.total ?? 0)).toBe(0)
    const bRows = await pool.query(
      'SELECT COUNT(*)::int AS total FROM memory_entries WHERE user_id = $1 AND contact_id = $2',
      [USER, CONTACT_B],
    )
    expect(Number(bRows.rows[0]?.total ?? 0)).toBeGreaterThan(0)
    const selfRows = await pool.query(
      "SELECT COUNT(*)::int AS total FROM memory_entries WHERE user_id = $1 AND scope = 'self'",
      [USER],
    )
    expect(Number(selfRows.rows[0]?.total ?? 0)).toBeGreaterThan(0)
  })
})
