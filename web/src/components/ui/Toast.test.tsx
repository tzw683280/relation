import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ToastProvider, useToast } from '@/components/ui/Toast'

function Trigger({ tone }: { tone?: 'info' | 'success' | 'warn' | 'danger' }) {
  const toast = useToast()
  return (
    <button
      type="button"
      onClick={() => {
        toast.show({ title: '已保存', description: '演示通知', tone })
      }}
    >
      触发通知
    </button>
  )
}

describe('Toast', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('展示通知并可手动关闭', async () => {
    const user = userEvent.setup()
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    )

    await user.click(screen.getByRole('button', { name: '触发通知' }))
    expect(screen.getByText('已保存')).toBeInTheDocument()
    expect(screen.getByText('演示通知')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '关闭通知' }))
    expect(screen.queryByText('已保存')).not.toBeInTheDocument()
  })

  it.each(['info', 'success', 'warn', 'danger'] as const)('支持 %s 语气', async (tone) => {
    const user = userEvent.setup()
    render(
      <ToastProvider>
        <Trigger tone={tone} />
      </ToastProvider>,
    )
    await user.click(screen.getByRole('button', { name: '触发通知' }))
    expect(screen.getByRole('status')).toHaveTextContent('已保存')
  })

  it('4.8 秒后自动消失', () => {
    vi.useFakeTimers()
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    )
    const trigger = screen.getByRole('button', { name: '触发通知' })
    act(() => {
      trigger.click()
    })
    expect(screen.getByText('已保存')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(4800)
    })
    expect(screen.queryByText('已保存')).not.toBeInTheDocument()
  })

  it('在 Provider 之外使用会抛出明确错误', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Trigger />)).toThrow(/ToastProvider/)
    spy.mockRestore()
  })
})
