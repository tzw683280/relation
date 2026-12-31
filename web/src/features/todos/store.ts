import { create } from 'zustand'

import { currentToken } from '@/features/auth/store'
import { loadTodoCounts } from '@/features/todos/cloud'
import { logger } from '@/lib/logging/logger'
import { usePlatformStore } from '@/store/usePlatformStore'

/**
 * 导航红点状态：只由真实待办数据计算。
 * 存在未完成（待处理 + 已搁置）待办时 uncompleted > 0，查看页面不会清零。
 */
interface TodoBadgeState {
  view: string
  uncompleted: number
  loaded: boolean
  refresh: () => Promise<void>
  reset: () => void
}

let generation = 0
export const useTodoBadgeStore = create<TodoBadgeState>((set, get) => ({
  view: '',
  uncompleted: 0,
  loaded: false,

  refresh: async () => {
    const request = ++generation
    const view = get().view
    const token = currentToken()
    if (!token || !view) {
      set({ uncompleted: 0, loaded: true })
      return
    }
    try {
      const platform = usePlatformStore.getState().platform
      const counts = await loadTodoCounts(token, platform, undefined, view)
      if (
        request !== generation ||
        platform !== usePlatformStore.getState().platform ||
        token !== currentToken()
      )
        return
      set({ uncompleted: counts.uncompleted, loaded: true })
    } catch {
      // 计数失败不清空已有红点，也不影响待办页面本身。
      logger.warn('todo_badge_load_failed')
    }
  },

  reset: () => {
    generation++
    set({ view: '', uncompleted: 0, loaded: false })
  },
}))
