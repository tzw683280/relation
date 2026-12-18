import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'

import { App } from '@/App'

function renderContacts() {
  return render(
    <MemoryRouter initialEntries={['/contacts']}>
      <App />
    </MemoryRouter>,
  )
}

describe('联系人目录（真实数据）', () => {
  it('本机服务未连接时给出提示，不展示任何虚构联系人', async () => {
    renderContacts()
    expect(
      await screen.findByRole('heading', { level: 1, name: '联系人' }, { timeout: 4000 }),
    ).toBeInTheDocument()
    expect(screen.getByText('无法读取联系人')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '去登录' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /林知远/ })).not.toBeInTheDocument()
  })
})
