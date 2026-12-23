import { createHash } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, expect, it, vi } from 'vitest'
import { qqCoverage } from './coverage.js'

const db = new PGlite('memory://')
vi.mock('../../db/pool.js', () => ({
  pool: { query: (sql: string, args: unknown[]) => db.query(sql, args) },
}))
afterAll(async () => db.close())

it('fingerprints live QQ rows in numeric order, scoped to user, account and session', async () => {
  const id = 'qq:12345:private:peer'
  await db.exec(`
    CREATE TABLE contacts(id int, user_id text, source text, external_id text);
    CREATE TABLE conversations(id int, contact_id int, user_id text, external_id text, kind text);
    CREATE TABLE messages(conversation_id int, user_id text, external_id text, sent_at timestamptz);
    INSERT INTO contacts VALUES (1,'u','qq','${id}'),(2,'u','qq','qq:22345:private:peer');
    INSERT INTO conversations VALUES (1,1,'u','${id}','direct'),(2,2,'u','qq:22345:private:peer','direct');
    INSERT INTO messages VALUES
      (1,'u','qq:12345:private:9007199254740993',to_timestamp(99)),
      (1,'u','qq:12345:private:2',to_timestamp(99)),
      (1,'u','qq:12345:group:3',to_timestamp(99)),
      (1,'v','qq:12345:private:4',to_timestamp(99)),
      (2,'u','qq:22345:private:2',to_timestamp(99));
  `)
  const digest = (s: string) => createHash('sha256').update(s).digest('hex')
  expect(await qqCoverage('u', [id])).toEqual([
    { externalId: id, count: 2, digest: digest('99:2\n99:9007199254740993\n') },
  ])
  expect(await qqCoverage('v', [id])).toEqual([])
  await db.exec("DELETE FROM messages WHERE external_id='qq:12345:private:9007199254740993'")
  expect(await qqCoverage('u', [id])).toEqual([
    { externalId: id, count: 1, digest: digest('99:2\n') },
  ])
  await db.exec('DELETE FROM contacts WHERE id=1')
  expect(await qqCoverage('u', [id])).toEqual([])
}, 15000)
