import { afterEach, describe, expect, it } from 'vitest'

import { clearWechatCacheForTests, useWechatStore } from '@/features/import/wechat-store'

const sessions = [
  {
    username: 'wxid_a',
    displayName: '张三',
    kind: 'friend' as const,
    isGroup: false,
    hasMessages: true,
    summary: '你好',
    lastTime: 1,
    avatarUrl: 'https://example.com/a.png',
  },
  {
    username: '123@chatroom',
    displayName: '测试群',
    kind: 'group' as const,
    isGroup: true,
    hasMessages: true,
    summary: '群消息',
    lastTime: 2,
  },
]

afterEach(() => {
  clearWechatCacheForTests()
  useWechatStore.setState({
    status: 'idle',
    installed: null,
    running: null,
    account: null,
    liveAccount: null,
    accounts: [],
    sessions: [],
    syncedAt: null,
    errorMessage: null,
  })
})

describe('微信读取结果跨页面保留', () => {
  it('按账号写入本机缓存，restore 后可恢复且不重复读取', () => {
    localStorage.setItem(
      'relation.wechat.cache.v2',
      JSON.stringify({
        current: 'wxid_a',
        accounts: { wxid_a: { account: 'wxid_a', sessions, syncedAt: 123 } },
      }),
    )
    useWechatStore.getState().restore()
    const state = useWechatStore.getState()
    expect(state.status).toBe('connected')
    expect(state.account).toBe('wxid_a')
    expect(state.sessions).toHaveLength(2)
    expect(state.syncedAt).toBe(123)
  })

  it('断开连接清理内存与会话缓存指针，但保留历史账号缓存', () => {
    localStorage.setItem(
      'relation.wechat.cache.v2',
      JSON.stringify({
        current: 'wxid_a',
        accounts: { wxid_a: { account: 'wxid_a', sessions, syncedAt: 123 } },
      }),
    )
    useWechatStore.getState().restore()
    useWechatStore.getState().disconnect()
    const state = useWechatStore.getState()
    expect(state.sessions).toEqual([])
    expect(state.account).toBeNull()
    const file = JSON.parse(localStorage.getItem('relation.wechat.cache.v2') ?? '{}')
    expect(file.current).toBeNull()
    expect(file.accounts.wxid_a.sessions).toHaveLength(2)
  })
})
