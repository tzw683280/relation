import { describe, expect, it } from 'vitest'

import { app } from './app.js'

async function request(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

describe('健康检查', () => {
  it('返回统一成功格式与数据库状态', async () => {
    const { status, json } = await request('GET', '/health')
    expect(status).toBe(200)
    expect(json.ok).toBe(true)
    const data = json.data as Record<string, unknown>
    expect(data.status).toBe('ok')
    expect(['up', 'down']).toContain(data.db)
  })
})

describe('统一错误响应', () => {
  it('未匹配路由返回 404 与错误码', async () => {
    const { status, json } = await request('GET', '/api/v1/not-exist')
    expect(status).toBe(404)
    expect(json.ok).toBe(false)
    const err = json.error as Record<string, unknown>
    expect(err.code).toBe('NOT_FOUND')
  })

  it('参数校验失败返回 400 与 VALIDATION_ERROR', async () => {
    const { status, json } = await request('POST', '/api/v1/auth/register', {
      email: 'not-an-email',
      username: '',
      password: 'short',
    })
    expect(status).toBe(400)
    expect(json.ok).toBe(false)
    expect((json.error as Record<string, unknown>).code).toBe('VALIDATION_ERROR')
  })

  it('非法 JSON 返回 400 与 VALIDATION_ERROR', async () => {
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad json',
    })
    const json = (await res.json()) as Record<string, unknown>
    expect(res.status).toBe(400)
    expect((json.error as Record<string, unknown>).code).toBe('VALIDATION_ERROR')
  })
})

describe('微信代理路由已注册', () => {
  it('未登录访问 status 返回 401 而不是 404', async () => {
    const { status, json } = await request('GET', '/api/v1/wechat/status')
    expect(status).toBe(401)
    expect((json.error as Record<string, unknown>).code).toBe('UNAUTHORIZED')
  })

  it('未登录访问 connect 返回 401 而不是 404', async () => {
    const { status, json } = await request('POST', '/api/v1/wechat/connect', {})
    expect(status).toBe(401)
    expect((json.error as Record<string, unknown>).code).toBe('UNAUTHORIZED')
  })

  it('不存在的 API 路径仍然返回 404', async () => {
    const { status } = await request('GET', '/api/v1/not-a-real-endpoint')
    expect(status).toBe(404)
  })
})

describe('QQ 路由已注册', () => {
  it('未登录导入返回 401 而不是 404', async () => {
    const { status, json } = await request('POST', '/api/v1/qq/import', {})
    expect(status).toBe(401)
    expect((json.error as Record<string, unknown>).code).toBe('UNAUTHORIZED')
  })

  it('旧头像地址不再直接返回文件内容', async () => {
    const res = await app.request(
      '/api/v1/qq-assets/123456/00000000000000000000000000000000-0000000000000000.jpg',
    )
    // 本地模式跳转到不透明令牌地址；非本地模式保持 404。
    expect([302, 404]).toContain(res.status)
    if (res.status === 302) {
      expect(res.headers.get('location')).toMatch(/^\/api\/v1\/qq-avatars\/[A-Za-z0-9_-]+$/)
    }
  })

  it('无效头像令牌返回 404', async () => {
    const res = await app.request('/api/v1/qq-avatars/not-a-valid-token')
    expect(res.status).toBe(404)
  })
})

describe('P1 关系成长路由已注册', () => {  it.each([
    ['GET', '/api/v1/styles?contactId=00000000-0000-4000-8000-000000000000'],
    ['PUT', '/api/v1/styles/00000000-0000-4000-8000-000000000000'],
    ['GET', '/api/v1/advisor'],
    ['PUT', '/api/v1/advisor/00000000-0000-4000-8000-000000000000'],
    ['GET', '/api/v1/feedback?contactId=00000000-0000-4000-8000-000000000000'],
    ['POST', '/api/v1/feedback'],
    ['POST', '/api/v1/archives/00000000-0000-4000-8000-000000000000/stages/prepare'],
  ])('%s %s 未登录返回 401', async (method, path) => {
    const { status, json } = await request(method, path, method === 'GET' ? undefined : {})
    expect(status).toBe(401)
    expect((json.error as Record<string, unknown>).code).toBe('UNAUTHORIZED')
  })

  it('按消息 ID 回查证据要求登录，不会返回 404', async () => {
    const { status } = await request(
      'GET',
      '/api/v1/messages?ids=00000000-0000-4000-8000-000000000000',
    )
    expect(status).toBe(401)
  })
})

describe('安全响应头与 CORS', () => {
  it('携带基础安全响应头', async () => {
    const res = await app.request('/health')
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(res.headers.get('X-Frame-Options')).toBe('DENY')
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer')
  })

  it('允许白名单来源跨域', async () => {
    const res = await app.request('/health', {
      headers: { origin: 'http://localhost:5173' },
    })
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
  })
})
