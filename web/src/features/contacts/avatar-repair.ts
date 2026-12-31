import { requireToken } from '@/features/auth/store'
import { repairContactAvatars } from '@/features/import/cloud'
import { listWechatSessions } from '@/features/import/wechat'
import { useWechatStore } from '@/features/import/wechat-store'
import type { Platform } from '@/store/usePlatformStore'

/** 同一平台的每个账号只自动补全一次。 */
const attempted = new Set<string>()

async function wechatAvatarHints(
  view: string,
): Promise<Array<{ source: string; externalId: string; avatarUrl: string }>> {
  try {
    // 复用微信引擎已有的会话头像映射；助手未配对或微信未连接时静默跳过。
    const account = useWechatStore.getState().account
    if (!account || 'account:' + account !== view) return []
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
export async function maybeRepairContactAvatars(platform: Platform, view: string): Promise<number> {
  const key = platform + ':' + view
  if (attempted.has(key)) return 0
  attempted.add(key)
  try {
    const hints = platform === 'wechat' ? await wechatAvatarHints(view) : undefined
    const result = await repairContactAvatars(requireToken(), platform, hints, view)
    return result.repaired.total
  } catch {
    return 0
  }
}
