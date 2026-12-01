import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ErrorBoundary } from '@/components/layout/ErrorBoundary'

function Bomb(): never {
  throw new Error('不应展示的内部细节')
}

describe('ErrorBoundary', () => {
  it('渲染脱敏兜底界面且不泄露原始错误信息', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <ErrorBoundary>
        <Bomb />
      </ErrorBoundary>,
    )

    expect(screen.getByRole('heading', { level: 1, name: '页面没有正常渲染' })).toBeInTheDocument()
    expect(screen.getByText('E_UNKNOWN')).toBeInTheDocument()
    expect(screen.queryByText(/不应展示的内部细节/)).not.toBeInTheDocument()
    spy.mockRestore()
  })
})
