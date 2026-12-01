import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Input, Select, Textarea } from '@/components/ui/Input'

describe('表单控件', () => {
  it('Input 关联标签与提示文本', () => {
    render(<Input label="搜索联系人" hint="支持姓名与标签" leadingIcon="search" />)
    const input = screen.getByLabelText('搜索联系人')
    expect(input).toHaveAccessibleDescription('支持姓名与标签')
    expect(input).not.toHaveAttribute('aria-invalid')
  })

  it('Input 错误态使用 danger 语义并优先于提示', () => {
    render(<Input label="名称" hint="不会展示" error="名称不能为空" />)
    const input = screen.getByLabelText('名称')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription('名称不能为空')
    expect(screen.queryByText('不会展示')).not.toBeInTheDocument()
  })

  it('Textarea 支持可选标记与自定义 id', () => {
    render(<Textarea label="备注" optional id="note" />)
    const textarea = screen.getByLabelText(/备注/)
    expect(textarea).toHaveAttribute('id', 'note')
    expect(textarea).toHaveAccessibleDescription('')
  })

  it('Select 渲染选项并透传错误态', () => {
    render(
      <Select label="会话类型" error="请选择">
        <option value="direct">单聊</option>
      </Select>,
    )
    const select = screen.getByLabelText('会话类型')
    expect(select).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('option', { name: '单聊' })).toBeInTheDocument()
  })
})
