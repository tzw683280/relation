import { logger } from './logger.js'

/**
 * 启动期「可继续运行但需要让用户知道」的问题。
 *
 * 只保存在内存里，通过 /health 上报给本机 Launcher 显示在状态栏；
 * 不写入数据库、不包含路径或账号信息。
 */
const warnings: string[] = []
const MAX_WARNINGS = 5

export function addStartupWarning(message: string): void {
  const text = message.trim()
  if (!text || warnings.includes(text)) return
  warnings.push(text)
  if (warnings.length > MAX_WARNINGS) warnings.shift()
  logger.warn('startup_warning', { message: text })
}

export function getStartupWarnings(): string[] {
  return [...warnings]
}
