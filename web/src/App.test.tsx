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
  { path: routes.workbench, heading: /把聊天记录/ },
  { path: routes.import, heading: /导出的聊天记录/ },
  { path: routes.contacts, heading: '关系档案目录' },
  { path: routes.contactDetail('demo-lin'), heading: '无法读取联系人' },
  { path: routes.contactDetail('missing'), heading: '无法读取联系人' },
  { path: routes.analysis, heading: '上传聊天文件，生成可回查的关系报告' },
  { path: routes.advisor, heading: '有边界的沟通建议' },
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
    expect(await screen.findByRole('heading', { level: 1, name: heading }, { timeout: 4000 })).toBeInTheDocument()
  })

  it('本机服务未连接时工作台只显示空状态，不展示演示数据', () => {
    renderAt(routes.workbench)
    expect(screen.getByText('无法读取本机数据')).toBeInTheDocument()
    expect(screen.queryByText('演示数据')).not.toBeInTheDocument()
  })

  it('移动端「更多」面板可导航', async () => {
    const user = userEvent.setup()
    renderAt(routes.workbench)
    await user.click(screen.getByRole('button', { name: /更多/ }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /模型管理/ }))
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
    expect(labels).toContain('数据管理')
  })
})
