import { describe, expect, it } from 'vitest'

import { resolveCurrentWechatAccount, type WechatStatus } from './wechat'

const base: WechatStatus = {
  installPath: 'C:\\Weixin',
  xwechatRoot: 'D:\\xwechat_files',
  loggedInWxids: ['wxid_old', 'wxid_live'],
  currentWxid: 'wxid_live',
  runningProcesses: [{ pid: 1, memMb: 100 }],
  accounts: [
    { wxid: 'wxid_old', dirName: 'wxid_old_aaaa', dbStorage: 'old', updatedAt: 10 },
    { wxid: 'wxid_live', dirName: 'wxid_live_bbbb', dbStorage: 'live', updatedAt: 20 },
  ],
}

describe('当前微信账号判定', () => {
  it('优先使用引擎给出的当前登录账号', () => {
    expect(resolveCurrentWechatAccount(base)).toBe('wxid_live')
  })

  it('微信未运行时不猜测账号', () => {
    expect(resolveCurrentWechatAccount({ ...base, runningProcesses: [] })).toBeNull()
  })

  it('没有 currentWxid 时，在已登录账号中取最近写入的目录', () => {
    expect(
      resolveCurrentWechatAccount({
        ...base,
        currentWxid: null,
        accounts: [
          { wxid: 'wxid_live', dirName: 'a', dbStorage: 'a', updatedAt: 5 },
          { wxid: 'wxid_old', dirName: 'b', dbStorage: 'b', updatedAt: 50 },
        ],
      }),
    ).toBe('wxid_old')
  })
})
