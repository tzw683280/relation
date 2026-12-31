import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { LiquidIndicator } from '@/components/ui/LiquidIndicator'

describe('LiquidIndicator', () => {
  it('悬停时预览目标，离开后回到当前选中项', async () => {
    const user = userEvent.setup()
    render(
      <nav aria-label="主导航" className="nav-track relative">
        <LiquidIndicator value="home" />
        <a href="#home" aria-current="page">
          工作台
        </a>
        <a href="#contacts">联系人</a>
      </nav>,
    )
    const indicator = document.querySelector('.liquid-indicator') as HTMLSpanElement
    const current = screen.getByRole('link', { name: '工作台' })
    const next = screen.getByRole('link', { name: '联系人' })
    expect(indicator.hidden).toBe(false)
    expect(indicator.style.width).toBe(`${current.offsetWidth}px`)

    await user.hover(next)
    expect(indicator.hidden).toBe(false)
    expect(indicator.style.width).toBe(`${next.offsetWidth}px`)
    expect(current).toHaveAttribute('aria-current', 'page')
    expect(next).not.toHaveAttribute('aria-current')

    await user.unhover(next)
    expect(indicator.style.width).toBe(`${current.offsetWidth}px`)
    expect(current).toHaveAttribute('aria-current', 'page')
  })
})
