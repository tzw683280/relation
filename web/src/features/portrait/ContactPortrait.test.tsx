import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { CloudContactOverview, CloudMessage } from '@/features/import/cloud'
import type { ArchiveStageRecord } from '@/features/archive/types'
import type { CloudReport } from '@/features/reports/cloud'
import { activityCandidates, verifyActivities } from './relationship-activity'
import { ContactPortrait } from './ContactPortrait'

const fixtures = vi.hoisted(() => ({ archive: vi.fn(), messages: vi.fn() }))
vi.mock('@/features/archive/cloud', () => ({ loadArchive: fixtures.archive }))
vi.mock('@/features/evidence/cloud', () => ({ fetchMessagesByIds: fixtures.messages }))
vi.mock('./PortraitScene', () => ({
  default: ({ view }: { view: { target: string | null } | null }) => (
    <span data-testid="portrait-camera">{view?.target}</span>
  ),
}))

const id = '509a147e-cfdb-4fb7-8854-8a46ee7ea03f'
const contact: CloudContactOverview = {
  id: 'contact',
  externalId: 'qq-contact',
  displayName: '联系人',
  remark: null,
  avatarUrl: null,
  source: 'qq',
  kind: 'direct',
  conversationIds: ['conversation'],
  messageCount: 1,
  lastMessageAt: null,
  reportCount: 0,
}
const message: CloudMessage = {
  id,
  contactId: contact.id,
  conversationId: 'conversation',
  sentAt: '2026-10-05T09:00:00.000Z',
  externalId: '1',
  senderId: null,
  senderName: null,
  senderIsSelf: false,
  kind: 'text',
  content: '测试消息',
  metadata: {},
}
const stage: ArchiveStageRecord = {
  id: 'stage',
  archiveId: 'archive',
  contactId: contact.id,
  stageIndex: 2,
  kind: 'incremental',
  rangeStart: '2026-10-01T00:00:00.000Z',
  rangeEnd: '2026-10-09T23:59:59.000Z',
  messageCount: 1,
  duplicateCount: 0,
  changeLevel: 'partial',
  changeSummary: {
    dimensions: [
      {
        key: 'initiative',
        label: '主动性',
        status: 'changed',
        summary: '增加：主动开启新话题',
        evidenceIds: [id],
      },
      {
        key: 'emotion',
        label: '情绪',
        status: 'insufficient',
        summary: '无法判断',
        evidenceIds: [id],
      },
    ],
  },
  reportId: null,
  provider: null,
  model: null,
  status: 'completed',
  batchKey: null,
  messageIds: [id],
  reportContent: null,
  lastError: null,
  reportLinkSource: null,
  createdAt: '2026-10-10T00:00:00.000Z',
}

describe('关系动态', () => {
  it('只显示当前会话和阶段时间内可回查的证据', () => {
    const rows = activityCandidates(
      contact,
      [],
      [stage, { ...stage, status: 'failed' }, { ...stage, contactId: 'other' }],
    )
    expect(rows).toHaveLength(1)
    expect(verifyActivities(contact, rows, [{ ...message, contactId: 'other' }])).toEqual([])
    expect(verifyActivities(contact, rows, [{ ...message, conversationId: 'other' }])).toEqual([])
    expect(
      verifyActivities(contact, rows, [{ ...message, sentAt: '2025-01-01T00:00:00.000Z' }]),
    ).toEqual([])
    expect(verifyActivities(contact, rows, [message])).toMatchObject([
      { direction: '增加', evidence: [id] },
    ])
  })

  it('旧报告仅提取明确记录的转折，并保留推断标签', () => {
    const report: CloudReport = {
      id: 'report',
      contactId: contact.id,
      conversationId: 'conversation',
      projectId: null,
      title: '阶段分析',
      modelProvider: null,
      modelName: null,
      status: 'completed',
      reportKind: 'single',
      sourceReportIds: null,
      createdAt: stage.createdAt,
      updatedAt: stage.createdAt,
      content: {
        scope: {
          contactId: contact.id,
          conversationId: 'conversation',
          firstAt: stage.rangeStart,
          lastAt: stage.rangeEnd,
        },
        sections: [
          {
            key: 'overview',
            claims: [
              { conclusion: '普通关系描述', judgement: 'fact', evidence: [{ messageId: id }] },
            ],
          },
          {
            key: 'turning_points',
            claims: [
              {
                conclusion: '可能出现沟通转折',
                judgement: 'inference',
                evidence: [{ messageId: id }],
              },
            ],
          },
        ],
      },
    }
    const rows = activityCandidates(contact, [report, { ...report, contactId: 'other' }], [])
    expect(verifyActivities(contact, rows, [message])).toMatchObject([
      { title: '关系转折', basis: '报告中的推断', reportId: report.id },
    ])
    expect(
      verifyActivities({ ...contact, conversationIds: ['conversation', 'other'] }, rows, [
        { ...message, conversationId: 'other' },
      ]),
    ).toEqual([])
  })

  it('关系变化分支筛选动态，选中动态后聚焦对应子节点并提供证据入口', async () => {
    fixtures.archive.mockResolvedValue({ stages: [stage] })
    fixtures.messages.mockResolvedValue({ items: [message], missingIds: [] })
    const onEvidence = vi.fn()
    render(
      <ContactPortrait
        contact={contact}
        reports={[]}
        token="local"
        onEvidence={onEvidence}
        onReport={vi.fn()}
      />,
    )
    const user = userEvent.setup()
    const feed = screen.getByRole('region', { name: '关系动态' })
    const scroll = vi.fn()
    Object.defineProperty(feed, 'scrollIntoView', { value: scroll })
    await user.click(await screen.findByRole('button', { name: '关系变化' }))
    expect(scroll).toHaveBeenCalledWith({ block: 'start' })
    expect(within(feed).getByText('当前筛选 · 关系变化 · 1 条')).toBeInTheDocument()
    await user.click(within(feed).getByRole('button', { name: /表达主动性.*主动开启新话题/ }))
    expect(screen.getByTestId('portrait-camera')).toHaveTextContent(
      'stages-activity-stage:dimension:0',
    )
    expect(within(feed).getByText('关系档案 · 阶段 2')).toBeInTheDocument()
    await user.click(within(feed).getByRole('button', { name: '查看证据（1）' }))
    expect(onEvidence).toHaveBeenCalledWith([id])
  })
})
