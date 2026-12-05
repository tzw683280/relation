import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/device-credentials', async () => {
  const helper = await import('@/test/mock-device-store')
  return helper.mockDeviceCredentialsModule()
})

vi.mock('@/features/local-engine/status', () => ({
  useLocalEngineStatus: () => ({ status: 'online', retry: () => {} }),
}))

import { App } from '@/App'
import { mockSecrets, mockStoreState } from '@/test/mock-device-store'
import { server } from '@/test/msw'
import { useAuthStore } from '@/features/auth/store'
import { useModelCatalog } from '@/features/model-catalog/store'
import {
  clearProviderConfigsForTests,
  saveProviderConfig,
} from '@/features/provider-settings/storage'
import { useProviderSettings } from '@/features/provider-settings/store'

function renderModels() {
  return render(
    <MemoryRouter initialEntries={['/models']}>
      <App />
    </MemoryRouter>,
  )
}

async function openProviderDialog(index = 0) {
  const user = userEvent.setup()
  const buttons = await screen.findAllByRole('button', { name: '配置模型' }, { timeout: 4000 })
  await user.click(buttons[index] as HTMLElement)
  return within(await screen.findByRole('dialog'))
}

describe('模型接入：多供应商多模型', () => {
  beforeEach(async () => {
    await clearProviderConfigsForTests()
    mockSecrets.clear()
    mockStoreState.failGet = false
    mockStoreState.failSet = false
    act(() => {
      useAuthStore.setState({
        status: 'authenticated',
        token: 'test-token',
        user: {
          id: 'test-user',
          email: 'test@example.com',
          username: 'tester',
          createdAt: new Date().toISOString(),
        },
      })
      useProviderSettings.setState({
        status: 'idle',
        configs: {},
        unreadable: [],
        orphaned: [],
        featureDefaults: {},
      })
      useModelCatalog.setState({ byProvider: {} })
    })
  })

  it('同一供应商一份 Key 保存多个模型并切换默认模型', async () => {
    const user = userEvent.setup()
    renderModels()

    const dialog = await openProviderDialog(0)
    await user.type(dialog.getByLabelText('API Key'), 'sk-demo-key-123')
    // 默认已选中 deepseek-flash，再勾选第二个模型。
    await user.click(dialog.getByLabelText('选择模型 DeepSeek V4 Pro'))
    await user.click(dialog.getByLabelText('设为默认 DeepSeek V4 Pro'))
    await user.click(dialog.getByRole('button', { name: '保存配置' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(useProviderSettings.getState().configs.deepseek?.models).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
    ])
    expect(useProviderSettings.getState().configs.deepseek?.model).toBe('deepseek-v4-pro')

    const reopened = await openProviderDialog(0)
    expect(reopened.getByLabelText('选择模型 DeepSeek Flash')).toBeChecked()
    expect(reopened.getByLabelText('选择模型 DeepSeek V4 Pro')).toBeChecked()
    expect(reopened.getByLabelText('设为默认 DeepSeek V4 Pro')).toBeChecked()
  })

  it('测试 Key 连接需要授权，取消后不发起请求', async () => {
    const user = userEvent.setup()
    await saveProviderConfig({
      providerId: 'deepseek',
      apiKey: 'sk-demo-key-123',
      model: 'deepseek-flash',
    })
    let called = 0
    server.use(
      http.get('https://api.deepseek.com/models', () => {
        called += 1
        return HttpResponse.json({ data: [{ id: 'deepseek-flash' }] })
      }),
    )

    renderModels()
    const testButton = screen.getAllByRole('button', { name: '测试 Key 连接' })[0] as HTMLElement
    await waitFor(() => expect(testButton).not.toBeDisabled())

    await user.click(testButton)
    const consent = within(await screen.findByRole('dialog'))
    expect(consent.getByText(/GET https:\/\/api\.deepseek\.com\/models/)).toBeInTheDocument()
    expect(consent.getByText(/不会发送任何聊天记录/)).toBeInTheDocument()
    expect(called).toBe(0)

    await user.click(consent.getByRole('button', { name: '取消' }))
    expect(called).toBe(0)

    await user.click(screen.getAllByRole('button', { name: '测试 Key 连接' })[0] as HTMLElement)
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '授权并测试' }),
    )
    await waitFor(() => expect(called).toBe(1))
    expect(await screen.findByText(/连接正常/)).toBeInTheDocument()
  })

  it('刷新官方模型列表后补充新模型，并区分视觉模型', async () => {
    const user = userEvent.setup()
    await saveProviderConfig({
      providerId: 'deepseek',
      apiKey: 'sk-demo-key-123',
      model: 'deepseek-flash',
    })
    server.use(
      http.get('https://api.deepseek.com/models', () =>
        HttpResponse.json({
          data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }, { id: 'deepseek-vl' }],
        }),
      ),
    )

    renderModels()
    const dialog = await openProviderDialog(0)
    await user.click(dialog.getByRole('button', { name: '刷新模型列表' }))

    expect(await dialog.findByText('deepseek-vl')).toBeInTheDocument()
    expect(dialog.getByText('视觉模型（不用于文本分析）')).toBeInTheDocument()
    expect(dialog.getAllByText('官方模型').length).toBeGreaterThanOrEqual(2)
  })

  it('模型列表接口失败时继续使用内置清单并显示原因', async () => {
    const user = userEvent.setup()
    await saveProviderConfig({
      providerId: 'deepseek',
      apiKey: 'sk-demo-key-123',
      model: 'deepseek-flash',
    })
    server.use(
      http.get('https://api.deepseek.com/models', () => new HttpResponse(null, { status: 500 })),
    )

    renderModels()
    const dialog = await openProviderDialog(0)
    await user.click(dialog.getByRole('button', { name: '刷新模型列表' }))

    expect(await dialog.findByText(/内置模型清单/)).toBeInTheDocument()
    expect(dialog.getByText('DeepSeek V4 Pro')).toBeInTheDocument()
  })

  it('为不同功能保存不同默认模型并在重新加载后恢复', async () => {
    const user = userEvent.setup()
    await saveProviderConfig({
      providerId: 'deepseek',
      apiKey: 'sk-deep-key-123',
      model: 'deepseek-flash',
      models: ['deepseek-flash', 'deepseek-v4-pro'],
    })
    await saveProviderConfig({
      providerId: 'kimi',
      apiKey: 'sk-kimi-key-123',
      model: 'kimi-k3',
      models: ['kimi-k3', 'kimi-k2.5'],
    })

    const view = renderModels()
    const advisorSelect = await screen.findByLabelText('沟通顾问')
    await waitFor(() => expect(advisorSelect).toHaveValue('deepseek|deepseek-flash'))

    await user.selectOptions(advisorSelect, 'kimi|kimi-k3')
    await waitFor(() => {
      expect(useProviderSettings.getState().featureDefaults.advisor).toEqual({
        providerId: 'kimi',
        model: 'kimi-k3',
      })
    })
    // 关系分析仍走第一个已配置供应商的默认模型。
    expect(useProviderSettings.getState().featureDefaults.analysis).toEqual({
      providerId: 'deepseek',
      model: 'deepseek-flash',
    })

    view.unmount()
    renderModels()
    const restored = await screen.findByLabelText('沟通顾问')
    await waitFor(() => expect(restored).toHaveValue('kimi|kimi-k3'))
  })

  it('API Key 不会回显在页面或配置对话框中', async () => {
    await saveProviderConfig({
      providerId: 'deepseek',
      apiKey: 'sk-secret-key-999',
      model: 'deepseek-flash',
    })

    renderModels()
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: '测试 Key 连接' })[0]).not.toBeDisabled()
    })
    expect(document.body.textContent).not.toContain('sk-secret-key-999')

    const dialog = await openProviderDialog(0)
    expect(dialog.getByLabelText('API Key')).toHaveValue('')
  })

  it('删除一个供应商不会影响其它供应商的配置', async () => {
    const user = userEvent.setup()
    await saveProviderConfig({
      providerId: 'deepseek',
      apiKey: 'sk-deep-key-123',
      model: 'deepseek-flash',
    })
    await saveProviderConfig({
      providerId: 'kimi',
      apiKey: 'sk-kimi-key-123',
      model: 'kimi-k3',
    })

    renderModels()
    await waitFor(() => {
      expect(screen.getAllByText('已配置').length).toBe(2)
    })

    const dialog = await openProviderDialog(0)
    await user.click(dialog.getByRole('button', { name: '删除配置' }))
    await user.click(dialog.getByRole('button', { name: '确认删除' }))

    await waitFor(() => {
      expect(useProviderSettings.getState().configs.deepseek).toBeUndefined()
    })
    expect(useProviderSettings.getState().configs.kimi?.model).toBe('kimi-k3')
    await waitFor(() => {
      expect(screen.getAllByText('已配置').length).toBe(1)
    })
  })

  it('凭据仍在但当前地址没有配置时，自动恢复默认配置且不要求重新输入', async () => {
    mockSecrets.set('Relation/provider/deepseek', 'sk-existing-key-123')

    renderModels()
    await waitFor(() => {
      expect(useProviderSettings.getState().configs.deepseek?.hasKey).toBe(true)
    })
    // 不再展示任何恢复提示，恢复过程静默完成。
    expect(screen.queryByText(/凭据管理器仍保存着/)).not.toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getAllByText('已配置').length).toBe(1)
    })
    // 恢复没有要求重新输入 Key，原凭据值保持不变。
    expect(mockSecrets.get('Relation/provider/deepseek')).toBe('sk-existing-key-123')
  })

  it('搜索可以过滤模型列表', async () => {
    const user = userEvent.setup()
    renderModels()
    const dialog = await openProviderDialog(0)
    await user.type(dialog.getByLabelText('搜索模型'), 'v4')
    expect(dialog.getByText('DeepSeek V4 Pro')).toBeInTheDocument()
    expect(dialog.queryByText('DeepSeek Flash')).not.toBeInTheDocument()
  })
})
