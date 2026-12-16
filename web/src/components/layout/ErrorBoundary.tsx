import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'

import { sanitizeError } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { Button } from '@/components/ui/Button'
import { Badge } from '@/components/ui/Badge'
import { Icon } from '@/components/ui/Icon'
import { BrandMark } from '@/components/layout/Sidebar'

interface ErrorBoundaryProps {
  children: ReactNode
}

interface ErrorBoundaryState {
  error: unknown
}

/**
 * 渲染层兜底：捕获未处理异常，只展示脱敏文案。
 * 不渲染 error.message / stack，避免把内部结构或用户数据带到界面与日志。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    logger.exception(error, {
      operation: 'render',
      component: info.componentStack ? 'tree' : 'unknown',
    })
  }

  private readonly handleReload = () => {
    window.location.assign('/')
  }

  override render() {
    if (this.state.error === null) return this.props.children
    const view = sanitizeError(this.state.error)

    return (
      <div className="flex min-h-dvh items-center justify-center px-4">
        <div className="surface-plain w-full max-w-md rounded-lg p-6 shadow-card">
          <div className="flex items-center gap-2.5">
            <BrandMark />
            <span className="text-sm font-semibold tracking-[0.08em] text-ink">RELATION</span>
          </div>
          <div className="mt-5 flex items-center gap-2">
            <Icon name="alert" size={18} className="text-danger" />
            <h1 className="text-lg font-semibold tracking-tight text-ink">页面没有正常渲染</h1>
            <Badge tone="outline">{view.code}</Badge>
          </div>
          <p className="mt-2 text-[13px] text-ink-muted text-pretty">
            已停止渲染以保护本地数据。你可以返回工作台重试；若问题持续出现，请到帮助页查看已知问题。
          </p>
          <div className="mt-5 flex gap-2">
            <Button onClick={this.handleReload}>返回工作台</Button>
            <Button
              variant="secondary"
              onClick={() => {
                window.location.reload()
              }}
            >
              重新加载
            </Button>
          </div>
        </div>
      </div>
    )
  }
}
