import { useCallback, useState } from 'react'

import {
  DEFAULT_THINKING_LEVEL,
  thinkingLevels,
  type ThinkingLevel,
} from '@/features/analysis/model-params'

/**
 * 思考档位的本机偏好：按用户隔离保存，默认中档。
 * 只保存档位，不保存聊天内容或 API Key；换设备后回到默认值。
 */

const STORAGE_KEY = 'relation.thinking-level.v1'

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && thinkingLevels.includes(value as ThinkingLevel)
}

function readStore(): Record<string, ThinkingLevel> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const store: Record<string, ThinkingLevel> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isThinkingLevel(value)) store[key] = value
    }
    return store
  } catch {
    return {}
  }
}

export function getThinkingLevel(userId: string | null | undefined): ThinkingLevel {
  if (!userId) return DEFAULT_THINKING_LEVEL
  return readStore()[userId] ?? DEFAULT_THINKING_LEVEL
}

export function saveThinkingLevel(
  userId: string | null | undefined,
  level: ThinkingLevel,
): void {
  if (!userId) return
  try {
    const store = readStore()
    store[userId] = level
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
  } catch {
    // 隐私模式下无法持久化：仍可在本次页面内使用，不影响请求。
  }
}

/** 测试辅助：清空所有用户的档位记忆。 */
export function clearThinkingLevelsForTests(): void {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 忽略无法访问本地存储的情况。
  }
}

/**
 * 读取并更新当前用户的思考档位。
 * 直接以组件状态触发重渲染，避免在 effect 中同步本地存储造成额外渲染。
 */
export function useThinkingLevel(userId: string | null | undefined) {
  const [, refresh] = useState(0)
  const level = getThinkingLevel(userId)
  const setLevel = useCallback(
    (next: ThinkingLevel) => {
      saveThinkingLevel(userId, next)
      refresh((value) => value + 1)
    },
    [userId],
  )
  return [level, setLevel] as const
}
