import { pool } from '../db/pool.js'

/**
 * 本机固定用户。
 *
 * 本地优先模式不需要注册和登录；所有业务数据归属这个固定 UUID，
 * 数据库文件本身位于当前 Windows 用户的数据目录，不同 Windows 用户之间天然隔离。
 * 同一个 UUID 也让加密备份可以跨设备恢复到另一台电脑（账号 ID 一致）。
 */
export const LOCAL_USER_ID = '00000000-0000-4000-8000-000000000001'

/** 本机会话 ID：只用于满足现有业务接口的 sessionId 变量，不写入 sessions 表。 */
export const LOCAL_SESSION_ID = '00000000-0000-4000-8000-000000000002'

const LOCAL_EMAIL = 'local@relation.local'

export async function ensureLocalUser(): Promise<void> {
  await pool.query(
    `INSERT INTO users (id, email, username, password_hash, email_verified_at)
     VALUES ($1, $2, '本机用户', '', now())
     ON CONFLICT (id) DO NOTHING`,
    [LOCAL_USER_ID, LOCAL_EMAIL],
  )
}
