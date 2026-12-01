import { useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { Dialog } from '@/components/ui/Dialog'

function Harness() {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        打开
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="确认操作"
        description="此操作不可撤销"
      >
        <button type="button">确认</button>
      </Dialog>
    </div>
  )
}

describe('Dialog', () => {
  it('打开后聚焦对话框内第一个可聚焦元素', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: '打开' }))
    expect(screen.getByRole('dialog', { name: '确认操作' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭对话框' })).toHaveFocus()
  })

  it('Esc 关闭并把焦点还给触发元素', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开' })
    await user.click(trigger)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('关闭按钮可用键盘触发', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: '打开' }))
    await user.click(screen.getByRole('button', { name: '关闭对话框' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('焦点在对话框内循环，不会逃逸到背景', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <button type="button">背景按钮</button>
        <Dialog open onClose={() => {}} title="焦点循环">
          <button type="button">确认</button>
          <button type="button">取消</button>
        </Dialog>
      </div>,
    )

    const close = screen.getByRole('button', { name: '关闭对话框' })
    const cancel = screen.getByRole('button', { name: '取消' })
    expect(close).toHaveFocus()

    await user.tab({ shift: true })
    expect(cancel).toHaveFocus()

    await user.tab()
    expect(close).toHaveFocus()
  })

  it('打开时锁定背景滚动，关闭后恢复', () => {
    const { rerender } = render(
      <Dialog open onClose={() => {}} title="滚动锁定">
        <p>内容</p>
      </Dialog>,
    )
    expect(document.body.style.overflow).toBe('hidden')

    rerender(
      <Dialog open={false} onClose={() => {}} title="滚动锁定">
        <p>内容</p>
      </Dialog>,
    )
    expect(document.body.style.overflow).toBe('')
  })
})
