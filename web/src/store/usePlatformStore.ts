import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type Platform = 'wechat' | 'qq'

interface PlatformState {
  platform: Platform
  setPlatform: (platform: Platform) => void
}

/**
 * 全局平台入口：微信与 QQ 是两套独立的产品视图。
 * 所有联系人、报告、待办和统计查询都以这里为准，默认进入微信。
 */
export const usePlatformStore = create<PlatformState>()(
  persist(
    (set) => ({
      platform: 'wechat',
      setPlatform: (platform) => set({ platform }),
    }),
    { name: 'relation.platform' },
  ),
)

export const platformLabels: Record<Platform, string> = {
  wechat: '微信',
  qq: 'QQ',
}
