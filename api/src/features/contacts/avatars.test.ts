import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { verifyQqAvatar } from '../../lib/asset-token.js'
import { createAvatarResolver } from './avatars.js'

const UIN = '123456789'
const OTHER_UIN = '987654321'

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex')
}

function avatarName(key: string): string {
  return `${md5(key)}-0000000000000000.jpg`
}

describe('联系人头像解析', () => {
  let root: string
  let resolver: ReturnType<typeof createAvatarResolver>

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'relation-avatar-'))
    await mkdir(path.join(root, UIN), { recursive: true })
    await mkdir(path.join(root, OTHER_UIN), { recursive: true })
    await writeFile(path.join(root, UIN, avatarName('u_friend_uid')), Buffer.from([0xff, 0xd8, 0xff]))
    await writeFile(path.join(root, UIN, avatarName('name:群聊示例')), Buffer.from([0xff, 0xd8, 0xff]))
    await writeFile(
      path.join(root, OTHER_UIN, avatarName('u_friend_uid')),
      Buffer.from([0xff, 0xd8, 0xff]),
    )
    resolver = createAvatarResolver({ rootDir: root })
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('QQ 好友按账号 UIN + 内部 UID 命中本机缓存', async () => {
    const url = await createAvatarResolver({ rootDir: root }).resolve({
      source: 'qq',
      externalId: `qq:${UIN}:private:10001`,
      displayName: '好友昵称',
      metadata: { uid: 'u_friend_uid', accountUin: UIN },
      avatarUrl: null,
    })
    expect(url).toMatch(/^\/api\/v1\/qq-avatars\/[A-Za-z0-9_-]+$/)
    expect(verifyQqAvatar(url!.slice('/api/v1/qq-avatars/'.length))).toEqual({
      uin: UIN,
      file: avatarName('u_friend_uid'),
    })
  })

  it('QQ 群聊按唯一会话名命中群头像', async () => {
    const url = await createAvatarResolver({ rootDir: root }).resolve({
      source: 'qq',
      externalId: `qq:${UIN}:group:20002`,
      displayName: '群聊示例',
      metadata: { groupId: '20002', accountUin: UIN },
      avatarUrl: null,
    })
    expect(verifyQqAvatar(url!.slice('/api/v1/qq-avatars/'.length))).toEqual({
      uin: UIN,
      file: avatarName('name:群聊示例'),
    })
  })

  it('账号隔离：不会串用其他 QQ 账号的头像', async () => {
    const url = await resolver.resolve({
      source: 'qq',
      externalId: `qq:${OTHER_UIN}:private:10001`,
      displayName: '同名好友',
      metadata: { uid: 'u_missing_uid', accountUin: OTHER_UIN },
      avatarUrl: null,
    })
    expect(url).toBeNull()
  })

  it('失效的本地头像引用会被判定无效并尝试重新解析', async () => {
    const dead = `/api/v1/qq-assets/${UIN}/ffffffffffffffffffffffffffffffff-0000000000000000.jpg`
    expect(await resolver.isValid(dead)).toBe(false)
    const url = await resolver.resolve({
      source: 'qq',
      externalId: `qq:${UIN}:private:10001`,
      displayName: '好友昵称',
      metadata: { uid: 'u_friend_uid', accountUin: UIN },
      avatarUrl: dead,
    })
    expect(verifyQqAvatar(url!.slice('/api/v1/qq-avatars/'.length))).toEqual({
      uin: UIN,
      file: avatarName('u_friend_uid'),
    })
  })

  it('历史 qq-assets 地址在返回时转换为不透明地址', async () => {
    const legacy = `/api/v1/qq-assets/${UIN}/${avatarName('u_friend_uid')}`
    const url = await resolver.resolve({
      source: 'qq',
      externalId: `qq:${UIN}:private:10001`,
      displayName: '好友昵称',
      metadata: { uid: 'u_friend_uid', accountUin: UIN },
      avatarUrl: legacy,
    })
    expect(url).not.toContain(UIN)
    expect(url).toMatch(/^\/api\/v1\/qq-avatars\//)
  })

  it('同一 UID 保留多版本缓存时取最新文件，不因旧版本失效', async () => {
    const base = md5('u_multi_version')
    const oldName = `${base}-oldversion.jpg`
    const newName = `${base}-newversion.jpg`
    await writeFile(path.join(root, UIN, oldName), Buffer.from([0xff, 0xd8, 0xff]))
    await writeFile(path.join(root, UIN, newName), Buffer.from([0xff, 0xd8, 0xff]))
    await utimes(path.join(root, UIN, oldName), new Date('2024-01-01'), new Date('2024-01-01'))
    await utimes(path.join(root, UIN, newName), new Date('2025-01-01'), new Date('2025-01-01'))
    const url = await createAvatarResolver({ rootDir: root }).resolve({
      source: 'qq',
      externalId: `qq:${UIN}:private:10002`,
      displayName: '多版本好友',
      metadata: { uid: 'u_multi_version', accountUin: UIN },
      avatarUrl: null,
    })
    expect(verifyQqAvatar(url!.slice('/api/v1/qq-avatars/'.length))?.file).toBe(newName)
  })

  it('同名群的历史按名缓存不唯一时不猜测头像', async () => {
    const base = md5('name:同名群')
    await writeFile(path.join(root, UIN, `${base}-v1.jpg`), Buffer.from([0xff, 0xd8, 0xff]))
    await writeFile(path.join(root, UIN, `${base}-v2.jpg`), Buffer.from([0xff, 0xd8, 0xff]))
    const url = await createAvatarResolver({ rootDir: root }).resolve({
      source: 'qq',
      externalId: `qq:${UIN}:group:30003`,
      displayName: '同名群',
      metadata: { groupId: '30003', accountUin: UIN },
      avatarUrl: null,
    })
    expect(url).toBeNull()
  })

  it('微信保留可访问的 CDN 地址，缺失时返回空而不是伪造', async () => {
    const remote = 'https://wx.qlogo.cn/mmhead/example/0'
    expect(
      await resolver.resolve({
        source: 'wechat',
        externalId: 'wxid_friend',
        displayName: '微信好友',
        avatarUrl: remote,
      }),
    ).toBe(remote)
    expect(
      await resolver.resolve({
        source: 'wechat',
        externalId: 'wxid_friend',
        displayName: '微信好友',
        avatarUrl: null,
      }),
    ).toBeNull()
  })
})
