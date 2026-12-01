import 'fake-indexeddb/auto'
import '@testing-library/jest-dom/vitest'

import { cleanup } from '@testing-library/react'
import { afterAll, afterEach, beforeAll } from 'vitest'

import { server } from '@/test/msw'

// jsdom 未实现 matchMedia；主题系统需要读取系统配色偏好，这里提供最小实现。
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

/**
 * 测试基线：
 * - fake-indexeddb：为阶段 2 起的数据库测试提供内存实现；
 * - MSW：任何未声明的网络请求都会直接失败，保证「演示模式零请求」可被自动验证。
 */
beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  cleanup()
  server.resetHandlers()
})

afterAll(() => {
  server.close()
})
