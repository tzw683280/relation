import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it } from 'vitest'

import { App } from '@/App'
import { routes } from '@/constants/navigation'
import { useVaultStore } from '@/store/useVaultStore'
function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  )
}

const pageCases: ReadonlyArray<{ path: string; heading: string | RegExp }> = [
  { path: routes.workbench, heading: '工作台' },
  { path: routes.import, heading: /导入微信聊天记录/ },
  { path: routes.contacts, heading: '联系人' },
  { path: routes.contactDetail('demo-lin'), heading: '无法读取联系人' },
  { path: routes.contactDetail('missing'), heading: '无法读取联系人' },
  { path: routes.analysis, heading: '关系档案' },
  { path: routes.advisor, heading: '沟通顾问' },
  { path: routes.settings, heading: '设置' },
  { path: routes.models, heading: '模型接入' },
  { path: routes.data, heading: '数据与备份' },
  { path: '/not-a-page', heading: '这个页面不存在' },
]

afterEach(() => {
  act(() => {
    useVaultStore.setState({ status: 'loading', summary: null, errorMessage: null })
  })
})

describe('应用路由', () => {
  it.each(pageCases)('$path 渲染对应主标题', async ({ path, heading }) => {
    renderAt(path)
    expect(
      await screen.findByRole('heading', { level: 1, name: heading }, { timeout: 4000 }),
    ).toBeInTheDocument()
  })

  it('本机服务未连接时工作台只显示空状态，不展示演示数据', () => {
    renderAt(routes.workbench)
    expect(screen.getByText('无法读取本机数据')).toBeInTheDocument()
    expect(screen.queryByText('演示数据')).not.toBeInTheDocument()
  })

  it('未连接本机服务时可以切换联系人平台，保留导入入口和数据访问限制', async () => {
    const user = userEvent.setup()
    renderAt(routes.contacts)
    const picker = within(await screen.findByRole('group', { name: '切换平台' }))
    for (const name of ['QQ', '微信']) {
      const tab = picker.getByRole('button', { name })
      await user.click(tab)
      expect(tab).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('link', { name: `导入${name}记录` })).toHaveAttribute(
        'href',
        routes.import,
      )
      expect(screen.getByText('无法读取联系人')).toBeInTheDocument()
    }
  })

  it('移动端从设置进入模型管理', async () => {
    const user = userEvent.setup()
    renderAt(routes.workbench)
    const nav = screen.getByRole('navigation', { name: '移动端主导航' })
    await user.click(within(nav).getByRole('link', { name: '设置' }))
    await user.click(await screen.findByRole('link', { name: /模型与 API Key/ }))
    expect(await screen.findByRole('heading', { level: 1, name: '模型接入' })).toBeInTheDocument()
  })

  it('右上角问号打开帮助与隐私面板，并可在三个分类间切换', async () => {
    const user = userEvent.setup()
    renderAt(routes.workbench)

    await user.click(screen.getByRole('button', { name: '打开帮助与隐私说明' }))
    const dialog = screen.getByRole('dialog', { name: /帮助与隐私/ })
    expect(within(dialog).getByRole('tab', { name: '使用帮助' })).toBeInTheDocument()

    await user.click(within(dialog).getByRole('tab', { name: '隐私与数据' }))
    expect(within(dialog).getAllByText(/Windows 凭据管理器/).length).toBeGreaterThan(0)
    expect(within(dialog).getAllByText(/LOCALAPPDATA/).length).toBeGreaterThan(0)

    await user.click(within(dialog).getByRole('tab', { name: '常见问题' }))
    expect(within(dialog).getByText(/消息不足/)).toBeInTheDocument()
  })

  it('侧边导航不再保留独立的帮助与隐私入口', async () => {
    const { navItems } = await import('@/constants/navigation')
    const labels = navItems.map((item) => item.label)
    expect(labels).not.toContain('帮助')
    expect(labels).not.toContain('隐私与数据')
    expect(labels).toContain('设置')
  })
})
