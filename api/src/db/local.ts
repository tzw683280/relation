import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

import { PGlite } from '@electric-sql/pglite'

/**
 * 本地优先模式的嵌入式数据库适配层。
 *
 * PGlite 是编译为 WASM 的 PostgreSQL，能直接执行 api/migrations 中的现有 SQL，
 * 因此本地模式不需要把全部业务查询改写成另一套 SQL 方言。
 *
 * 关键约束：PGlite 只有一个数据库连接。
 * - 单个查询由 PGlite 内部串行执行；
 * - 事务（BEGIN/COMMIT）必须按请求串行，避免两个请求的 BEGIN/COMMIT 交错。
 *   这里用「事务闸门 + AsyncLocalStorage」实现：事务持有期间，其它请求的查询等待，
 *   而事务所属请求自身的查询可以直接执行（相当于 pg 的同一连接语义）。
 */

export interface LocalQueryResult<T = Record<string, unknown>> {
  rows: T[]
  rowCount: number
  command?: string
  fields: Array<{ name: string; dataTypeID: number }>
}

export class LocalDatabaseError extends Error {
  code?: string
  detail?: string
  hint?: string

  constructor(message: string, code?: string) {
    super(message)
    this.name = 'LocalDatabaseError'
    this.code = code
  }
}

/** 请求级上下文：由 app 中间件写入，用于判断当前查询属于哪个请求。 */
export const localDbContext = new AsyncLocalStorage<{ requestId: string }>()

function currentRequestId(): string {
  return localDbContext.getStore()?.requestId ?? `op-${randomUUID()}`
}

/** 事务闸门：同一时刻只允许一个逻辑请求持有事务。 */
class TransactionGate {
  private owner: string | null = null
  private depth = 0
  private waiters: Array<() => void> = []

  async acquire(id: string): Promise<void> {
    while (this.owner !== null && this.owner !== id) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    this.owner = id
    this.depth += 1
  }

  release(): void {
    this.depth -= 1
    if (this.depth > 0) return
    this.owner = null
    const waiters = this.waiters
    this.waiters = []
    for (const wake of waiters) wake()
  }

}

function isBegin(text: string): boolean {
  return /^\s*BEGIN\b/i.test(text)
}

function isEndOfTransaction(text: string): boolean {
  return /^\s*(COMMIT|END|ROLLBACK|ABORT)\b/i.test(text)
}

function toLocalResult<T>(result: {
  rows: unknown[]
  rowCount?: number
  affectedRows?: number
  command?: string
  fields?: Array<{ name: string; dataTypeID: number }>
}): LocalQueryResult<T> {
  const rows = (result.rows ?? []) as T[]
  const rowCount = result.rowCount ?? result.affectedRows ?? rows.length
  return {
    rows,
    rowCount,
    command: result.command,
    fields: result.fields ?? [],
  }
}

export class LocalDatabase {
  private readonly db: PGlite
  private readonly gate = new TransactionGate()
  private clientCounter = 0

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true })
    this.db = new PGlite(dataDir)
  }

  private async exec<T>(
    text: string,
    params?: readonly unknown[],
  ): Promise<LocalQueryResult<T>> {
    try {
      if (params && params.length > 0) {
        const result = await this.db.query(text, params as unknown[])
        return toLocalResult<T>(result)
      }
      // 无参数查询走简单查询协议，支持迁移文件里的多语句 SQL。
      const results = await this.db.exec(text)
      const last = results[results.length - 1]
      return toLocalResult<T>(last ?? { rows: [] })
    } catch (error) {
      if (error instanceof Error) {
        const dbError = error as Error & { code?: string; detail?: string; hint?: string }
        throw new LocalDatabaseError(error.message, dbError.code)
      }
      throw error
    }
  }

  /** 非事务查询：若有其它请求持有事务，则等待事务结束。 */
  async query<T = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<LocalQueryResult<T>> {
    const id = currentRequestId()
    await this.gate.acquire(id)
    try {
      return await this.exec<T>(text, params)
    } finally {
      this.gate.release()
    }
  }

  /** 获取事务客户端；BEGIN 时获取闸门，COMMIT/ROLLBACK 时释放。 */
  connect(): LocalClient {
    this.clientCounter += 1
    const ownerId = currentRequestId()
    return new LocalClient(this, this.gate, ownerId, this.clientCounter)
  }

  async close(): Promise<void> {
    await this.db.close()
  }

  /** 与 pg.Pool 的 end() 对齐，供 CLI 迁移脚本关闭数据库。 */
  async end(): Promise<void> {
    await this.close()
  }

  /**
   * 生成数据目录一致快照（gzip tar），用于恢复前的安全保护。
   * 快照写入数据目录之外，避免快照把旧快照再次打包导致体积递归膨胀。
   */
  async dump(): Promise<Uint8Array> {
    const file = await this.db.dumpDataDir('gzip')
    const buffer = await file.arrayBuffer()
    return new Uint8Array(buffer)
  }

  /** 供内部客户端调用，执行已获得闸门许可的查询。 */
  async execUnlocked<T>(
    text: string,
    params?: readonly unknown[],
  ): Promise<LocalQueryResult<T>> {
    return this.exec<T>(text, params)
  }
}

export class LocalClient {
  private readonly database: LocalDatabase
  private readonly gate: TransactionGate
  private readonly ownerId: string
  private readonly clientId: number
  private inTransaction = false
  private released = false

  constructor(
    database: LocalDatabase,
    gate: TransactionGate,
    ownerId: string,
    clientId: number,
  ) {
    this.database = database
    this.gate = gate
    this.ownerId = ownerId
    this.clientId = clientId
  }

  async query<T = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<LocalQueryResult<T>> {
    if (this.released) throw new Error('本地数据库客户端已释放')
    if (isBegin(text) && !this.inTransaction) {
      await this.gate.acquire(this.ownerId)
      this.inTransaction = true
    }
    if (!this.inTransaction) return this.database.query<T>(text, params)

    const result = await this.database.execUnlocked<T>(text, params)

    if (isEndOfTransaction(text) && this.inTransaction) {
      this.inTransaction = false
      this.gate.release()
    }
    return result
  }

  /** 与 pg 的 client.release 对齐；若事务未结束，先回滚再释放闸门。 */
  release(): void {
    if (this.released) return
    this.released = true
    if (this.inTransaction) {
      this.inTransaction = false
      // 回滚失败也要释放闸门，避免后续请求永久等待。
      void this.database
        .execUnlocked('ROLLBACK')
        .catch(() => undefined)
        .finally(() => this.gate.release())
    }
  }

  /** 便于日志排查；不包含任何业务数据。 */
  get id(): number {
    return this.clientId
  }
}
