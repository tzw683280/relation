import { z } from 'zod'

import { AppError, errorCodes } from './errors.js'

export const platformSchema = z.enum(['wechat', 'qq'])
export type Platform = z.infer<typeof platformSchema>

/**
 * 平台对应的联系人 source。
 * 历史文件导入的联系人继续归入微信视图，避免旧数据在平台切换后消失。
 */
export function platformSources(platform: Platform): string[] {
  return platform === 'qq' ? ['qq'] : ['wechat', 'file']
}

export function platformOfQuery(value: string | undefined): Platform | null {
  if (!value) return null
  const parsed = platformSchema.safeParse(value)
  if (!parsed.success) throw new AppError(errorCodes.validation, '平台参数不正确')
  return parsed.data
}
