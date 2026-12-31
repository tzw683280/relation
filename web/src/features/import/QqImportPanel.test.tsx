import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { QqImportPanel } from './QqImportPanel'
import { detectQqClient, listQqSessions } from './qq'

vi.mock(import('./qq'), async (importOriginal) => ({
  ...(await importOriginal()),
  detectQqClient: vi.fn(),
  listQqSessions: vi.fn(),
}))
vi.mock('@/features/contacts/source-presence', () => ({ markSourcePresence: vi.fn() }))

it('QQ 刷新换号重置选择，断开后不因页面重新可见而连接，重连读取新账号', async () => {
  let uin = '12345678'
  vi.mocked(detectQqClient).mockImplementation(() =>
    Promise.resolve({
      client: 'verified' as const,
      databaseCandidate: true,
      login: 'unknown',
      account: { uin },
    }),
  )
  vi.mocked(listQqSessions).mockImplementation((_, __, options) => {
    expect(options?.account).toBe(uin)
    const id = 'qq:' + uin + ':group:1'
    return Promise.resolve({
      account: { uin },
      counts: { messages: 1, sessionsWithMessages: 1 },
      sessions: [
        {
          id,
          externalId: id,
          contactExternalId: id,
          kind: 'group' as const,
          displayName: '群聊' + uin.slice(-2),
          messageCount: 1,
        },
      ],
    })
  })
  render(
    <MemoryRouter>
      <QqImportPanel token="fixture" />
    </MemoryRouter>,
  )
  fireEvent.click(await screen.findByText('群聊78'))
  expect(screen.getByRole('checkbox', { name: /群聊78/ })).toBeChecked()
  uin = '23456789'
  fireEvent.click(screen.getByRole('button', { name: '刷新会话' }))
  expect(await screen.findByRole('checkbox', { name: /群聊89/ })).not.toBeChecked()
  expect(screen.queryByText('群聊78')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '断开连接' }))
  const connect = await screen.findByRole('button', { name: '连接并读取会话' })
  fireEvent(document, new Event('visibilitychange'))
  expect(screen.queryByText('群聊89')).toBeNull()
  uin = '12345678'
  fireEvent.click(connect)
  expect(await screen.findByRole('checkbox', { name: /群聊78/ })).not.toBeChecked()
  expect(listQqSessions).toHaveBeenCalledTimes(3)
})
