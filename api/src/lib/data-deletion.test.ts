import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'

/**
 * 删除机制使用临时 PGlite 数据库与临时头像目录验证，
 * 不会连接或修改开发者真实数据库。
 */

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const USER_C = '33333333-3333-4333-8333-333333333333'
const USER_D = '44444444-4444-4444-8444-444444444444'

let tempRoot: string
let pool: Pool
let deleteContact: typeof import('./data-deletion.js').deleteContact
let deleteReport: typeof import('./data-deletion.js').deleteReport
let deleteConversation: typeof import('./data-deletion.js').deleteConversation
let deleteAllUserData: typeof import('./data-deletion.js').deleteAllUserData
let runPendingCleanupTasks: typeof import('./data-deletion.js').runPendingCleanupTasks
let closeDatabase: typeof import('../db/pool.js').closeDatabase

async function insertUser(id: string, email: string): Promise<void> {
  await pool.query(
    `INSERT INTO users (id, email, username, password_hash)
     VALUES ($1, $2, $3, 'test-hash')`,
    [id, email, email.split('@')[0]],
  )
}

describe('统一数据删除', () => {
  beforeAll(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'relation-delete-test-'))
    process.env.RELATION_LOCAL_MODE = 'true'
    process.env.RELATION_DATA_DIR = path.join(tempRoot, 'data')
    process.env.RELATION_QQ_AVATAR_DIR = path.join(tempRoot, 'qq-avatars')
    process.env.NODE_ENV = 'test'

    const [migrateModule, poolModule, deletionModule] = await Promise.all([
      import('../db/migrate.js'),
      import('../db/pool.js'),
      import('./data-deletion.js'),
    ])
    pool = poolModule.pool
    closeDatabase = poolModule.closeDatabase
    deleteContact = deletionModule.deleteContact
    deleteReport = deletionModule.deleteReport
    deleteConversation = deletionModule.deleteConversation
    deleteAllUserData = deletionModule.deleteAllUserData
    runPendingCleanupTasks = deletionModule.runPendingCleanupTasks
    await migrateModule.runMigrations(path.resolve(process.cwd(), 'migrations'))
  })

  afterAll(async () => {
    await closeDatabase?.().catch(() => undefined)
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  })

  it('删除报告只清除该报告与归档阶段派生内容', async () => {
    await insertUser(USER_A, 'report@example.com')
    const contactId = 'a0000000-0000-4000-8000-000000000001'
    const conversationId = 'a0000000-0000-4000-8000-000000000002'
    const messageId = 'a0000000-0000-4000-8000-000000000003'
    const reportId = 'a0000000-0000-4000-8000-000000000004'
    const archiveId = 'a0000000-0000-4000-8000-000000000005'
    const stageId = 'a0000000-0000-4000-8000-000000000006'

    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source)
       VALUES ($1,$2,'wxid_a','联系人 A','wechat')`,
      [contactId, USER_A],
    )
    await pool.query(
      `INSERT INTO conversations (id, user_id, contact_id, title, kind)
       VALUES ($1,$2,$3,'会话 A','direct')`,
      [conversationId, USER_A, contactId],
    )
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at)
       VALUES ($1,$2,$3,'消息 A', now())`,
      [messageId, USER_A, conversationId],
    )
    await pool.query(
      `INSERT INTO relationship_reports (id, user_id, contact_id, conversation_id, title, content)
       VALUES ($1,$2,$3,$4,'报告 A','{"headline":"A"}')`,
      [reportId, USER_A, contactId, conversationId],
    )
    await pool.query(
      `INSERT INTO relationship_archives (id, user_id, contact_id, contact_name)
       VALUES ($1,$2,$3,'联系人 A')`,
      [archiveId, USER_A, contactId],
    )
    await pool.query(
      `INSERT INTO archive_stages
         (id, user_id, archive_id, contact_id, stage_index, report_id, report_content)
       VALUES ($1,$2,$3,$4,0,$5,'{"summary":"派生"}')`,
      [stageId, USER_A, archiveId, contactId, reportId],
    )

    const result = await deleteReport(USER_A, reportId)
    expect(result.deleted.relationship_reports).toBe(1)
    expect(result.deleted.archive_stages).toBe(1)

    const report = await pool.query('SELECT id FROM relationship_reports WHERE id = $1', [reportId])
    expect(report.rows).toHaveLength(0)
    const stage = await pool.query<{ report_id: string | null; report_content: unknown }>(
      'SELECT report_id, report_content FROM archive_stages WHERE id = $1',
      [stageId],
    )
    expect(stage.rows[0]?.report_id).toBeNull()
    expect(stage.rows[0]?.report_content).toBeNull()
    const contact = await pool.query('SELECT id FROM contacts WHERE id = $1', [contactId])
    expect(contact.rows).toHaveLength(1)
    const message = await pool.query('SELECT id FROM messages WHERE id = $1', [messageId])
    expect(message.rows).toHaveLength(1)

    await expect(deleteReport(USER_A, reportId)).rejects.toThrow('报告不存在')
  })

  it('删除联系人按归属清理其关联数据，不影响其他联系人', async () => {
    await insertUser(USER_B, 'contact@example.com')
    const contactId = 'b0000000-0000-4000-8000-000000000001'
    const otherContactId = 'b0000000-0000-4000-8000-000000000099'
    const conversationId = 'b0000000-0000-4000-8000-000000000002'
    const otherConversationId = 'b0000000-0000-4000-8000-000000000098'
    const messageId = 'b0000000-0000-4000-8000-000000000003'
    const otherMessageId = 'b0000000-0000-4000-8000-000000000097'
    const reportId = 'b0000000-0000-4000-8000-000000000004'
    const otherReportId = 'b0000000-0000-4000-8000-000000000096'
    const archiveId = 'b0000000-0000-4000-8000-000000000005'
    const stageId = 'b0000000-0000-4000-8000-000000000006'
    const scanId = 'b0000000-0000-4000-8000-000000000007'
    const todoId = 'b0000000-0000-4000-8000-000000000008'
    const candidateId = 'b0000000-0000-4000-8000-000000000009'
    const projectId = 'b0000000-0000-4000-8000-00000000000a'
    const sessionId = 'b0000000-0000-4000-8000-00000000000b'
    const personaId = 'b0000000-0000-4000-8000-00000000000c'
    const styleId = 'b0000000-0000-4000-8000-00000000000d'
    const advisorId = 'b0000000-0000-4000-8000-00000000000e'

    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source) VALUES
         ($1,$2,'wxid_b','联系人 B','wechat'),
         ($3,$2,'wxid_b2','其他联系人 B','wechat')`,
      [contactId, USER_B, otherContactId],
    )
    await pool.query(
      `INSERT INTO conversations (id, user_id, contact_id, title, kind) VALUES
         ($1,$2,$3,'会话 B','direct'),
         ($4,$2,$5,'其他会话 B','direct')`,
      [conversationId, USER_B, contactId, otherConversationId, otherContactId],
    )
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at) VALUES
         ($1,$2,$3,'消息 B', now()),
         ($4,$2,$5,'其他消息 B', now())`,
      [messageId, USER_B, conversationId, otherMessageId, otherConversationId],
    )
    await pool.query(
      `INSERT INTO relationship_reports (id, user_id, contact_id, conversation_id, title, content) VALUES
         ($1,$2,$3,$4,'报告 B','{"headline":"B"}'),
         ($5,$2,$6,$7,'其他报告 B','{"headline":"Other"}')`,
      [
        reportId,
        USER_B,
        contactId,
        conversationId,
        otherReportId,
        otherContactId,
        otherConversationId,
      ],
    )
    await pool.query(
      `INSERT INTO relationship_archives (id, user_id, contact_id, contact_name)
       VALUES ($1,$2,$3,'联系人 B')`,
      [archiveId, USER_B, contactId],
    )
    await pool.query(
      `INSERT INTO archive_stages (id, user_id, archive_id, contact_id, stage_index)
       VALUES ($1,$2,$3,$4,0)`,
      [stageId, USER_B, archiveId, contactId],
    )
    await pool.query(
      `INSERT INTO archive_covered_messages (archive_id, message_id, stage_id)
       VALUES ($1,$2,$3)`,
      [archiveId, messageId, stageId],
    )
    await pool.query(
      `INSERT INTO todo_scan_batches (id, user_id, targets)
       VALUES ($1,$2,$3::jsonb)`,
      [
        scanId,
        USER_B,
        JSON.stringify([{ conversationId, contactId, name: '会话 B', kind: 'direct' }]),
      ],
    )
    await pool.query(
      `INSERT INTO todos (id, user_id, title, contact_id, conversation_id, dedupe_key)
       VALUES ($1,$2,'待办 B',$3,$4,'todo-b-1')`,
      [todoId, USER_B, contactId, conversationId],
    )
    await pool.query(
      `INSERT INTO todo_scan_candidates
         (id, user_id, scan_id, title, conversation_id, contact_id, dedupe_key, todo_id)
       VALUES ($1,$2,$3,'候选 B',$4,$5,'candidate-b-1',$6)`,
      [candidateId, USER_B, scanId, conversationId, contactId, todoId],
    )
    await pool.query(
      `INSERT INTO analysis_projects (id, user_id, title, contact_id)
       VALUES ($1,$2,'项目 B',$3)`,
      [projectId, USER_B, contactId],
    )
    await pool.query(
      `INSERT INTO analysis_sessions
         (id, user_id, source, contact_id, conversation_id, title, fingerprint, project_id)
       VALUES ($1,$2,'contact',$3,$4,'会话 B','fingerprint-b-1',$5)`,
      [sessionId, USER_B, contactId, conversationId, projectId],
    )
    await pool.query(
      `INSERT INTO personas (id, user_id, contact_id, name)
       VALUES ($1,$2,$3,'Persona B')`,
      [personaId, USER_B, contactId],
    )
    await pool.query(
      `INSERT INTO persona_messages (user_id, persona_id, role, content)
       VALUES ($1,$2,'user','hi')`,
      [USER_B, personaId],
    )
    await pool.query(
      `INSERT INTO persona_memories (user_id, persona_id, content)
       VALUES ($1,$2,'memory')`,
      [USER_B, personaId],
    )
    await pool.query(
      `INSERT INTO contact_styles (id, user_id, contact_id, contact_name, profile)
       VALUES ($1,$2,$3,'联系人 B','{}'::jsonb)`,
      [styleId, USER_B, contactId],
    )
    await pool.query(
      `INSERT INTO contact_style_versions (user_id, style_id, version, profile)
       VALUES ($1,$2,1,'{}'::jsonb)`,
      [USER_B, styleId],
    )
    await pool.query(
      `INSERT INTO style_covered_messages (style_id, message_id) VALUES ($1,$2)`,
      [styleId, messageId],
    )
    await pool.query(
      `INSERT INTO advisor_consultations (id, user_id, contact_id, title, problem)
       VALUES ($1,$2,$3,'咨询 B','问题')`,
      [advisorId, USER_B, contactId],
    )

    const result = await deleteContact(USER_B, contactId)
    expect(result.deleted.contacts).toBe(1)
    expect(result.deleted.conversations).toBe(1)
    expect(result.deleted.messages).toBe(1)
    expect(result.deleted.relationship_reports).toBe(1)
    expect(result.deleted.relationship_archives).toBe(1)
    expect(result.deleted.archive_stages).toBe(1)
    expect(result.deleted.todos).toBe(1)
    expect(result.deleted.todo_scan_candidates).toBe(1)
    expect(result.deleted.todo_scan_batches).toBe(1)
    expect(result.deleted.analysis_sessions).toBe(1)
    expect(result.deleted.analysis_projects).toBe(1)
    expect(result.deleted.personas).toBe(1)
    expect(result.deleted.contact_styles).toBe(1)
    expect(result.deleted.advisor_consultations).toBe(1)

    for (const [table, id] of [
      ['contacts', contactId],
      ['conversations', conversationId],
      ['messages', messageId],
      ['relationship_reports', reportId],
      ['relationship_archives', archiveId],
      ['archive_stages', stageId],
      ['todo_scan_batches', scanId],
      ['todos', todoId],
      ['todo_scan_candidates', candidateId],
      ['analysis_projects', projectId],
      ['analysis_sessions', sessionId],
      ['personas', personaId],
      ['contact_styles', styleId],
      ['advisor_consultations', advisorId],
    ] as const) {
      const row = await pool.query(`SELECT id FROM ${table} WHERE id = $1`, [id])
      expect(row.rows, table).toHaveLength(0)
    }

    const otherContact = await pool.query('SELECT id FROM contacts WHERE id = $1', [
      otherContactId,
    ])
    expect(otherContact.rows).toHaveLength(1)
    const otherConversation = await pool.query('SELECT id FROM conversations WHERE id = $1', [
      otherConversationId,
    ])
    expect(otherConversation.rows).toHaveLength(1)
    const otherMessage = await pool.query('SELECT id FROM messages WHERE id = $1', [
      otherMessageId,
    ])
    expect(otherMessage.rows).toHaveLength(1)
    const otherReport = await pool.query('SELECT id FROM relationship_reports WHERE id = $1', [
      otherReportId,
    ])
    expect(otherReport.rows).toHaveLength(1)
  })

  it('删除会话只清理该会话的消息、分析进度与证据候选', async () => {
    const contactId = 'c0000000-0000-4000-8000-000000000001'
    const conversationId = 'c0000000-0000-4000-8000-000000000002'
    const otherConversationId = 'c0000000-0000-4000-8000-000000000003'
    const messageId = 'c0000000-0000-4000-8000-000000000004'
    const otherMessageId = 'c0000000-0000-4000-8000-000000000005'
    const reportId = 'c0000000-0000-4000-8000-000000000006'
    const otherReportId = 'c0000000-0000-4000-8000-000000000007'
    const sessionId = 'c0000000-0000-4000-8000-000000000008'
    const scanId = 'c0000000-0000-4000-8000-000000000009'
    const candidateId = 'c0000000-0000-4000-8000-00000000000a'

    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source)
       VALUES ($1,$2,'wxid_c','联系人 C','wechat')`,
      [contactId, USER_B],
    )
    await pool.query(
      `INSERT INTO conversations (id, user_id, contact_id, title, kind) VALUES
         ($1,$2,$3,'会话 C1','direct'),
         ($4,$2,$3,'会话 C2','direct')`,
      [conversationId, USER_B, contactId, otherConversationId],
    )
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at) VALUES
         ($1,$2,$3,'消息 C1', now()),
         ($4,$2,$5,'消息 C2', now())`,
      [messageId, USER_B, conversationId, otherMessageId, otherConversationId],
    )
    await pool.query(
      `INSERT INTO relationship_reports (id, user_id, contact_id, conversation_id, title, content) VALUES
         ($1,$2,$3,$4,'报告 C1','{}'),
         ($5,$2,$3,$6,'报告 C2','{}')`,
      [reportId, USER_B, contactId, conversationId, otherReportId, otherConversationId],
    )
    await pool.query(
      `INSERT INTO analysis_sessions
         (id, user_id, source, contact_id, conversation_id, title, fingerprint)
       VALUES ($1,$2,'contact',$3,$4,'会话 C1','fingerprint-c-1')`,
      [sessionId, USER_B, contactId, conversationId],
    )
    await pool.query(
      `INSERT INTO todo_scan_batches (id, user_id, targets) VALUES ($1,$2,$3::jsonb)`,
      [scanId, USER_B, JSON.stringify([{ conversationId, contactId, name: '会话 C1', kind: 'direct' }])],
    )
    await pool.query(
      `INSERT INTO todo_scan_candidates
         (id, user_id, scan_id, title, conversation_id, contact_id, dedupe_key)
       VALUES ($1,$2,$3,'候选 C',$4,$5,'candidate-c-1')`,
      [candidateId, USER_B, scanId, conversationId, contactId],
    )

    const result = await deleteConversation(USER_B, conversationId)
    expect(result.deleted.conversations).toBe(1)
    expect(result.deleted.messages).toBe(1)
    expect(result.deleted.analysis_sessions).toBe(1)
    expect(result.deleted.todo_scan_candidates).toBe(1)
    expect(result.deleted.todo_scan_batches).toBe(1)

    expect(
      (await pool.query('SELECT id FROM messages WHERE id = $1', [messageId])).rows,
    ).toHaveLength(0)
    expect(
      (await pool.query('SELECT id FROM messages WHERE id = $1', [otherMessageId])).rows,
    ).toHaveLength(1)
    expect(
      (await pool.query('SELECT id FROM conversations WHERE id = $1', [conversationId])).rows,
    ).toHaveLength(0)
    expect(
      (await pool.query('SELECT id FROM contacts WHERE id = $1', [contactId])).rows,
    ).toHaveLength(1)
    // 报告保留，但会话关联被置空。
    const report = await pool.query<{ conversation_id: string | null }>(
      'SELECT conversation_id FROM relationship_reports WHERE id = $1',
      [reportId],
    )
    expect(report.rows[0]?.conversation_id).toBeNull()
  })

  it('删除全部数据覆盖所有业务表，保留账号与非敏感设置', async () => {
    await insertUser(USER_C, 'delete-all@example.com')
    const contactId = 'd0000000-0000-4000-8000-000000000001'
    const conversationId = 'd0000000-0000-4000-8000-000000000002'
    const messageId = 'd0000000-0000-4000-8000-000000000003'
    const reportId = 'd0000000-0000-4000-8000-000000000004'
    const todoId = 'd0000000-0000-4000-8000-000000000005'

    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source)
       VALUES ($1,$2,'wxid_d','联系人 D','wechat')`,
      [contactId, USER_C],
    )
    await pool.query(
      `INSERT INTO conversations (id, user_id, contact_id, title, kind)
       VALUES ($1,$2,$3,'会话 D','direct')`,
      [conversationId, USER_C, contactId],
    )
    await pool.query(
      `INSERT INTO messages (id, user_id, conversation_id, content, sent_at)
       VALUES ($1,$2,$3,'消息 D', now())`,
      [messageId, USER_C, conversationId],
    )
    await pool.query(
      `INSERT INTO relationship_reports (id, user_id, contact_id, title, content)
       VALUES ($1,$2,$3,'报告 D','{}')`,
      [reportId, USER_C, contactId],
    )
    await pool.query(
      `INSERT INTO todos (id, user_id, title, contact_id, dedupe_key)
       VALUES ($1,$2,'待办 D',$3,'todo-d-1')`,
      [todoId, USER_C, contactId],
    )
    await pool.query(
      `INSERT INTO user_settings (user_id, settings) VALUES ($1, '{"theme":"dark"}'::jsonb)`,
      [USER_C],
    )

    await insertUser(USER_D, 'other-user@example.com')
    await pool.query(
      `INSERT INTO contacts (id, user_id, external_id, display_name, source)
       VALUES ('d0000000-0000-4000-8000-000000000099',$1,'wxid_other','其他用户联系人','wechat')`,
      [USER_D],
    )

    const result = await deleteAllUserData(USER_C)
    expect(result.deleted.contacts).toBe(1)
    expect(result.deleted.conversations).toBe(1)
    expect(result.deleted.messages).toBe(1)
    expect(result.deleted.relationship_reports).toBe(1)
    expect(result.deleted.todos).toBe(1)

    const user = await pool.query('SELECT id FROM users WHERE id = $1', [USER_C])
    expect(user.rows).toHaveLength(1)
    const settings = await pool.query('SELECT user_id FROM user_settings WHERE user_id = $1', [
      USER_C,
    ])
    expect(settings.rows).toHaveLength(1)
    const otherContact = await pool.query<{ user_id: string }>(
      'SELECT user_id FROM contacts WHERE id = $1',
      ['d0000000-0000-4000-8000-000000000099'],
    )
    expect(otherContact.rows[0]?.user_id).toBe(USER_D)
  })

  it('头像清理失败写入任务，启动重试成功后删除文件', async () => {
    const uin = '123456789'
    const file = '0123456789abcdef0123456789abcdef-0123456789abcdef.jpg'
    const avatarDir = path.join(tempRoot, 'qq-avatars', uin)
    await mkdir(avatarDir, { recursive: true })
    const avatarPath = path.join(avatarDir, file)
    await writeFile(avatarPath, 'avatar')

    await pool.query(
      `INSERT INTO cleanup_tasks (user_id, kind, target, attempts, last_error)
       VALUES ($1, 'qq_avatar', $2, 1, 'delete_failed')`,
      [USER_A, file],
    )

    const result = await runPendingCleanupTasks()
    expect(result.failed).toBe(0)
    expect(result.removed).toBeGreaterThanOrEqual(1)
    await expect(stat(avatarPath)).rejects.toThrow()
    const task = await pool.query('SELECT id FROM cleanup_tasks WHERE target = $1', [file])
    expect(task.rows).toHaveLength(0)
  })

  it('达到最大尝试次数的清理任务保留且不再执行', async () => {
    const file = 'ffffffffffffffffffffffffffffffff-ffffffffffffffff.jpg'
    await pool.query(
      `INSERT INTO cleanup_tasks (user_id, kind, target, attempts, last_error)
       VALUES ($1, 'unknown_kind', $2, 3, 'delete_failed')`,
      [USER_A, file],
    )

    const result = await runPendingCleanupTasks()
    expect(result.processed).toBe(0)
    const task = await pool.query<{ attempts: number }>(
      'SELECT attempts FROM cleanup_tasks WHERE target = $1',
      [file],
    )
    expect(task.rows[0]?.attempts).toBe(3)
  })
})
