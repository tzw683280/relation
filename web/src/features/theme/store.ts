import { create } from 'zustand'

import { saveCloudSettings } from '@/features/settings/cloud'

/**
 * 外观主题偏好：新用户默认浅色；老用户没有记录时同样落到浅色，不会被强制改变。
 * 只保存主题偏好本身，不包含任何业务数据、登录状态或模型配置。
 */

export type ThemePreference = 'light' | 'dark' | 'system'
export type ResolvedTheme = 'light' | 'dark'

export const THEME_STORAGE_KEY = 'relation.theme.v1'

const DARK_QUERY = '(prefers-color-scheme: dark)'

const themeColors: Record<ResolvedTheme, string> = {
  light: '#f6f4ef',
  dark: '#181613',
}

function isPreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return isPreference(value)
}

function mediaQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
  try {
    return window.matchMedia(DARK_QUERY)
  } catch {
    return null
  }
}

export function readThemePreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    return isPreference(raw) ? raw : 'light'
  } catch {
    return 'light'
  }
}

export function saveThemePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference)
  } catch {
    // 隐私模式下无法持久化：本次页面仍可切换，刷新后回到浅色。
  }
}

export function systemPrefersDark(): boolean {
  return mediaQuery()?.matches ?? false
}

export function resolveTheme(
  preference: ThemePreference,
  prefersDark: boolean = systemPrefersDark(),
): ResolvedTheme {
  if (preference === 'system') return prefersDark ? 'dark' : 'light'
  return preference
}

/** 把主题落到 <html>：类名、原生控件配色与浏览器主题色保持一致。 */
export function applyTheme(resolved: ResolvedTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.toggle('dark', resolved === 'dark')
  root.style.colorScheme = resolved
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', themeColors[resolved])
}

function watchSystemPreference(onChange: (prefersDark: boolean) => void): () => void {
  const query = mediaQuery()
  if (!query) return () => {}
  const handler = (event: MediaQueryListEvent) => onChange(event.matches)
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', handler)
    return () => query.removeEventListener('change', handler)
  }
  // 旧版 Safari 只有 addListener。
  query.addListener(handler)
  return () => query.removeListener(handler)
}

let unwatchSystem: (() => void) | null = null

interface ThemeState {
  preference: ThemePreference
  resolved: ResolvedTheme
  setPreference: (preference: ThemePreference) => void
  /** 应用云端设置，不反向写回云端，避免登录时产生回写循环。 */
  applyRemote: (preference: ThemePreference) => void
  initialize: () => void
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  preference: readThemePreference(),
  resolved: resolveTheme(readThemePreference()),
  setPreference: (preference) => {
    saveThemePreference(preference)
    const resolved = resolveTheme(preference)
    applyTheme(resolved)
    set({ preference, resolved })
    // 主题属于非敏感用户设置，登录后自动同步云端；失败只影响跨设备恢复。
    void saveCloudSettings({ theme: preference })
  },
  applyRemote: (preference) => {
    if (!isPreference(preference)) return
    saveThemePreference(preference)
    const resolved = resolveTheme(preference)
    applyTheme(resolved)
    set({ preference, resolved })
  },
  initialize: () => {
    const preference = readThemePreference()
    const resolved = resolveTheme(preference)
    applyTheme(resolved)
    set({ preference, resolved })
    if (!unwatchSystem) {
      unwatchSystem = watchSystemPreference((prefersDark) => {
        if (get().preference !== 'system') return
        const next: ResolvedTheme = prefersDark ? 'dark' : 'light'
        applyTheme(next)
        set({ resolved: next })
      })
    }
  },
}))

/** 测试辅助：重置主题状态与系统监听。 */
export function resetThemeForTests(): void {
  unwatchSystem?.()
  unwatchSystem = null
  useThemeStore.setState({ preference: 'light', resolved: 'light' })
}
