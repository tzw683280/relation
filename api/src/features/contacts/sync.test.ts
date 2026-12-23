import { afterAll, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { markSourcePresence, syncProfiles } from './sync.js'

const db = new PGlite('memory://')
vi.mock('../../db/pool.js', () => ({
  pool: { query: (sql:string,args:unknown[])=>db.query(sql,args) },
}))
afterAll(async()=>db.close())

it('updates the matching account once, retaining remarks, fallback avatars and manual fields',async()=>{
  const id='4c8b0d5a-b448-41cb-bf51-464c9c69612a'
  const key='wx:one:peer'
  await db.exec(`CREATE TABLE contacts(id uuid PRIMARY KEY,user_id text,source text,external_id text,display_name text,remark text,avatar_url text,metadata jsonb,updated_at timestamptz);
    CREATE TABLE conversations(user_id text,contact_id uuid,external_id text,title text);`)
  await db.query(`INSERT INTO contacts VALUES ($1,'user','wechat',$2,'old','manual','https://old','{"tag":"keep"}','2020-01-01')`,[id,key])
  await db.query(`INSERT INTO conversations VALUES ('user',$1,$2,'old')`,[id,key])
  const item={id,key,name:'new',kind:'direct',updatedAt:'2020-01-01T00:00:00Z',remark:'source'}
  const input={source:'wechat',account:'one',items:[item]}
  expect(await syncProfiles('user',{...input,account:'other'})).toEqual({changed:0,skipped:1})
  expect(await syncProfiles('other',input)).toEqual({changed:0,skipped:1})
  expect(await syncProfiles('user',input)).toEqual({changed:1,skipped:0})
  expect(await syncProfiles('user',input)).toEqual({changed:0,skipped:1})
  const {rows}=await db.query('SELECT display_name,title,remark,avatar_url,metadata FROM contacts JOIN conversations ON contact_id=id')
  expect(rows[0]).toMatchObject({display_name:'new',title:'new',remark:'manual',avatar_url:'https://old',metadata:{tag:'keep',sourceRemark:'source'}})
},15000)

it('marks source-deleted contacts without removing saved archives', async () => {
  const kept = 'aaaaaaaa-b448-41cb-bf51-464c9c69612a'
  const gone = 'bbbbbbbb-b448-41cb-bf51-464c9c69612a'
  await db.query(
    `INSERT INTO contacts VALUES ($1,'user','wechat',$2,'kept',null,null,'{"accountWxid":"one"}','2020-01-01')`,
    [kept, 'wx:one:alive'],
  )
  await db.query(
    `INSERT INTO contacts VALUES ($1,'user','wechat',$2,'gone',null,null,'{"accountWxid":"one"}','2020-01-01')`,
    [gone, 'wx:one:deleted'],
  )
  expect(
    await markSourcePresence('user', {
      source: 'wechat',
      account: 'one',
      presentKeys: ['alive', 'wx:one:alive', 'peer', 'wx:one:peer'],
    }),
  ).toEqual({ marked: 1, restored: 0 })
  const { rows } = await db.query('SELECT id, metadata FROM contacts WHERE id = ANY($1::uuid[])', [
    [kept, gone],
  ])
  expect(rows.find((row) => row.id === kept)?.metadata.sourceUnavailable).not.toBe(true)
  expect(rows.find((row) => row.id === gone)?.metadata.sourceUnavailable).toBe(true)
  expect(
    await markSourcePresence('user', {
      source: 'wechat',
      account: 'one',
      presentKeys: ['alive', 'deleted', 'peer'],
    }),
  ).toEqual({ marked: 0, restored: 1 })
}, 15000)
