import pg from 'pg'

import { config } from '../config.js'
import { LocalDatabase } from './local.js'
import { lockDatabaseDirectory } from './directory-lock.js'

/**
 * 数据库入口。
 *
 * - 云端/开发模式：连接 PostgreSQL（行为与之前完全一致）。
 * - 本地优先模式（RELATION_LOCAL_MODE=true）：使用嵌入式 PGlite，
 *   数据保存在 RELATION_DATA_DIR，不要求用户安装数据库。
 *
 * 两种实现都暴露 pg.Pool 的 query/connect/end 接口，现有业务代码无需改写。
 */
const releaseDirectory = config.localMode ? await lockDatabaseDirectory(config.dataDir) : null
const localDatabase = config.localMode ? new LocalDatabase(config.dataDir) : null

const pgPool = localDatabase
  ? null
  : new pg.Pool({
      connectionString: config.databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    })

export const pool = (localDatabase ?? pgPool) as unknown as pg.Pool

/** 仅本地模式存在；用于恢复前快照等本地能力。 */
export { localDatabase }

export async function closeDatabase(): Promise<void> {
  await pool.end()
  await releaseDirectory?.()
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: readonly unknown[],
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params as unknown[])
}
