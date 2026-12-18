import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Button } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { cn } from '@/lib/cn'
import { loadArchive } from '@/features/archive/cloud'
import { fetchMessagesByIds } from '@/features/evidence/cloud'
import type { CloudContactOverview, CloudMessage } from '@/features/import/cloud'
import type { CloudReport } from '@/features/reports/cloud'
import PortraitScene, { type PortraitEdge, type PortraitView } from './PortraitScene'
import {
  buildPortrait,
  layoutPortrait,
  nebulaStyles,
  type PortraitNode,
  type Position,
} from './portrait-data'
import { RelationshipActivityFeed } from './RelationshipActivityFeed'
import {
  activityCandidates,
  verifyActivities,
  type RelationshipActivity,
} from './relationship-activity'

class SceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? (
      <p className="p-5 text-sm text-ink-muted">
        当前环境无法启动 3D 场景。仍可用维度按钮和详情面板查看真实分析内容。
      </p>
    ) : (
      this.props.children
    )
  }
}

function edgesFor(nodes: PortraitNode[]): PortraitEdge[] {
  const roots = nodes.filter((node) => !node.parent)
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const hierarchy = nodes.flatMap((node) =>
    node.parent
      ? [
          {
            id: `edge:${node.id}`,
            from: node.parent,
            to: node.id,
            label: `${byId.get(node.parent)?.title ?? '分析维度'}中的归类观察`,
            evidence: node.evidence,
          },
        ]
      : [],
  )
  const shared: PortraitEdge[] = []
  roots.forEach((node, index) => {
    const ids = new Set(node.evidence)
    roots.slice(index + 1).forEach((other) => {
      const evidence = other.evidence.filter((id) => ids.has(id))
      if (evidence.length)
        shared.push({
          id: `edge:${node.id}:${other.id}`,
          from: node.id,
          to: other.id,
          label: `${node.title}与${other.title}引用了相同的聊天消息。`,
          evidence,
        })
    })
  })
  return [...hierarchy, ...shared]
}

export function ContactPortrait({
  contact,
  reports,
  token,
  onEvidence,
  onReport,
}: {
  contact: CloudContactOverview
  reports: CloudReport[]
  token: string
  onEvidence: (ids: string[]) => void
  onReport: (report: CloudReport) => void
}) {
  return (
    <PortraitWorkspace
      key={contact.id}
      contact={contact}
      reports={reports}
      token={token}
      onEvidence={onEvidence}
      onReport={onReport}
    />
  )
}

