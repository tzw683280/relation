import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CloudContactOverview } from '@/features/import/cloud'
import type { AnalysisFailureView } from '@/features/analysis/cloud-analysis'
import type { EnginePhase } from '@/features/analysis/engine'
import type { AnalysisSession } from '@/features/analysis/sessions'
import { ContactReportDialog } from '@/features/analysis/ContactReportDialog'
import { ToastProvider } from '@/components/ui/Toast'

const state = vi.hoisted(() => ({
  runner: {
    phase: null as EnginePhase | null,
    error: null as AnalysisFailureView | null,
    running: false,
  },
  run: vi.fn(),
  cancel: vi.fn(),
  clearError: vi.fn(),
  fetchAllContactMessages: vi.fn(),
  loadSavedReport: vi.fn(),
  createSession: vi.fn(),
  listSessions: vi.fn(),
  resolveSelection: vi.fn(),
  setSelection: vi.fn(),
}))

vi.mock('@/features/auth/store', () => ({
  requireToken: () => 'token',
  useAuthStore: (selector: (state: { user: null }) => unknown) => selector({ user: null }),
}))
vi.mock('@/features/analysis/engine', () => ({
  fetchAllContactMessages: state.fetchAllContactMessages,
  loadSavedReport: state.loadSavedReport,
}))
vi.mock('@/features/analysis/sessions', () => ({
  createSession: state.createSession,
  listSessions: state.listSessions,
}))
vi.mock('@/features/analysis/models', () => ({
  useModelOptions: () => ({
    options: [
      {
        key: 'deepseek::deepseek-flash',
        providerId: 'deepseek',
        providerName: 'DeepSeek',
        model: 'deepseek-flash',
      },
    ],
    selection: { providerId: 'deepseek', model: 'deepseek-flash' },
    setSelection: state.setSelection,
    loaded: true,
  }),
  resolveSelection: state.resolveSelection,
}))
vi.mock('@/features/analysis/useSessionRunner', () => ({
  useSessionRunner: () => ({
    phase: state.runner.phase,
    error: state.runner.error,
    running: state.runner.running,
    run: state.run,
    cancel: state.cancel,
    clearError: state.clearError,
  }),
}))

function renderDialog(onClose: () => void) {
  return render(
    <ToastProvider>
      <ContactReportDialog open contact={contact} onClose={onClose} />
    </ToastProvider>,
  )
}

const contact = {
  id: 'c1',
  displayName: '小明',
  kind: 'direct',
  conversationIds: [],
  messageCount: 0,
  lastMessageAt: null,
  reportCount: 0,
} as unknown as CloudContactOverview

function makeSession(overrides: Partial<AnalysisSession> = {}): AnalysisSession {
  return {
    id: 'session-1',
    source: 'contact',
    contactId: 'c1',
    conversationId: null,
    projectId: null,
    batchIndex: null,
    batchTotal: null,
    fileName: null,
    fileChecksum: null,
    rangeFrom: null,
    rangeTo: null,
    rangeFirstAt: null,
    rangeLastAt: null,
    title: '小明 · 关系报告',
    fingerprint: 'contact:c1:0::',
    contactName: '小明',
    conversationTitle: '小明 · 关系报告',
    isGroup: false,
    messages: [],
    messageTotal: 10,
    messageChars: 100,
    cursor: 10,
    memory: [],
    status: 'synthesizing',
    provider: 'deepseek',
    model: 'deepseek-flash',
    requests: [],
    lastError: null,
    reportId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  state.runner.phase = null
  state.runner.error = null
  state.runner.running = false
  for (const fn of [
    state.run,
    state.cancel,
    state.clearError,
    state.fetchAllContactMessages,
    state.loadSavedReport,
    state.createSession,
    state.listSessions,
    state.resolveSelection,
    state.setSelection,
  ]) {
    fn.mockReset()
  }
  state.fetchAllContactMessages.mockResolvedValue([])
  state.listSessions.mockResolvedValue([])
})

describe('关系报告弹窗的关闭行为', () => {
  it('综合生成期间关闭按钮保持可交互，关闭不会取消分析', async () => {
    state.runner.running = true
    state.runner.phase = { kind: 'report', step: 'report' }
    state.listSessions.mockResolvedValue([makeSession()])
    const onClose = vi.fn()
    const user = userEvent.setup()

    renderDialog(onClose)

    expect(await screen.findByText(/正在综合生成报告/)).toBeInTheDocument()

    const closeButton = screen.getByRole('button', { name: '关闭对话框' })
    expect(closeButton).not.toBeDisabled()
    await user.click(closeButton)

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(state.cancel).not.toHaveBeenCalled()
  })

  it('遮罩层不会拦截关闭，点击背景同样可以退出', async () => {
    state.listSessions.mockResolvedValue([makeSession({ status: 'paused' })])
    const onClose = vi.fn()
    const user = userEvent.setup()

    renderDialog(onClose)
    await waitFor(() =>
      expect(screen.getByText('综合生成已取消，报告尚未生成')).toBeInTheDocument(),
    )

    await user.click(screen.getByRole('button', { name: '点击背景关闭对话框' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('重新打开时恢复最近一次已完成任务的状态', async () => {
    state.listSessions.mockResolvedValue([makeSession({ status: 'completed', reportId: 'r1' })])

    renderDialog(vi.fn())

    expect(await screen.findByText('分析完成')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看报告' })).toBeInTheDocument()
    expect(state.run).not.toHaveBeenCalled()
  })
})
