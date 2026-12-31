import { describe, expect, it } from 'vitest'

import { resolveCurrentWechatAccount, type WechatStatus } from './wechat'

const base: WechatStatus = {
  installPath: 'C:\\Weixin',
  xwechatRoot: 'D:\\xwechat_files',
  loggedInWxids: ['wxid_old', 'wxid_live'],
  activeWxids: ['wxid_live'],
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

  it('没有当前账号时，不能根据最近写入目录猜测', () => {
    expect(
      resolveCurrentWechatAccount({
        ...base,
        currentWxid: null,
        accounts: [
          { wxid: 'wxid_live', dirName: 'a', dbStorage: 'a', updatedAt: 5 },
          { wxid: 'wxid_old', dirName: 'b', dbStorage: 'b', updatedAt: 50 },
        ],
      }),
    ).toBeNull()
  })
  it('历史登录、多个活动账号和重复目录均不自动选择', () => {
    expect(resolveCurrentWechatAccount({ ...base, activeWxids: undefined })).toBeNull()
    expect(
      resolveCurrentWechatAccount({ ...base, activeWxids: ['wxid_old', 'wxid_live'] }),
    ).toBeNull()
    expect(
      resolveCurrentWechatAccount({ ...base, accounts: [...base.accounts, base.accounts[1]!] }),
    ).toBeNull()
  })
})
