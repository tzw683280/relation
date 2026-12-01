import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Avatar } from '@/components/common/Avatar'

describe('Avatar', () => {
  it('中文取首字，英文多词取首字母，空名回退问号', () => {
    const cn = render(<Avatar name="林知远" />)
    expect(cn.container.textContent).toBe('林')

    const en = render(<Avatar name="ada lovelace" />)
    expect(en.container.textContent).toBe('AL')

    const single = render(<Avatar name="Li" />)
    expect(single.container.textContent).toBe('LI')

    const empty = render(<Avatar name="   " />)
    expect(empty.container.textContent).toBe('?')
  })

  it('群聊使用图标而非首字', () => {
    const { container } = render(<Avatar name="项目讨论组" isGroup shape="square" size="xl" />)
    expect(container.querySelector('svg')).not.toBeNull()
    expect(container.textContent).toBe('')
  })

  it('舞台语气与尺寸类生效', () => {
    const { container } = render(<Avatar name="周叙" tone="stage" size="sm" />)
    const root = container.firstElementChild
    expect(root).toHaveClass('bg-stage-line/70')
    expect(root).toHaveClass('size-8')
  })
})
