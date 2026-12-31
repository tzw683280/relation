import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearWechatCacheForTests, useWechatStore } from '@/features/import/wechat-store'

import { connectWechat, getWechatStatus, listWechatSessions, type WechatStatus } from './wechat'
import { markSourcePresence } from '@/features/contacts/source-presence'

vi.mock(import('./wechat'), async (importOriginal) => ({
  ...(await importOriginal()),
  getWechatStatus: vi.fn(),
  connectWechat: vi.fn(),
  listWechatSessions: vi.fn(),
}))
vi.mock('@/features/contacts/source-presence', () => ({
  markSourcePresence: vi.fn(),
  wechatPresentKeys: () => [],
}))
function status(wxid: string): WechatStatus {
  return {
    installPath: 'app',
    xwechatRoot: 'root',
    loggedInWxids: ['wxid_a', 'wxid_b'],
    activeWxids: [wxid],
    currentWxid: wxid,
    runningProcesses: [{ pid: 1, memMb: 1 }],
    accounts: ['wxid_a', 'wxid_b'].map((id) => ({ wxid: id, dirName: id, dbStorage: id })),
  }
}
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

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(getWechatStatus).mockResolvedValue(status('wxid_a'))
  vi.mocked(connectWechat).mockImplementation((_, opts) =>
    Promise.resolve({
      wxid: opts!.wxid!,
      cacheDir: 'test',
      cached: true,
      messageDbs: 1,
    }),
  )
  vi.mocked(listWechatSessions).mockResolvedValue(sessions)
})
afterEach(() => {
  clearWechatCacheForTests()
  useWechatStore.setState({
    status: 'idle',
    installed: null,
    running: null,
    account: null,
    selectedAccount: null,
    liveAccount: null,
    accounts: [],
    sessions: [],
    syncedAt: null,
    errorMessage: null,
  })
})

describe('微信读取结果跨页面保留', () => {
  it('按账号写入本机缓存，核实活动账号后才恢复且不重复读取', async () => {
    localStorage.setItem(
      'relation.wechat.cache.v2',
      JSON.stringify({
        current: 'wxid_a',
        accounts: { wxid_a: { account: 'wxid_a', sessions, syncedAt: 123 } },
      }),
    )
    await useWechatStore.getState().check('token')
    const state = useWechatStore.getState()
    expect(state.status).toBe('connected')
    expect(state.account).toBe('wxid_a')
    expect(state.sessions).toHaveLength(2)
    expect(state.syncedAt).toBe(123)
    expect(listWechatSessions).not.toHaveBeenCalled()
  })

  it('断开连接清理内存与会话缓存指针，但保留历史账号缓存', async () => {
    localStorage.setItem(
      'relation.wechat.cache.v2',
      JSON.stringify({
        current: 'wxid_a',
        accounts: { wxid_a: { account: 'wxid_a', sessions, syncedAt: 123 } },
      }),
    )
    await useWechatStore.getState().check('token')
    useWechatStore.getState().disconnect()
    const state = useWechatStore.getState()
    expect(state.sessions).toEqual([])
    expect(state.account).toBeNull()
    const file = JSON.parse(localStorage.getItem('relation.wechat.cache.v2') ?? '{}')
    expect(file.current).toBeNull()
    expect(file.accounts.wxid_a.sessions).toHaveLength(2)
    await state.check('token')
    expect(useWechatStore.getState().account).toBeNull()
  })
  it('刷新从 A 切换到 B，不沿用相同会话 ID 的旧资料', async () => {
    const store = useWechatStore.getState()
    await store.connect('token')
    vi.mocked(getWechatStatus).mockResolvedValue(status('wxid_b'))
    vi.mocked(listWechatSessions).mockResolvedValue([
      { ...sessions[0]!, displayName: '新账号会话' },
    ])
    await store.refreshSessions('token')
    expect(useWechatStore.getState()).toMatchObject({
      account: 'wxid_b',
      status: 'connected',
      sessions: [{ displayName: '新账号会话' }],
    })
    expect(vi.mocked(connectWechat).mock.calls.at(-1)?.[1]?.wxid).toBe('wxid_b')
  })
  it('从唯一账号变为两个活动账号时要求显式选择，断开后不沿用选择', async () => {
    const store = useWechatStore.getState()
    await store.connect('token')
    vi.mocked(getWechatStatus).mockResolvedValue({
      ...status('wxid_a'),
      currentWxid: null,
      activeWxids: ['wxid_a', 'wxid_b'],
    })
    await expect(store.refreshSessions('token')).rejects.toThrow(/多个活动账号/)
    expect(connectWechat).toHaveBeenCalledTimes(1)
    expect(useWechatStore.getState().account).toBeNull()
    await store.connect('token', { wxid: 'wxid_b' })
    await store.refreshSessions('token')
    expect(useWechatStore.getState().account).toBe('wxid_b')
    store.disconnect()
    await expect(store.refreshSessions('token')).rejects.toThrow(/多个活动账号/)
  })
  it('会话读取中切换账号则不发布、不标记来源', async () => {
    vi.mocked(getWechatStatus)
      .mockResolvedValueOnce(status('wxid_a'))
      .mockResolvedValue(status('wxid_b'))
    await expect(useWechatStore.getState().connect('token')).rejects.toThrow(/账号发生变化/)
    expect(markSourcePresence).not.toHaveBeenCalled()
    expect(useWechatStore.getState().sessions).toEqual([])
  })
  it('断开后的迟到响应不恢复旧会话指针', async () => {
    vi.mocked(markSourcePresence).mockImplementationOnce(() => {
      useWechatStore.getState().disconnect()
      return Promise.resolve({ marked: 0, restored: 0 })
    })
    await useWechatStore.getState().connect('token')
    expect(useWechatStore.getState().account).toBeNull()
    expect(JSON.parse(localStorage.getItem('relation.wechat.cache.v2')!).current).toBeNull()
  })
})
