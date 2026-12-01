import { z } from 'zod'

/**
 * 生产构建默认同源：公网页面请求自己的 /api/，不会把 localhost 带到用户浏览器。
 * 本地开发仍默认连接 http://localhost:3000。
 */
const DEFAULT_API_BASE_URL = import.meta.env.PROD ? '' : 'http://localhost:3000'

/**
 * 环境变量是外部输入，必须经运行时校验后再进入业务。
 * 校验失败会抛出错误并阻止应用启动，避免带着错误配置运行。
 */
const envSchema = z.object({
  VITE_DEMO_MODE: z.enum(['true', 'false']).default('false'),
  VITE_APP_NAME: z.string().trim().min(1).max(40).default('RELATION'),
  /** Relation 后端地址；留空时使用同源。 */
  VITE_API_BASE_URL: z.string().trim().default(DEFAULT_API_BASE_URL),
})

export interface AppEnv {
  /** true 时展示本地演示数据入口；默认关闭，产品页面只读取真实导入数据。 */
  readonly demoMode: boolean
  readonly appName: string
  readonly apiBaseUrl: string
}

/** 部署后可直接修改 dist/runtime-config.js，不必重新构建前端。 */
function runtimeApiBaseUrl(): string | null {
  if (typeof window === 'undefined') return null
  const value = window.__RELATION_CONFIG__?.apiBaseUrl
  return typeof value === 'string' ? value.trim() : null
}

/** 纯函数形态便于单测；应用启动时用 `import.meta.env` 调用。 */
export function parseEnv(raw: Record<string, unknown>): AppEnv {
  const result = envSchema.safeParse(raw)
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new Error(`环境变量校验失败：${detail}`)
  }
  return {
    demoMode: result.data.VITE_DEMO_MODE === 'true',
    appName: result.data.VITE_APP_NAME,
    apiBaseUrl: result.data.VITE_API_BASE_URL.replace(/\/$/, ''),
  }
}

const parsed = parseEnv(import.meta.env)
// 本地开发忽略 runtime-config.js，继续默认连接 localhost:3000；
// 生产构建才允许部署后改写 API 地址。
const runtimeBaseUrl = import.meta.env.DEV ? null : runtimeApiBaseUrl()

export const env: AppEnv = {
  ...parsed,
  // 运行时配置优先；空字符串表示同源。
  apiBaseUrl: (runtimeBaseUrl ?? parsed.apiBaseUrl).replace(/\/$/, ''),
}
