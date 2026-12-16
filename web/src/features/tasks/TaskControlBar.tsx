import { Button } from '@/components/ui/Button'
import { Spinner } from '@/components/ui/Spinner'

/**
 * 长任务统一控制状态。
 * pausing / stopping 是用户已请求、任务正在到达安全边界的短暂状态。
 */
export type TaskControlStatus =
  | 'idle'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'incomplete'

export interface TaskControlBarProps {
  status: TaskControlStatus
  /** 当前阶段是否允许在中途暂停；单次模型请求通常为 false。 */
  canPause?: boolean
  onPause?: () => void
  onResume?: () => void
  onStop?: () => void
  resumeLabel?: string
  pauseLabel?: string
  stopLabel?: string
  disabled?: boolean
}

/**
 * 暂停/继续/停止按钮。只负责展示与触发，具体任务必须自行实现
 * 批次边界检查、断点持久化和取消逻辑。
 */
export function TaskControlBar({
  status,
  canPause = true,
  onPause,
  onResume,
  onStop,
  resumeLabel = '继续',
  pauseLabel = '暂停',
  stopLabel = '停止',
  disabled = false,
}: TaskControlBarProps) {
  const running = status === 'running'
  const pausing = status === 'pausing'
  const stopping = status === 'stopping'
  const resumable =
    status === 'paused' ||
    status === 'stopped' ||
    status === 'failed' ||
    status === 'incomplete'

  if (!running && !pausing && !stopping && !resumable) return null

  return (
    <div
      role="group"
      aria-label="任务控制"
      className="flex flex-wrap items-center gap-2 animate-fade-in"
    >
      {running && canPause && onPause ? (
        <Button variant="secondary" size="sm" onClick={onPause} disabled={disabled}>
          {pauseLabel}
        </Button>
      ) : null}
      {pausing ? (
        <Button variant="secondary" size="sm" disabled>
          <Spinner size={14} />
          正在暂停…
        </Button>
      ) : null}
      {stopping ? (
        <Button variant="ghost" size="sm" disabled>
          <Spinner size={14} />
          正在停止…
        </Button>
      ) : null}
      {resumable && onResume ? (
        <Button variant="primary" size="sm" onClick={onResume} disabled={disabled}>
          {resumeLabel}
        </Button>
      ) : null}
      {status === 'paused' && onStop ? (
        <Button variant="danger" size="sm" onClick={onStop} disabled={disabled}>
          {stopLabel}
        </Button>
      ) : null}
      {(running || pausing) && onStop ? (
        <Button variant="danger" size="sm" onClick={onStop} disabled={disabled}>
          {stopLabel}
        </Button>
      ) : null}
    </div>
  )
}
