import { useState } from 'react'

import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { useAuthStore } from '@/features/auth/store'
import { useLocalEngineStatus } from '@/features/local-engine/status'
import { pairAssistant, unbindAssistant } from '@/lib/local-assistant/client'

/**
 * 本机助手连接卡片。
 *
 * 配对由浏览器发起：云端生成一次性配对码，助手兑换后把账号绑定写入
 * Windows Credential Manager，并向当前页面发放短期本机会话。
 * 页面任何时候都不展示或保存长期凭据。
 */
export function AssistantPairingCard({ onPaired }: { onPaired?: () => void }) {
  const token = useAuthStore((state) => state.token)
  const { status, retry, accountEmail, detail } = useLocalEngineStatus()
  const [busy, setBusy] = useState<'pair' | 'unbind' | null>(null)
  const [message, setMessage] = useState<{ tone: 'danger' | 'success'; text: string } | null>(null)

  if (status === 'signed-out') return null

  async function handlePair() {
    if (!token) return
    setBusy('pair')
    setMessage(null)
    try {
      const account = await pairAssistant(token)
      setMessage({ tone: 'success', text: `已连接本机助手：${account.email}` })
      await retry()
      onPaired?.()
    } catch (error) {
      setMessage({
        tone: 'danger',
        text: error instanceof Error ? error.message : '连接本机助手失败，请重试',
      })
    } finally {
      setBusy(null)
    }
  }

  async function handleUnbind() {
    if (!token) return
    setBusy('unbind')
    setMessage(null)
    try {
      const result = await unbindAssistant(token)
      setMessage({
        tone: 'success',
        text: result.cloudRevoked
          ? '已解除本机助手绑定，云端设备记录同时失效'
          : '已解除本机绑定；云端暂时不可达，稍后可再次解绑',
      })
      await retry()
    } catch (error) {
      setMessage({
        tone: 'danger',
        text: error instanceof Error ? error.message : '解除绑定失败，请重试',
      })
    } finally {
      setBusy(null)
    }
  }

  const badge =
    status === 'online' ? (
      <Badge tone="success" dot>
        已连接
      </Badge>
    ) : status === 'unpaired' ? (
      <Badge tone="warn" dot>
        待配对
      </Badge>
    ) : status === 'mismatch' ? (
      <Badge tone="danger" dot>
        账号不一致
      </Badge>
    ) : status === 'offline' ? (
      <Badge tone="neutral" dot>
        未运行
      </Badge>
    ) : (
      <Badge tone="neutral">检测中</Badge>
    )

  return (
    <section
      aria-label="本机助手连接"
      className="surface-plain flex flex-col gap-2 rounded-lg px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-ink">Relation 本机助手</span>
          {badge}
          {status === 'online' && accountEmail ? (
            <span className="text-[12px] text-ink-soft">已绑定 {accountEmail}</span>
          ) : null}
          {status === 'mismatch' && accountEmail ? (
            <span className="text-[12px] text-danger">已绑定 {accountEmail}</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {status === 'online' ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleUnbind()}
              disabled={busy !== null}
            >
              {busy === 'unbind' ? '解绑中…' : '解除绑定'}
            </Button>
          ) : null}
          {status === 'unpaired' || status === 'offline' ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => (status === 'offline' ? void retry() : void handlePair())}
              disabled={busy !== null || (status === 'unpaired' && !token)}
            >
              {status === 'offline'
                ? '重新检测'
                : busy === 'pair'
                  ? '配对中…'
                  : '连接本机助手'}
            </Button>
          ) : null}
          {status === 'checking' ? (
            <Button variant="ghost" size="sm" disabled>
              检测中…
            </Button>
          ) : null}
        </div>
      </div>

      <p className="text-[12px] leading-relaxed text-ink-muted text-pretty">
        {status === 'online'
          ? '微信读取、Windows 凭据管理器与模型请求都通过本机助手完成，API Key 不经过云端。'
          : status === 'unpaired'
            ? '本机助手已启动，但尚未与当前账号配对。配对后浏览器才会读取本机微信与 API Key。'
            : status === 'mismatch'
              ? '本机助手已绑定其他 Relation 账号。请退出并登录该账号后使用，或由原账号解除绑定；当前账号不能读取该设备的微信与 API Key。'
              : status === 'offline'
                ? '未检测到本机助手。安装并启动 Relation Windows 本地助手后点击重新检测；开发环境可运行 local-engine。'
                : '正在检测本机助手…'}
      </p>

      {detail && status !== 'online' ? (
        <p className="text-[11px] text-ink-muted">本机助手返回：{detail}</p>
      ) : null}

      {message ? (
        <p
          role="status"
          className={
            message.tone === 'danger' ? 'text-[12px] text-danger' : 'text-[12px] text-success'
          }
        >
          {message.text}
        </p>
      ) : null}
    </section>
  )
}
