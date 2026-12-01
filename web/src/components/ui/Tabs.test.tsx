import { useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { tabPanelProps, Tabs, type TabItem } from '@/components/ui/Tabs'

type Value = 'one' | 'two' | 'three'

const items: ReadonlyArray<TabItem<Value>> = [
  { value: 'one', label: '第一', count: 2 },
  { value: 'two', label: '第二' },
  { value: 'three', label: '第三' },
]

function Harness() {
  const [value, setValue] = useState<Value>('one')
  return (
    <div>
      <Tabs items={items} value={value} onChange={setValue} label="示例标签" idPrefix="demo" />
      <div {...tabPanelProps('demo', value)}>当前：{value}</div>
    </div>
  )
}

describe('Tabs', () => {
  it('默认选中并暴露数量', () => {
    render(<Harness />)
    expect(screen.getByRole('tab', { name: /第一/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /第一/ })).toHaveTextContent('2')
  })

  it('点击切换面板', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('tab', { name: '第二' }))
    expect(screen.getByRole('tab', { name: '第二' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('当前：two')
  })

  it('支持方向键与 Home/End 切换', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    screen.getByRole('tab', { name: /第一/ }).focus()

    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: '第二' })).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{End}')
    expect(screen.getByRole('tab', { name: '第三' })).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{Home}')
    expect(screen.getByRole('tab', { name: /第一/ })).toHaveAttribute('aria-selected', 'true')
  })
})
