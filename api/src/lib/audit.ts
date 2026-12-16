import { pool } from '../db/pool.js'
import { logger, redact } from './logger.js'

/**
 * 审计记录：只记录操作类型、对象 ID 与必要上下文。
 * 禁止写入聊天正文、验证码、密码、API Key、访问令牌。
 */
export interface AuditEvent {
  userId: string | null
  action: string
  entity?: string | null
  entityId?: string | null
  metadata?: Record<string, unknown>
  ip?: string | null
}

export async function recordAudit(event: AuditEvent): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_events (user_id, action, entity, entity_id, metadata, ip)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        event.userId,
        event.action,
        event.entity ?? null,
        event.entityId ?? null,
        JSON.stringify(redact(event.metadata ?? {})),
        event.ip ?? null,
      ],
    )
  } catch {
    // 审计失败不阻塞业务，但必须留下服务端警告（不含敏感内容）。
    logger.warn('audit_write_failed', { action: event.action })
  }
}

export function requestIp(c: {
  req: { header: (name: string) => string | undefined }
}): string | null {
  const forwarded = c.req.header('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0]?.trim() || null
  return c.req.header('x-real-ip')?.trim() || null
}