function PortraitWorkspace({
  contact,
  reports,
  token,
  onEvidence,
  onReport,
}: {
  contact: CloudContactOverview
  reports: CloudReport[]
  token: string
  onEvidence: (ids: string[]) => void
  onReport: (report: CloudReport) => void
}) {
  const [active, setActive] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const [view, setView] = useState<PortraitView | null>(null)
  const [moves, setMoves] = useState<Record<string, Position>>({})
  const [activity, setActivity] = useState<{
    items: RelationshipActivity[]
    warning: string | null
  } | null>(null)
  const [filterNodeId, setFilterNodeId] = useState<string | null>(null)
  const [selectedActivity, setSelectedActivity] = useState<string | null>(null)
  const [pulse, setPulse] = useState<string | null>(null)
  const feed = useRef<HTMLElement>(null)
  const scene = useRef<HTMLDivElement>(null)
  const portrait = useMemo(
    () => buildPortrait(reports.filter((report) => report.contactId === contact.id)),
    [contact.id, reports],
  )
  const items = activity?.items ?? []

  useEffect(() => {
    if (!token) return
    let canceled = false
    async function loadActivity() {
      const archive = await loadArchive(token, contact.id).catch(() => null)
      if (canceled) return
      const candidates = activityCandidates(contact, reports, archive?.stages ?? [])
      const ids = [...new Set(candidates.flatMap((item) => item.evidence))]
      const messages: CloudMessage[] = []
      let warning = archive ? null : '关系档案暂时无法读取，当前仅显示能核实的报告动态。'
      for (let offset = 0; offset < ids.length; offset += 200) {
        const result = await fetchMessagesByIds(
          token,
          ids.slice(offset, offset + 200),
          contact.id,
        ).catch(() => null)
        if (canceled) return
        if (result) messages.push(...result.items)
        else warning = '部分聊天证据暂时无法核对，仅显示已核实的动态。'
      }
      setActivity({ items: verifyActivities(contact, candidates, messages), warning })
    }
    void loadActivity()
    return () => {
      canceled = true
    }
  }, [contact, reports, token])

  useEffect(() => {
    if (!view?.target) return
    const show = window.setTimeout(() => setPulse(view.target), 0)
    const clear = window.setTimeout(() => setPulse(null), 1050)
    return () => {
      window.clearTimeout(show)
      window.clearTimeout(clear)
    }
  }, [view])

  const nodes = useMemo(() => {
    if (!activity?.items.length) return portrait.nodes
    const latest = activity.items[0]!
    const categories = new Map<string, RelationshipActivity>()
    for (const item of activity.items)
      if (!categories.has(item.category)) categories.set(item.category, item)
    const dynamicNodes: PortraitNode[] = [...categories.values()].map((item) => ({
      id: `stages-activity-${item.id}`,
      parent: 'stages',
      title: item.category,
      shortLabel: item.category,
      observation: item.description,
      evidence: item.evidence,
      activityId: item.id,
      reportId: item.reportId ?? undefined,
    }))
    const sourceBranches = [
      ['communication', '表达风格'],
      ['interaction', '沟通模式'],
      ['needs', '情感需求'],
      ['conflicts', '冲突特点'],
      ['stages', '关系变化'],
    ] as const
    const newBranches = sourceBranches.flatMap(([id, title]): PortraitNode[] => {
      if (portrait.nodes.some((node) => node.id === id)) return []
      const item =
        id === 'stages' ? latest : activity.items.find((candidate) => candidate.branch === id)
      return item
        ? [
            {
              id,
              title,
              observation: item.description,
              evidence: item.evidence,
              reportId: item.reportId ?? undefined,
            },
          ]
        : []
    })
    return [...portrait.nodes, ...newBranches, ...dynamicNodes]
  }, [activity, portrait.nodes])
  const roots = nodes.filter((node) => !node.parent)
  const visibleNodes = useMemo(
    () => nodes.filter((node) => !node.parent || node.parent === expanded),
    [nodes, expanded],
  )
  const edges = useMemo(() => edgesFor(visibleNodes), [visibleNodes])
  const layout = useMemo(() => layoutPortrait(nodes), [nodes])
  const positions = useMemo(() => {
    const current = { ...layout, ...moves }
    for (const node of visibleNodes) {
      const parent = node.parent
      const original = layout[node.id]
      if (!parent || moves[node.id] || !original) continue
      const before = layout[parent]
      const after = moves[parent]
      if (before && after)
        current[node.id] = [
          original[0] + after[0] - before[0],
          original[1] + after[1] - before[1],
          original[2] + after[2] - before[2],
        ]
    }
    return current
  }, [layout, moves, visibleNodes])
  const selected = nodes.find((node) => node.id === active)
  const historicalReport =
    selected?.reportId && selected.reportId !== portrait.report?.id
      ? reports.find((report) => report.id === selected.reportId)
      : undefined
  const selectedEdge = edges.find((edge) => edge.id === active)
  const hoveredNode = nodes.find((node) => node.id === hovered)
  const hoveredEdge = edges.find((edge) => edge.id === hovered)
  const preview = hoveredNode?.observation ?? hoveredEdge?.label
  const evidence = selected?.evidence ?? selectedEdge?.evidence ?? []
  const children = nodes.filter((node) => node.parent === expanded)
  const matches = (node: PortraitNode) => {
    const activityNode = items.find((item) => item.id === node.activityId)
    const ids = new Set(node.evidence)
    if (activityNode) return items.filter((item) => item.category === activityNode.category)
    if (node.id === 'stages') return items
    return items.filter(
      (item) =>
        (!node.parent && item.branch === node.id) || item.evidence.some((id) => ids.has(id)),
    )
  }
  const filterNode = nodes.find((node) => node.id === filterNodeId)
  const filter = filterNode
    ? { label: filterNode.title, ids: matches(filterNode).map((item) => item.id) }
    : null
  const showActivity = (node: PortraitNode) => {
    setSelectedActivity(null)
    setFilterNodeId(node.id)
    feed.current?.scrollIntoView({ block: 'start' })
  }
  const select = (id: string | null) => {
    if (id && id === active && expanded === id) {
      setActive(null)
      setExpanded(null)
      return
    }
    setActive(id)
    if (!id) {
      setExpanded(null)
      return
    }
    const node = nodes.find((item) => item.id === id)
    if (!node) return
    setExpanded(node.parent ?? node.id)
    if (node.id === 'stages' || node.parent === 'stages') showActivity(node)
    else setView({ target: node.id })
  }
  const locate = (item: RelationshipActivity, scroll: boolean) => {
    const references = new Set(item.evidence)
    const feature =
      item.branch !== 'stages' &&
      nodes.find(
        (node) => node.parent === item.branch && node.evidence.some((id) => references.has(id)),
      )
    const representative = items.find((candidate) => candidate.category === item.category)
    const related = nodes.find((node) => representative && node.activityId === representative.id)
    const node = feature || related || nodes.find((candidate) => candidate.id === item.branch)
    if (!node) return
    setActive(node.id)
    setExpanded(node.parent ?? node.id)
    setView({ target: node.id })
    if (scroll) scene.current?.scrollIntoView({ block: 'center' })
  }
  const restore = () => {
    setMoves({})
    setHovered(null)
    select(null)
    setPulse(null)
    setView({ target: null })
  }

  return (
    <div className="grid min-w-0 items-start gap-5 2xl:grid-cols-[minmax(0,1fr)_minmax(18rem,22rem)] 2xl:gap-6">
      <section aria-labelledby="portrait-heading" className="min-w-0 space-y-3">
        <header className="flex items-center justify-between gap-3">
          <h2 id="portrait-heading" className="text-lg font-semibold tracking-tight text-ink">
            {contact.kind === 'group' ? '群聊互动画像' : '人物画像'}
          </h2>
          {roots.length ? (
            <Button size="sm" variant="secondary" onClick={restore}>
              重置视角
            </Button>
          ) : null}
        </header>
        {roots.length ? (
          <>
            <div ref={scene} className="relative min-w-0 scroll-mt-4">
              <div className="relative min-w-0 overflow-hidden rounded-lg border border-[#eadbe2] bg-[#f7edf2]">
                <div className="h-[420px] sm:h-[min(60vh,620px)] sm:min-h-[490px]">
                  <SceneBoundary>
                    <PortraitScene
                      identity={{
                        name: contact.displayName,
                        avatarUrl: contact.avatarUrl,
                        platform: contact.source,
                        group: contact.kind === 'group',
                      }}
                      nodes={visibleNodes}
                      edges={edges}
                      positions={positions}
                      active={active}
                      hovered={hovered}
                      view={view}
                      pulse={pulse}
                      onHover={setHovered}
                      onSelect={select}
                      onMove={(id, position) =>
                        setMoves((current) => ({ ...current, [id]: position }))
                      }
                    />
                  </SceneBoundary>
                </div>
                {preview ? (
                  <div className="pointer-events-none absolute bottom-10 left-3 z-20 max-w-[min(calc(100%-1.5rem),17rem)] rounded-md border border-line bg-surface/95 px-3 py-2 shadow-card sm:left-5">
                    <p className="text-xs font-semibold text-ink">
                      {hoveredNode?.title ?? '共用证据'}
                    </p>
                    <p className="line-clamp-2 text-xs leading-relaxed text-ink-soft">{preview}</p>
                  </div>
                ) : null}
                <p className="pointer-events-none absolute bottom-3 left-3 text-[11px] text-ink-muted sm:left-5">
                  拖动旋转 · 滚轮缩放 · 右键平移 · 双击聚焦
                </p>
              </div>
              {selected || selectedEdge ? (
                <aside
                  aria-label="画像维度详情"
                  className="relative mt-3 min-w-0 rounded-md border border-line bg-surface/98 p-4 shadow-raised animate-fade-in lg:absolute lg:top-4 lg:right-4 lg:z-30 lg:mt-0 lg:w-64"
                >
                  <header className="mb-2 flex items-start justify-between gap-2">
                    <h3 className="text-sm font-semibold text-ink">
                      {selected?.title ?? '维度关联'}
                    </h3>
                    <button
                      type="button"
                      aria-label="关闭画像详情"
                      onClick={() => select(null)}
                      className="-mr-1 -mt-1 flex size-7 shrink-0 items-center justify-center rounded-full text-ink-muted hover:bg-surface-muted"
                    >
                      <Icon name="x" size={14} />
                    </button>
                  </header>
                  <p className="line-clamp-3 text-sm leading-relaxed text-ink">
                    {selected?.observation ?? selectedEdge?.label}
                  </p>
                  {selected?.explanation ? (
                    <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-ink-muted">
                      {selected.explanation}
                    </p>
                  ) : null}
                  {historicalReport ? (
                    <button
                      type="button"
                      className="mt-1 text-xs text-accent underline underline-offset-2"
                      onClick={() => onReport(historicalReport)}
                    >
                      来自历史报告
                    </button>
                  ) : null}
                  {selected && matches(selected).length > 0 ? (
                    <Button size="sm" variant="ghost" onClick={() => showActivity(selected)}>
                      查看相关动态
                    </Button>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-1.5 border-t border-line pt-2">
                    <span className="text-xs text-ink-muted">相关证据 {evidence.length} 条</span>
                    {evidence.length ? (
                      <Button size="sm" variant="ghost" onClick={() => onEvidence(evidence)}>
                        查看证据
                      </Button>
                    ) : null}
                  </div>
                </aside>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-x-2 gap-y-1" aria-label="选择画像维度">
                {roots.map((node) => (
                  <button
                    type="button"
                    key={node.id}
                    onClick={() => select(node.id)}
                    aria-pressed={expanded === node.id}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border border-transparent px-2.5 py-1 text-xs text-ink-soft transition-colors hover:bg-surface-muted',
                      expanded === node.id && 'border-line bg-surface text-ink',
                    )}
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: nebulaStyles[node.id]?.tone ?? 'var(--color-accent)',
                      }}
                    />
                    {node.title}
                  </button>
                ))}
              </div>
              {portrait.report ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (portrait.report) onReport(portrait.report)
                  }}
                >
                  查看来源报告
                </Button>
              ) : null}
            </div>
            {children.length ? (
              <details className="rounded-md border border-line px-3 py-2 text-xs text-ink-muted">
                <summary className="cursor-pointer">
                  查看这个维度的 {children.length} 项观察
                </summary>
                <ul className="mt-1.5 divide-y divide-line">
                  {children.map((node) => (
                    <li key={node.id}>
                      <button
                        type="button"
                        className="w-full rounded-sm px-2 py-1.5 text-left text-ink-soft hover:bg-surface-muted"
                        aria-pressed={active === node.id}
                        onClick={() => select(node.id)}
                      >
                        {node.observation}
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        ) : (
          <div className="flex items-center gap-4 rounded-lg border border-line bg-surface p-5">
            <ContactAvatar
              name={contact.displayName}
              avatarUrl={contact.avatarUrl}
              platform={contact.source}
              size="xl"
              isGroup={contact.kind === 'group'}
            />
            <div>
              <p className="text-sm font-medium">{contact.displayName}</p>
              <p className="text-sm text-ink-muted">
                {portrait.report
                  ? '这份报告没有可用于画像的分析维度。'
                  : '生成关系报告后，这里会显示可探索的分析维度。'}
              </p>
            </div>
          </div>
        )}
      </section>
      <RelationshipActivityFeed
        sectionRef={feed}
        items={items}
        filter={filter}
        loading={Boolean(token && !activity)}
        warning={activity?.warning ?? null}
        selected={selectedActivity}
        highlighted={filter?.ids ?? []}
        select={(item) => {
          setSelectedActivity((current) => (current === item.id ? null : item.id))
          locate(item, false)
        }}
        clearFilter={() => setFilterNodeId(null)}
        locate={(item) => locate(item, true)}
        onEvidence={onEvidence}
        availableReportIds={reports.map((report) => report.id)}
        onReport={(id) => {
          const report = reports.find((item) => item.id === id)
          if (report) onReport(report)
        }}
      />
    </div>
  )
}
