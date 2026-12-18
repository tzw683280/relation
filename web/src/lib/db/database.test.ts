import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  getDatabaseIssue,
  mapDatabaseOpenError,
  openDatabase,
  resetRelationDatabaseForTests,
} from '@/lib/db'
import { DATA_MIGRATIONS, readSchemaVersion, runDataMigrations } from '@/lib/db/migrations'
import { RELATION_DB_NAME, SCHEMA_VERSION } from '@/lib/db/schema'
import { isAppError } from '@/lib/errors'

describe('本地数据库结构', () => {
  beforeEach(async () => {
    await resetRelationDatabaseForTests()
  })

  afterEach(async () => {
    await resetRelationDatabaseForTests()
  })

  it('按 schema v2 建立全部业务表', async () => {
    const db = await openDatabase()
    const names = db.tables.map((table) => table.name).sort()

    expect(names).toHaveLength(21)
    expect(names).toEqual(
      expect.arrayContaining([
        'contacts',
        'conversations',
        'messages',
        'contactKeys',
        'deviceKeys',
        'jobs',
        'settings',
        'providerConfigs',
      ]),
    )
    expect(getDatabaseIssue()).toBeNull()
  })

  it('从 v1 升级到 v2 只新增表，不清空旧 persona 与顾问数据', async () => {
    const legacy = new Dexie(RELATION_DB_NAME)
    legacy.version(1).stores({
      personas: 'id, contactId, mode, updatedAt',
      advisorSessions: 'id, contactId, updatedAt, status',
      advisorMessages: 'id, sessionId, contactId',
      simulationSessions: 'id',
    })
    await legacy.open()
    await legacy.table('personas').put({ id: 'p1', contactId: 'c1', mode: 'style', updatedAt: 1 })
    await legacy
      .table('advisorSessions')
      .put({ id: 's1', contactId: 'c1', status: 'active', updatedAt: 1 })
    await legacy.table('advisorMessages').put({ id: 'm1', sessionId: 's1', contactId: 'c1' })
    await legacy.table('simulationSessions').put({ id: 'sim1', personaId: 'p1' })
    legacy.close()

    const db = await openDatabase()
    expect(await db.personas.get('p1')).toMatchObject({ id: 'p1', contactId: 'c1' })
    expect(await db.advisorSessions.get('s1')).toMatchObject({ id: 's1', contactId: 'c1' })
    expect(await db.advisorMessages.get('m1')).toMatchObject({ id: 'm1', sessionId: 's1' })
    expect(await db.simulationSessions.get('sim1')).toMatchObject({ id: 'sim1' })
    expect(db.tables.some((table) => table.name === 'deviceKeys')).toBe(true)
  })

  it('数据迁移登记表可重复运行且幂等', async () => {
    let runs = 0
    const migrations = [
      {
        id: 'test-migration-1',
        description: '测试迁移',
        run: () => {
          runs += 1
          return Promise.resolve()
        },
      },
    ]

    expect(await runDataMigrations(migrations)).toEqual(['test-migration-1'])
    expect(await runDataMigrations(migrations)).toEqual([])
    expect(runs).toBe(1)
    expect(await readSchemaVersion()).toBe(SCHEMA_VERSION)
    expect(DATA_MIGRATIONS).toHaveLength(0)
  })

  it('数据库版本过新时进入「版本不支持」而不是继续写入', () => {
    // fake-indexeddb 不会像真实浏览器那样在降级打开时抛 VersionError，
    // 因此这里直接验证错误映射；真实浏览器行为由 E2E 的持久化用例覆盖。
    const versionError = new Error('Version error')
    versionError.name = 'VersionError'

    const mapped = mapDatabaseOpenError(versionError)
    expect(isAppError(mapped) && mapped.code).toBe('E_DATABASE_UNSUPPORTED')
    expect(getDatabaseIssue()).toBe('newer-version')

    const storage = mapDatabaseOpenError(new Error('QuotaExceededError'))
    expect(isAppError(storage) && storage.code).toBe('E_STORAGE_UNAVAILABLE')
  })
})
