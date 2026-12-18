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
  getContactCoverage: vi.fn(),
  loadSavedReport: vi.fn(),
  createSession: vi.fn(),
  listSessions: vi.fn(),
  resolveSelection: vi.fn(),
  setSelection: vi.fn(),
}))

vi.mock('@/features/auth/store', () => ({
  requireToken: () => 'token',
  currentToken: () => null,
  useAuthStore: (selector: (state: { user: null }) => unknown) => selector({ user: null }),
}))
vi.mock('@/features/media/api', () => ({ getMediaStats: () => Promise.resolve({ images: 0 }) }))
vi.mock('@/features/analysis/engine', () => ({
  MIN_ANALYSIS_MESSAGES: 6,
  loadSavedReport: state.loadSavedReport,
}))
vi.mock('@/features/analysis/sessions', () => ({
  createSession: state.createSession,
  listSessions: state.listSessions,
  getContactCoverage: state.getContactCoverage,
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
    state.getContactCoverage,
    state.loadSavedReport,
    state.createSession,
    state.listSessions,
    state.resolveSelection,
    state.setSelection,
  ]) {
    fn.mockReset()
  }
  state.getContactCoverage.mockResolvedValue({
    total: 10,
    analyzed: 10,
    historicalAnalyzed: 10,
    skipped: 10,
    pending: 0,
    messageIds: [],
    cursors: [],
  })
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
    await waitFor(() => expect(screen.getByText('任务已暂停，进度已保存')).toBeInTheDocument())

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

  it('无新增时只显示本机覆盖结果，不解析模型、不创建任务', async () => {
    renderDialog(vi.fn())
    expect(await screen.findByText('聊天记录没有新增内容，无需重复分析。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '生成关系报告' })).not.toBeInTheDocument()
    expect(state.createSession).not.toHaveBeenCalled()
    expect(state.resolveSelection).not.toHaveBeenCalled()
    expect(state.run).not.toHaveBeenCalled()
  })

  it('有历史背景时，单条补录可入批且只保存本地返回的待分析 ID', async () => {
    const result = {
      total: 11,
      analyzed: 10,
      historicalAnalyzed: 10,
      skipped: 10,
      pending: 1,
      messageIds: ['backfill-1'],
      cursors: [],
    }
    state.getContactCoverage.mockResolvedValue(result)
    state.resolveSelection.mockResolvedValue({
      config: { providerId: 'deepseek' },
      model: 'deepseek-flash',
    })
    state.createSession.mockResolvedValue({ item: makeSession({ status: 'ready' }), created: true })
    const user = userEvent.setup()
    renderDialog(vi.fn())
    await user.click(await screen.findByRole('checkbox', { name: /我同意将待分析/ }))
    await user.click(screen.getByRole('button', { name: '生成关系报告' }))
    await waitFor(() => expect(state.run).toHaveBeenCalledOnce())
    expect(state.createSession.mock.calls[0]?.[1]).toMatchObject({
      contactInput: { messageIds: ['backfill-1'], historicalAnalyzed: 10, mode: 'incremental' },
      messageTotal: 1,
    })
  })
})
