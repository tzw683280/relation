import path from 'node:path'
import type { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'

const testDbUrl = process.env.TEST_DATABASE_URL

describe.skipIf(!testDbUrl)('后端集成测试（需测试数据库）', () => {
  let app: Hono
  let pool: Pool

  beforeAll(async () => {
    // 必须在导入 config/pool/app 之前设置，config 在导入期读取环境变量。
    process.env.DATABASE_URL = testDbUrl
    process.env.NODE_ENV = 'test'

    const [{ runMigrations }, poolModule] = await Promise.all([
      import('./db/migrate.js'),
      import('./db/pool.js'),
    ])
    pool = poolModule.pool
    await runMigrations(path.resolve(process.cwd(), 'migrations'))
    await pool.query(
      `TRUNCATE persona_memories, persona_messages, personas, relationship_reports,
       messages, conversations, contacts, password_reset_tokens, sessions, users CASCADE`,
    )
    app = (await import('./app.js')).app
  })

  afterAll(async () => {
    await pool?.end()
  })

  async function api(
    method: string,
    pathname: string,
    body?: unknown,
    token?: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await app.request(pathname, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, json: (await res.json()) as Record<string, unknown> }
  }

  function data(json: Record<string, unknown>): Record<string, unknown> {
    return json.data as Record<string, unknown>
  }

  it('注册、登录、获取当前用户、退出登录全流程', async () => {
    const reg = await api('POST', '/api/v1/auth/register', {
      email: 'alice@example.com',
      username: 'Alice',
      password: 'password-123',
    })
    expect(reg.status).toBe(201)
    const regData = data(reg.json)
    expect(regData.user).toMatchObject({ email: 'alice@example.com', username: 'Alice' })
    expect(regData.token).toBeTruthy()
    expect(JSON.stringify(reg.json)).not.toContain('password-123')

    const me = await api('GET', '/api/v1/auth/me', undefined, regData.token as string)
    expect(me.status).toBe(200)
    expect(data(me.json).user).toMatchObject({ email: 'alice@example.com' })

    const login = await api('POST', '/api/v1/auth/login', {
      email: 'alice@example.com',
      password: 'password-123',
    })
    expect(login.status).toBe(200)
    expect(data(login.json).token).toBeTruthy()

    const logout = await api('POST', '/api/v1/auth/logout', undefined, regData.token as string)
    expect(logout.status).toBe(200)

    const meAfter = await api('GET', '/api/v1/auth/me', undefined, regData.token as string)
    expect(meAfter.status).toBe(401)
  })

  it('重复邮箱注册返回 409，错误密码返回 401', async () => {
    const dup = await api('POST', '/api/v1/auth/register', {
      email: 'alice@example.com',
      username: 'Alice2',
      password: 'password-123',
    })
    expect(dup.status).toBe(409)

    const bad = await api('POST', '/api/v1/auth/login', {
      email: 'alice@example.com',
      password: 'wrong-password',
    })
    expect(bad.status).toBe(401)
  })

  it('不同用户之间的数据严格隔离', async () => {
    const a = await api('POST', '/api/v1/auth/register', {
      email: 'bob@example.com',
      username: 'Bob',
      password: 'password-123',
    })
    const tokenA = data(a.json).token as string

    const contactA = await api(
      'POST',
      '/api/v1/contacts',
      { externalId: 'wxid_bob_friend', displayName: 'Bob 的好友' },
      tokenA,
    )
    expect(contactA.status).toBe(201)
    const contactId = data(contactA.json).item as { id: string }

    const b = await api('POST', '/api/v1/auth/register', {
      email: 'carol@example.com',
      username: 'Carol',
      password: 'password-123',
    })
    const tokenB = data(b.json).token as string

    // B 看不到 A 的联系人
    const listB = await api('GET', '/api/v1/contacts', undefined, tokenB)
    expect(data(listB.json).items).toEqual([])
    const getByB = await api('GET', `/api/v1/contacts/${contactId.id}`, undefined, tokenB)
    expect(getByB.status).toBe(404)
    const delByB = await api('DELETE', `/api/v1/contacts/${contactId.id}`, undefined, tokenB)
    expect(delByB.status).toBe(404)

    // A 本人可读可删
    const getByA = await api('GET', `/api/v1/contacts/${contactId.id}`, undefined, tokenA)
    expect(getByA.status).toBe(200)
    const delByA = await api('DELETE', `/api/v1/contacts/${contactId.id}`, undefined, tokenA)
    expect(delByA.status).toBe(200)
  })

  it('会话与消息按归属读写，批量导入成功', async () => {
    const a = await api('POST', '/api/v1/auth/register', {
      email: 'dave@example.com',
      username: 'Dave',
      password: 'password-123',
    })
    const tokenA = data(a.json).token as string

    const contact = await api(
      'POST',
      '/api/v1/contacts',
      { externalId: 'wxid_dave_friend', displayName: 'Dave 的好友' },
      tokenA,
    )
    const contactId = (data(contact.json).item as { id: string }).id

    const conv = await api(
      'POST',
      '/api/v1/conversations',
      { contactId, title: '与好友的对话', kind: 'direct' },
      tokenA,
    )
    expect(conv.status).toBe(201)
    const convId = (data(conv.json).item as { id: string }).id

    const batch = await api(
      'POST',
      `/api/v1/messages/batch?conversationId=${convId}`,
      {
        messages: [
          {
            senderId: 'me',
            senderIsSelf: true,
            kind: 'text',
            content: '你好，在吗？',
            sentAt: '2026-11-24T10:00:00.000Z',
            seq: 1,
          },
          {
            senderId: 'wxid_dave_friend',
            senderName: '好友',
            kind: 'text',
            content: '在的，怎么了？',
            sentAt: '2026-11-24T10:01:00.000Z',
            seq: 2,
          },
        ],
      },
      tokenA,
    )
    expect(batch.status).toBe(201)
    expect(data(batch.json).count).toBe(2)

    const list = await api('GET', `/api/v1/messages?conversationId=${convId}`, undefined, tokenA)
    const items = data(list.json).items as Array<Record<string, unknown>>
    expect(items).toHaveLength(2)
    expect(items[0]?.content).toBe('你好，在吗？')
    expect(items[1]?.senderName).toBe('好友')
  })

  it('密码重置：dev 模式返回令牌，确认后旧会话失效', async () => {
    const reg = await api('POST', '/api/v1/auth/register', {
      email: 'reset@example.com',
      username: 'Reset',
      password: 'old-password-1',
    })
    const token = data(reg.json).token as string

    const req = await api('POST', '/api/v1/auth/password-reset/request', {
      email: 'reset@example.com',
    })
    expect(req.status).toBe(200)
    const devToken = data(req.json).devToken as string | null
    expect(devToken).toBeTruthy()

    const confirm = await api('POST', '/api/v1/auth/password-reset/confirm', {
      token: devToken,
      password: 'new-password-2',
    })
    expect(confirm.status).toBe(200)

    // 旧会话被吊销
    const meAfter = await api('GET', '/api/v1/auth/me', undefined, token)
    expect(meAfter.status).toBe(401)

    // 新密码可登录
    const login = await api('POST', '/api/v1/auth/login', {
      email: 'reset@example.com',
      password: 'new-password-2',
    })
    expect(login.status).toBe(200)
  })

  it('分析项目、批次元数据与整合报告可持久化，重复文件自动复用', async () => {
    const reg = await api('POST', '/api/v1/auth/register', {
      email: 'project@example.com',
      username: 'Project',
      password: 'password-123',
    })
    const token = data(reg.json).token as string

    const created = await api(
      'POST',
      '/api/v1/analysis/projects',
      { title: '聊天记录.txt', fileChecksum: 'checksum-abc' },
      token,
    )
    expect(created.status).toBe(201)
    const projectId = (data(created.json).item as { id: string }).id

    // 同一文件再次上传：复用项目，不重复创建。
    const again = await api(
      'POST',
      '/api/v1/analysis/projects',
      { title: '聊天记录.txt', fileChecksum: 'checksum-abc' },
      token,
    )
    expect(again.status).toBe(200)
    expect((data(again.json).item as { id: string }).id).toBe(projectId)
    expect(data(again.json).created).toBe(false)

    const sessionBody = {
      source: 'file',
      projectId,
      batchIndex: 0,
      batchTotal: 2,
      fileName: '聊天记录.txt',
      fileChecksum: 'checksum-abc',
      rangeFrom: 0,
      rangeTo: 2,
      rangeFirstAt: 1_700_000_000_000,
      rangeLastAt: 1_700_000_060_000,
      title: '聊天记录.txt · 第 1/2 批',
      fingerprint: 'checksum-abc:0',
      contactName: '聊天记录.txt',
      conversationTitle: '聊天记录.txt',
      messages: [
        {
          id: 'm-1',
          sender: '我',
          senderIsSelf: true,
          timestamp: 1_700_000_000_000,
          timeLabel: '2026-01-01 10:00',
          text: '你好',
        },
        {
          id: 'm-2',
          sender: '对方',
          senderIsSelf: false,
          timestamp: 1_700_000_060_000,
          timeLabel: '2026-01-01 10:01',
          text: '在的',
        },
      ],
      messageTotal: 2,
      messageChars: 6,
    }

    const session = await api('POST', '/api/v1/analysis/sessions', sessionBody, token)
    expect(session.status).toBe(201)
    const sessionItem = data(session.json).item as Record<string, unknown>
    expect(sessionItem).toMatchObject({
      projectId,
      batchIndex: 0,
      batchTotal: 2,
      fileName: '聊天记录.txt',
      rangeFrom: 0,
      rangeTo: 2,
      rangeFirstAt: 1_700_000_000_000,
    })

    // 同一批次重复提交不会创建第二条记录。
    const duplicate = await api('POST', '/api/v1/analysis/sessions', sessionBody, token)
    expect(data(duplicate.json).created).toBe(false)
    expect((data(duplicate.json).item as { id: string }).id).toBe(sessionItem.id)

    const byProject = await api(
      'GET',
      `/api/v1/analysis/sessions?projectId=${projectId}`,
      undefined,
      token,
    )
    expect((data(byProject.json).items as unknown[]).length).toBe(1)
    const byChecksum = await api(
      'GET',
      '/api/v1/analysis/sessions?fileChecksum=checksum-abc',
      undefined,
      token,
    )
    expect((data(byChecksum.json).items as unknown[]).length).toBe(1)

    const firstReport = await api(
      'POST',
      '/api/v1/reports',
      {
        projectId,
        title: '第 1 批报告',
        content: { headline: '第一批' },
        reportKind: 'single',
      },
      token,
    )
    expect(firstReport.status).toBe(201)
    const firstReportId = (data(firstReport.json).item as { id: string }).id

    const integrated = await api(
      'POST',
      '/api/v1/reports',
      {
        projectId,
        title: '整合关系报告',
        content: { headline: '整合' },
        reportKind: 'integrated',
        sourceReportIds: [firstReportId],
      },
      token,
    )
    expect(integrated.status).toBe(201)
    const integratedItem = data(integrated.json).item as Record<string, unknown>
    expect(integratedItem).toMatchObject({
      projectId,
      reportKind: 'integrated',
      sourceReportIds: [firstReportId],
    })

    const reports = await api('GET', `/api/v1/reports?projectId=${projectId}`, undefined, token)
    const reportItems = data(reports.json).items as Array<Record<string, unknown>>
    expect(reportItems.map((item) => item.reportKind)).toEqual(['integrated', 'single'])
  })
})
