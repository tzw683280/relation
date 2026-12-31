import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { AccountOutlet } from './AccountOutlet'
import { useAccountView } from './account-view'
import { detectQqClient } from '../import/qq'
import { getWechatStatus } from '../import/wechat'

vi.mock('../auth/store', () => ({ requireToken: () => 'test', currentToken: () => null }))
vi.mock('@/lib/api-client', () => ({
  apiRequest: () => Promise.resolve({ accounts: ['12345', '123456'] }),
}))
vi.mock('@/components/layout/Topbar', () => ({ PlatformSwitcher: () => null }))
vi.mock(import('../import/qq'), async (orig) => ({ ...(await orig()), detectQqClient: vi.fn() }))
vi.mock(import('../import/wechat'), async (orig) => ({
  ...(await orig()),
  getWechatStatus: vi.fn(),
}))

function Selection() {
  const { view, live } = useAccountView()
  return <div>{(live ? 'live ' : 'saved ') + view}</div>
}
function open(platform: 'qq' | 'wechat') {
  render(
    <MemoryRouter>
      <Routes>
        <Route element={<AccountOutlet platform={platform} />}>
          <Route index element={<Selection />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

const wx = (id: string) => ({
  activeWxids: [id],
  currentWxid: id,
  accounts: [{ wxid: id, dirName: '', dbStorage: '' }],
  runningProcesses: [{ pid: 1, memMb: 0 }],
  loggedInWxids: ['a', 'b'],
  installPath: null,
  xwechatRoot: null,
})
it('discards a delayed WeChat result and switches back to the original account', async () => {
  let resolve!: (status: ReturnType<typeof wx>) => void
  const delayed = new Promise<ReturnType<typeof wx>>((done) => {
    resolve = done
  })
  vi.mocked(getWechatStatus)
    .mockResolvedValueOnce(wx('a'))
    .mockReturnValueOnce(delayed)
    .mockResolvedValueOnce(wx('b'))
    .mockResolvedValueOnce(wx('a'))
  open('wechat')
  await screen.findByText('live account:a')
  fireEvent.focus(window)
  await waitFor(() => expect(getWechatStatus).toHaveBeenCalledTimes(2))
  fireEvent.focus(window)
  await screen.findByText('live account:b')
  await act(async () => {
    resolve(wx('a'))
    await delayed
  })
  expect(screen.queryByText('live account:a')).toBeNull()
  fireEvent.click(screen.getByText('重新检测'))
  await screen.findByText('live account:a')
})
it('does not present a remembered QQ account as active when logged out', async () => {
  const online = {
    client: 'verified' as const,
    databaseCandidate: true,
    login: 'unknown',
    account: { uin: '12345' },
  }
  vi.mocked(detectQqClient)
    .mockResolvedValueOnce(online)
    .mockResolvedValueOnce({ ...online, login: 'not-logged-in' })
    .mockResolvedValueOnce({ ...online, account: { uin: '123456' } })
  open('qq')
  await screen.findByText('live account:12345')
  fireEvent.click(screen.getByText('重新检测'))
  await screen.findByText('离线查看本机档案')
  expect(screen.queryByText('live account:12345')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /QQ 1/ }))
  await screen.findByText('saved account:12345')
  fireEvent.click(screen.getByText('重新检测'))
  await screen.findByText('live account:123456')
  expect(screen.queryByText('saved account:12345')).toBeNull()
})
