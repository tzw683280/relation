import { setupServer } from 'msw/node'

/**
 * 默认不注册任何 handler：阶段 1 的应用不应发出任何外部请求。
 * 后续阶段需要模拟供应商接口时，在此注册 handler。
 */
export const server = setupServer()
