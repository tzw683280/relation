import { requireToken } from '@/features/auth/store'
import { repairContactAvatars } from '@/features/import/cloud'
import { listWechatSessions } from '@/features/import/wechat'
import { useWechatStore } from '@/features/import/wechat-store'
import type { Platform } from '@/store/usePlatformStore'

/** 同一平台在每个页面会话中只自动补全一次，避免反复请求本机助手。 */
const attempted = new Set<Platform>()

async function wechatAvatarHints(): Promise<
  Array<{ source: string; externalId: string; avatarUrl: string }>
> {
  try {
    // 复用微信引擎已有的会话头像映射；助手未配对或微信未连接时静默跳过。
    const account = useWechatStore.getState().account
    if (!account) return []
    const sessions = await listWechatSessions(requireToken(), account)
    return sessions
      .filter((session) => Boolean(session.avatarUrl))
      .map((session) => ({
        source: 'wechat',
        externalId: `wx:${account}:${session.username}`,
        avatarUrl: session.avatarUrl as string,
      }))
  } catch {
    return []
  }
}

/** 页面发现缺失头像时静默补全，返回本次真正修复的联系人数量。 */
export async function maybeRepairContactAvatars(platform: Platform): Promise<number> {
  if (attempted.has(platform)) return 0
  attempted.add(platform)
  try {
    const hints = platform === 'wechat' ? await wechatAvatarHints() : undefined
    const result = await repairContactAvatars(requireToken(), platform, hints)
    return result.repaired.total
  } catch {
    return 0
  }
}
