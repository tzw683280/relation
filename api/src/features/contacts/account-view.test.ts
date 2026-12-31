import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { contactRoutes } from './routes.js'
import { reportRoutes } from '../reports/routes.js'
import { todoRoutes } from '../todos/routes.js'
import { accountViewSql } from '../../lib/platform.js'

const db = new PGlite('memory://')
vi.mock('../../db/pool.js', () => ({
  pool: { query: (sql: string, args: unknown[]) => db.query(sql, args) },
}))
vi.mock('../../lib/auth.js', () => ({
  requireAuth: (_: unknown, next: () => Promise<void>) => next(),
  userIdOf: () => 'test',
}))

beforeAll(async () => {
  await db.exec(`
    CREATE TABLE contacts(id uuid DEFAULT gen_random_uuid(),user_id text,source text,external_id text,metadata jsonb,
      display_name text DEFAULT 'same',remark text,avatar_url text,created_at timestamp,updated_at timestamp);
    CREATE TABLE conversations(id uuid DEFAULT gen_random_uuid(),user_id text,contact_id uuid,external_id text,kind text,title text);
    CREATE TABLE messages(user_id text,conversation_id uuid,sent_at timestamp);
    CREATE TABLE todos(user_id text,contact_id uuid,status text,due_at timestamp);
    CREATE TABLE todo_scan_batches(id uuid DEFAULT gen_random_uuid(),user_id text,status text,provider text,model text,
      targets jsonb,"range" jsonb,message_count int,candidate_count int,checkpoint jsonb,error text,
      created_at timestamp,completed_at timestamp);
    CREATE TABLE relationship_reports(id uuid DEFAULT gen_random_uuid(), user_id text,contact_id uuid,conversation_id uuid,
      project_id uuid,title text,content jsonb,model_provider text,model_name text,status text DEFAULT 'completed',
      report_kind text,source_report_ids jsonb,created_at timestamp,updated_at timestamp);
    INSERT INTO contacts(user_id,source,external_id,metadata) VALUES
      ('test','wechat','wx:a_b:same','{}'),('test','wechat','wx:axb:same','{"accountWxid":"axb"}'),
      ('other','wechat','wx:a_b:other','{}'),('test','wechat','peer','{"accountWxid":"a_b"}'),
      ('test','wechat','unbound','{}'),('test','file','file','{}'),
      ('test','wechat','wx:a_b:conflict','{"accountWxid":"axb"}'),
      ('test','qq','qq:12345:private:x','{}'),('test','qq','qq:123456:private:x','{"accountUin":123456}'),
      ('test','qq','qq:12345:group:z','{"accountUin":"123456"}');
    INSERT INTO conversations(user_id,contact_id,external_id,kind) SELECT user_id,id,external_id,'direct' FROM contacts;
    INSERT INTO messages SELECT user_id,id,now() FROM conversations;
    INSERT INTO todos SELECT user_id,id,'pending',null FROM contacts;
    INSERT INTO todo_scan_batches(user_id,targets)
      SELECT user_id,jsonb_build_array(jsonb_build_object('contactId',id)) FROM contacts;
    INSERT INTO relationship_reports(user_id,contact_id,title,created_at)
      SELECT user_id,id,external_id,'2026-01-01' FROM contacts;
    INSERT INTO relationship_reports(user_id,title,created_at) VALUES ('test','independent','2026-02-01');`)
}, 20000)
afterAll(async () => db.close())

it('only returns known local account IDs, scoped badges and scan records', async () => {
  const accounts = await contactRoutes.request('/source-accounts?platform=wechat')
  expect((await accounts.json()).data.accounts.sort()).toEqual(['a_b', 'axb'])
  const query = '?platform=wechat&view=account:a_b'
  const counts = await todoRoutes.request('/counts' + query)
  expect((await counts.json()).data.uncompleted).toBe(2)
  const scans = await todoRoutes.request('/scans' + query)
  expect((await scans.json()).data.items).toHaveLength(2)
})

async function read(platform: string, view: string, extra = '') {
  const query = '?platform=' + platform + '&view=' + encodeURIComponent(view) + extra
  const overview = await contactRoutes.request('/overview' + query)
  const reports = await reportRoutes.request('/' + query)
  expect([overview.status, reports.status]).toEqual([200, 200])
  const contacts = (await overview.json()).data
  const history = (await reports.json()).data
  expect(contacts.scoped && history.scoped).toBe(true)
  return {
    contacts: contacts.items as {
      id: string
      externalId: string
      messageCount: number
      reportCount: number
    }[],
    reports: history.items as { id: string; title: string }[],
    total: history.total,
  }
}

it.each([
  ['wechat', 'a_b', 'axb', ['peer', 'wx:a_b:same'], ['wx:axb:same']],
  ['qq', '12345', '123456', ['qq:12345:private:x'], ['qq:123456:private:x']],
] as const)(
  'isolates %s statistics, report pages and deep links and restores A after B',
  async (platform, a, b, first, second) => {
    const one = await read(platform, 'account:' + a)
    const two = await read(platform, 'account:' + b)
    expect(one.contacts.map((c) => c.externalId).sort()).toEqual(first)
    expect(two.contacts.map((c) => c.externalId)).toEqual(second)
    expect(one.contacts.every((c) => c.messageCount === 1 && c.reportCount === 1)).toBe(true)
    expect(one.reports.map((r) => r.title).sort()).toEqual(first)
    expect(two.reports.map((r) => r.title)).toEqual(second)
    const page = await read(platform, 'account:' + a, '&limit=1')
    expect(page.total).toBe(first.length)
    expect(page.reports).toHaveLength(1)
    expect(await read(platform, 'account:' + b, '&contactId=' + one.contacts[0]!.id)).toEqual({
      contacts: [],
      reports: [],
      total: 0,
    })
    expect((await read(platform, 'account:' + b, '&reportId=' + one.reports[0]!.id)).reports).toEqual([])
    expect(await read(platform, 'account:' + a)).toEqual(one)
  },
)

it('separates unbound contacts and files and rejects invalid scopes', async () => {
  const local = await read('wechat', 'local')
  expect(local.reports.map((r) => r.title).sort()).toEqual(['file', 'independent', 'unbound'])
  expect((await read('wechat', 'account:new')).total).toBe(0)
  expect(() => accountViewSql('qq', 'local', [])).toThrow()
  expect(() => accountViewSql('wechat', 'account:', [])).toThrow()
  expect(() => accountViewSql(null, 'account:12345', [])).toThrow()
})
