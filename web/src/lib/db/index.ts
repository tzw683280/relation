import { AppError, errorCodes } from '@/lib/errors'
import { RELATION_DB_NAME, RelationDatabase } from '@/lib/db/schema'

export type DatabaseIssue = 'newer-version' | null

let instance = new RelationDatabase()
let issue: DatabaseIssue = null

export function relationDb(): RelationDatabase {
  return instance
}

export function getDatabaseIssue(): DatabaseIssue {
  return issue
}

export function isVersionError(error: unknown): boolean {
  return error instanceof Error && error.name === 'VersionError'
}

/** 把 Dexie 打开失败映射为可识别的错误；版本过新时同时标记全局状态。 */
export function mapDatabaseOpenError(error: unknown): AppError {
  if (isVersionError(error)) {
    issue = 'newer-version'
    return new AppError({
      code: errorCodes.databaseUnsupported,
      message: '本地数据库版本高于当前应用支持范围',
      cause: error,
    })
  }
  return new AppError({
    code: errorCodes.storageUnavailable,
    message: '无法打开本地数据库',
    cause: error,
  })
}

/**
 * 打开数据库。若已有数据库版本高于当前应用支持的版本，Dexie 会抛 VersionError，
 * 此时进入明确的「版本不支持」状态，而不是静默写坏数据。
 */
export async function openDatabase(): Promise<RelationDatabase> {
  if (instance.isOpen()) return instance
  try {
    await instance.open()
    issue = null
    return instance
  } catch (error) {
    throw mapDatabaseOpenError(error)
  }
}

export function closeDatabase(): void {
  instance.close()
}

/** 仅测试使用：关闭并删除当前库，然后重建实例，保证用例之间完全隔离。 */
export async function resetRelationDatabaseForTests(): Promise<void> {
  instance.close()
  await instance.delete()
  instance = new RelationDatabase()
  issue = null
}

/** 删除整个数据库（清空全部数据时使用）。 */
export async function deleteRelationDatabase(): Promise<void> {
  instance.close()
  await instance.delete()
  instance = new RelationDatabase()
  issue = null
}

export { RELATION_DB_NAME }
