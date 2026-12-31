import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { Dialog } from '@/components/ui/Dialog'
import { useToast } from '@/components/ui/Toast'
import { usePlatformStore } from '@/store/usePlatformStore'
import { clearPendingReceipts } from '@/features/analysis/reuse'
import { useAuthStore } from '@/features/auth/store'
import { active, clearFinished, resetTasks, statusText, useTasks, type Task } from './tasks'

function describe(t: Task) {
  return [t.name, t.model, t.range, t.stage, t.progress, t.detail].filter(Boolean).join(' · ')
}
const linkLabel = (t: Task) =>
  t.path.includes('report=') ? '查看报告' : t.path === '/contacts' ? '查看联系人' : '查看详情'
export function TaskCenter() {
  const items = useTasks((s) => s.items)
  const count = items.filter(active).length
  const [open, setOpen] = useState(false)
  const toast = useToast()
  const navigate = useNavigate()
  function visit(t: Task) {
    setOpen(false)
    if (t.platform) usePlatformStore.getState().setPlatform(t.platform)
    void navigate(t.path)
  }
  useEffect(
    () =>
      useAuthStore.subscribe((s, p) => {
        if (p.token && s.token !== p.token) {
          clearPendingReceipts()
          resetTasks()
        }
      }),
    [],
  )
  useEffect(
    () =>
      useTasks.subscribe((state, prev) => {
        const t = state.notice
        if (!t || prev.notice === t) return
        toast.show({
          title: t.kind + ' · ' + statusText[t.status],
          taskId: t.id,
          description: [t.name, t.detail || t.progress].filter(Boolean).join(' · '),
          tone:
            t.status === 'completed'
              ? 'success'
              : t.status === 'failed'
                ? 'danger'
                : t.status === 'partial'
                  ? 'warn'
                  : 'info',
          action: {
            label: t.openFile ? '打开文件' : linkLabel(t),
            run: () => {
              if (!useTasks.getState().items.some((i) => i.id === t.id)) return
              if (t.openFile)
                void t
                  .openFile()
                  .catch(() => toast.show({ title: '请从保存位置打开文件', tone: 'warn' }))
              else {
                setOpen(false)
                if (t.platform) usePlatformStore.getState().setPlatform(t.platform)
                void navigate(t.path)
              }
            },
          },
        })
      }),
    [navigate, toast],
  )
  return (
    <>
      <button
        type="button"
        className="chrome-action relative"
        aria-label={count ? '任务中心，' + count + ' 项进行中' : '任务中心'}
        title="任务中心"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Icon name="clock" size={18} />
        {count > 0 && (
          <span className="absolute -top-1 -right-1 min-w-4 rounded-full bg-accent px-1 text-[10px] leading-4 text-on-accent">
            {count}
          </span>
        )}
      </button>
      <Dialog
        open={open}
        title="任务中心"
        onClose={() => setOpen(false)}
        description="切换页面可继续运行。退出应用后，可从已保存的分析和导入进度手动恢复。"
        footer={
          items.some((t) => ['completed', 'cancelled'].includes(t.status)) ? (
            <Button variant="ghost" size="sm" onClick={clearFinished}>
              清除已结束记录
            </Button>
          ) : undefined
        }
      >
        {!items.length && (
          <p className="py-6 text-center text-sm text-ink-muted">本次运行还没有任务</p>
        )}
        <ul className="divide-y divide-line">
          {items.map((t) => (
            <li className="space-y-2 py-3" key={t.id}>
              <div className="flex justify-between gap-3 text-sm font-semibold">
                <span>{t.kind}</span>
                <span
                  className={
                    t.status === 'failed'
                      ? 'text-danger'
                      : t.status === 'partial'
                        ? 'text-warn'
                        : 'text-accent'
                  }
                >
                  {statusText[t.status]}
                </span>
              </div>
              <p className="break-words text-[13px] leading-relaxed text-ink-soft">{describe(t)}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" size="sm" onClick={() => visit(t)}>
                  {linkLabel(t)}
                </Button>
                {t.openFile && (
                  <Button
                    size="sm"
                    onClick={() =>
                      void t
                        .openFile?.()
                        .catch(() => toast.show({ title: '请从保存位置打开文件', tone: 'warn' }))
                    }
                  >
                    打开文件
                  </Button>
                )}
                {t.openFolder && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void t
                        .openFolder?.()
                        .catch(() =>
                          toast.show({ title: '请从保存位置打开文件夹', tone: 'warn' }),
                        )
                    }
                  >
                    打开所在文件夹
                  </Button>
                )}
                {t.resume && (
                  <Button size="sm" onClick={t.resume}>
                    继续任务
                  </Button>
                )}
                {t.pause && (
                  <Button size="sm" variant="ghost" disabled={!!t.control} onClick={t.pause}>
                    暂停
                  </Button>
                )}
                {t.stop && (
                  <Button size="sm" variant="ghost" disabled={!!t.control} onClick={t.stop}>
                    {t.control === 'pausing' ? '正在暂停…' : t.control ? '正在停止…' : '停止'}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </Dialog>
    </>
  )
}
