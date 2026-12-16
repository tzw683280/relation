import path from 'node:path'
import process from 'node:process'

import { z } from 'zod'

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://relation:relation@localhost:5432/relation'),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(604800),
  CORS_ORIGIN: z.string().default('http://localhost:5173,http://127.0.0.1:5173'),
  /** 本地微信读取引擎桥地址（只允许本机回环地址）。 */
  WECHAT_ENGINE_URL: z.string().default('http://127.0.0.1:47653'),
  /** 引擎桥令牌文件路径；相对路径按 api/ 工作目录解析。 */
  WECHAT_ENGINE_TOKEN_FILE: z.string().default('../local-engine/.bridge-token'),
  /** SMTP 邮件服务（用于邮箱验证码）。未配置时注册/重置会明确返回未配置，而不是伪造发送成功。 */
  SMTP_HOST: z.string().trim().max(200).optional(),
  SMTP_PORT: z.coerce.number().int().positive().max(65535).default(587),
  SMTP_SECURE: z.enum(['true', 'false']).default('false'),
  SMTP_USER: z.string().trim().max(320).optional(),
  SMTP_PASS: z.string().max(500).optional(),
  MAIL_FROM: z.string().trim().max(320).optional(),
  MAIL_FROM_NAME: z.string().trim().max(80).default('Relation'),
  MAIL_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(15_000),
  /** 本地优先模式：使用嵌入式 PGlite、本机固定用户、本机访问令牌，不依赖云端。 */
  RELATION_LOCAL_MODE: z.enum(['true', 'false']).default('false'),
  /** 本地用户数据目录（数据库、日志、备份）。默认 %LOCALAPPDATA%\Relation。 */
  RELATION_DATA_DIR: z.string().optional(),
  /** 生产前端静态文件目录（web/dist）。本地模式由 API 直接提供。 */
  RELATION_WEB_ROOT: z.string().optional(),
  /** Launcher 启动时注入的本机 API 访问令牌；仅保存在进程环境变量中。 */
  RELATION_LOCAL_API_TOKEN: z.string().min(1).optional(),
  /** 数据库迁移目录覆盖；默认按工作目录或 dist 相对位置解析。 */
  RELATION_MIGRATIONS_DIR: z.string().optional(),
  /** QQ 头像缓存目录覆盖；默认 %LOCALAPPDATA%\Relation\qq-avatars。 */
  RELATION_QQ_AVATAR_DIR: z.string().optional(),
  /** 聊天媒体目录覆盖；默认 %LOCALAPPDATA%\Relation\media。 */
  RELATION_MEDIA_DIR: z.string().optional(),
})

const parsed = envSchema.safeParse(process.env)
if (!parsed.success) {
  // 启动期环境错误，直接抛出；此时尚未挂载日志中间件。
  throw new Error(`环境变量校验失败：${parsed.error.message}`)
}

const data = parsed.data
const localMode = data.RELATION_LOCAL_MODE === 'true'

// 生产环境禁止默认数据库凭据与 localhost 跨域来源，避免把开发配置直接带上公网。
// 本地优先模式不连接云端数据库，只监听回环地址，因此跳过这些云端约束。
if (data.NODE_ENV === 'production' && !localMode) {
  if (/\/\/relation:relation@/.test(data.DATABASE_URL)) {
    throw new Error('生产环境禁止使用默认数据库凭据 relation:relation，请通过环境变量注入强密码')
  }
  const origins = data.CORS_ORIGIN.split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (
    origins.length === 0 ||
    origins.some((origin) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin))
  ) {
    throw new Error('生产环境必须显式配置 CORS_ORIGIN 为实际 HTTPS 站点域名')
  }
}

function defaultDataDir(): string {
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    // 正式版由 Launcher 显式注入 RELATION_DATA_DIR（...\Relation\data）；
    // 开发/测试默认使用独立的 dev-data，避免安装、卸载或临时测试污染开发数据。
    return data.NODE_ENV === 'production'
      ? path.join(localAppData, 'Relation')
      : path.join(localAppData, 'Relation', 'dev-data')
  }
  return path.resolve(
    process.cwd(),
    data.NODE_ENV === 'production' ? '.relation-data' : '.relation-dev-data',
  )
}

/** 默认缓存根：正式版在 ...\Relation，开发版隔离到 ...\Relation\dev-data。 */
function defaultCacheRoot(): string {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return path.resolve(process.cwd(), '.relation-data')
  const home = path.join(localAppData, 'Relation')
  return data.NODE_ENV === 'production' ? home : path.join(home, 'dev-data')
}

// 本地模式默认只信任同源（API 自己提供前端）。
const corsOrigins = localMode && !process.env.CORS_ORIGIN
  ? [`http://127.0.0.1:${data.PORT}`, `http://localhost:${data.PORT}`]
  : data.CORS_ORIGIN.split(',')
      .map((s) => s.trim())
      .filter(Boolean)

export const config = {
  nodeEnv: data.NODE_ENV,
  port: data.PORT,
  logLevel: data.LOG_LEVEL,
  databaseUrl: data.DATABASE_URL,
  sessionTtlSeconds: data.SESSION_TTL_SECONDS,
  corsOrigin: corsOrigins,
  isProduction: data.NODE_ENV === 'production',
  wechatEngineUrl: data.WECHAT_ENGINE_URL,
  wechatEngineTokenFile: data.WECHAT_ENGINE_TOKEN_FILE,
  localMode,
  dataDir: data.RELATION_DATA_DIR
    ? path.resolve(data.RELATION_DATA_DIR)
    : defaultDataDir(),
  webRoot: data.RELATION_WEB_ROOT ? path.resolve(data.RELATION_WEB_ROOT) : null,
  localApiToken: data.RELATION_LOCAL_API_TOKEN ?? null,
  migrationsDir: data.RELATION_MIGRATIONS_DIR
    ? path.resolve(data.RELATION_MIGRATIONS_DIR)
    : null,
  qqAvatarDir: data.RELATION_QQ_AVATAR_DIR
    ? path.resolve(data.RELATION_QQ_AVATAR_DIR)
    : path.join(defaultCacheRoot(), 'qq-avatars'),
  /** 媒体文件目录：与本地读取引擎写入路径一致（内容寻址，天然去重）。 */
  mediaDir: data.RELATION_MEDIA_DIR
    ? path.resolve(data.RELATION_MEDIA_DIR)
    : path.join(defaultCacheRoot(), 'media'),
  mail: {
    host: data.SMTP_HOST ?? null,
    port: data.SMTP_PORT,
    secure: data.SMTP_SECURE === 'true',
    user: data.SMTP_USER ?? null,
    pass: data.SMTP_PASS ?? null,
    from: data.MAIL_FROM ?? null,
    fromName: data.MAIL_FROM_NAME,
    timeoutMs: data.MAIL_TIMEOUT_MS,
  },
} as const
