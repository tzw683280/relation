import { afterEach, describe, expect, it } from 'vitest'

import { useUiStore } from '@/store/useUiStore'

describe('UI 状态', () => {
  afterEach(() => {
    useUiStore.setState({ mobileNavOpen: false })
  })

  it('可设置并切换移动端导航', () => {
    useUiStore.getState().setMobileNavOpen(true)
    expect(useUiStore.getState().mobileNavOpen).toBe(true)
    useUiStore.getState().toggleMobileNav()
    expect(useUiStore.getState().mobileNavOpen).toBe(false)
    useUiStore.getState().toggleMobileNav()
    expect(useUiStore.getState().mobileNavOpen).toBe(true)
  })
})
