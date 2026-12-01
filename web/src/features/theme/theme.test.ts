import { afterEach, describe, expect, it } from 'vitest'

import {
  applyTheme,
  readThemePreference,
  resetThemeForTests,
  resolveTheme,
  saveThemePreference,
  THEME_STORAGE_KEY,
  useThemeStore,
} from '@/features/theme/store'

afterEach(() => {
  localStorage.clear()
  document.documentElement.className = ''
  document.documentElement.style.colorScheme = ''
  resetThemeForTests()
})

describe('主题偏好', () => {
  it('没有记录时默认浅色，保证新用户与老用户都不被强制改主题', () => {
    expect(readThemePreference()).toBe('light')
    expect(resolveTheme('light')).toBe('light')
    expect(resolveTheme('dark')).toBe('dark')
  })

  it('写入后可读回，非法值回退浅色', () => {
    saveThemePreference('dark')
    expect(readThemePreference()).toBe('dark')

    localStorage.setItem(THEME_STORAGE_KEY, 'sepia')
    expect(readThemePreference()).toBe('light')
  })

  it('跟随系统时按系统偏好解析', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
  })

  it('applyTheme 同步 html 类名与原生配色方案', () => {
    applyTheme('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(document.documentElement.style.colorScheme).toBe('dark')

    applyTheme('light')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(document.documentElement.style.colorScheme).toBe('light')
  })

  it('切换偏好会持久化并立即生效', () => {
    useThemeStore.getState().setPreference('dark')
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
    expect(useThemeStore.getState().preference).toBe('dark')
    expect(useThemeStore.getState().resolved).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
  })

  it('system 模式响应系统偏好变化，手动模式不受影响', () => {
    const holder = {
      listener: null as ((event: MediaQueryListEvent) => void) | null,
      dark: false,
    }
    window.matchMedia = ((query: string) => ({
      get matches() {
        return holder.dark
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, callback: (event: MediaQueryListEvent) => void) => {
        holder.listener = callback
      },
      removeEventListener: () => {
        holder.listener = null
      },
      addListener: (callback: (event: MediaQueryListEvent) => void) => {
        holder.listener = callback
      },
      removeListener: () => {
        holder.listener = null
      },
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia

    localStorage.setItem(THEME_STORAGE_KEY, 'system')
    useThemeStore.getState().initialize()
    expect(useThemeStore.getState().resolved).toBe('light')

    holder.dark = true
    holder.listener?.({ matches: true } as MediaQueryListEvent)
    expect(useThemeStore.getState().resolved).toBe('dark')

    useThemeStore.getState().setPreference('light')
    holder.dark = true
    holder.listener?.({ matches: true } as MediaQueryListEvent)
    expect(useThemeStore.getState().resolved).toBe('light')
  })
})
