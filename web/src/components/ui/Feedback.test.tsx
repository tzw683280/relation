import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Progress } from '@/components/ui/Progress'
import { Skeleton, Spinner } from '@/components/ui/Spinner'

describe('进度与加载反馈', () => {
  it('Progress 计算百分比并暴露无障碍数值', () => {
    render(<Progress value={3} max={4} label="导入进度" description="3 / 4 个文件" tone="gold" />)
    const bar = screen.getByRole('progressbar', { name: '导入进度' })
    expect(bar).toHaveAttribute('aria-valuenow', '75')
    expect(screen.getByText('3 / 4 个文件')).toBeInTheDocument()
  })

  it('Progress 处理非法 max 与越界数值', () => {
    render(<Progress value={200} max={0} />)
    const bar = screen.getByRole('progressbar', { name: '进度' })
    expect(bar).toHaveAttribute('aria-valuenow', '100')
  })

  it('Spinner 提供可读状态文案', () => {
    render(<Spinner label="正在解析" />)
    expect(screen.getByRole('status')).toHaveTextContent('正在解析')
  })

  it('Skeleton 对辅助技术隐藏', () => {
    const { container } = render(<Skeleton className="h-4 w-24" />)
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true')
  })
})
