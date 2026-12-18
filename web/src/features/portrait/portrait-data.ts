import { cloudSectionTitles, type ReportClaim } from '@/features/analysis/cloud-analysis'
import type { CloudReport } from '@/features/reports/cloud'

export interface PortraitNode {
  id: string
  title: string
  observation: string
  explanation?: string
  evidence: string[]
  parent?: string
  reportId?: string
  activityId?: string
  shortLabel?: string
}

export type Position = [number, number, number]

export const nebulaStyles: Record<string, { tone: string; angle: number; seed: number }> = {
  communication: { tone: '#a485ac', angle: -0.32, seed: 39 },
  personality: { tone: '#a79bbf', angle: 0.34, seed: 141 },
  needs: { tone: '#c191a7', angle: -0.22, seed: 208 },
  interaction: { tone: '#938cae', angle: 0.24, seed: 320 },
  conflicts: { tone: '#b98293', angle: -0.33, seed: 470 },
  stages: { tone: '#a7799b', angle: 0.36, seed: 517 },
}

const constellation: Record<string, Position> = {
  communication: [-2.6, 1.22, 0.45],
  personality: [-0.94, 2.02, -0.72],
  needs: [1.45, 1.66, 0.36],
  interaction: [3.23, 0.66, -0.7],
  conflicts: [2.63, -1.17, 0.64],
  stages: [-2.1, -1.38, -0.86],
}

export function layoutPortrait(nodes: PortraitNode[]): Record<string, Position> {
  const positions: Record<string, Position> = { center: [0, 0, 0] }
  const roots = nodes.filter((node) => !node.parent)
  roots.forEach((node, index) => {
    const orbit = (index / roots.length) * Math.PI * 2 + Math.PI / 7
    const placed = roots.length >= 4 ? constellation[node.id] : undefined
    const [x, y, z] = placed ?? [
      Math.cos(orbit) * 2.65,
      Math.sin(orbit) * 1.6,
      index % 2 ? -0.75 : 0.15,
    ]
    const angle = Math.atan2(y, x)
    positions[node.id] = [x, y, z]
    const children = nodes.filter((child) => child.parent === node.id)
    children.forEach((child, childIndex) => {
      const row = Math.floor(childIndex / 5)
      const laneLength = Math.min(5, children.length - row * 5)
      const offset = ((childIndex % 5) - (laneLength - 1) / 2) * 0.52
      const distance = 0.94 + row * 0.43
      positions[child.id] = [
        x + Math.cos(angle) * distance - Math.sin(angle) * offset,
        y + Math.sin(angle) * distance + Math.cos(angle) * offset,
        z + (childIndex % 2 ? -0.42 : 0.33),
      ]
    })
  })
  return positions
}

const dimensions = [
  ['personality', '性格特征', ['personality', 'traits', 'character']],
  ['communication', '表达风格', ['communication', 'emotion', 'strengths']],
  ['needs', '情感需求', ['needs']],
  ['interaction', '沟通模式', ['interaction', 'patterns', 'investment']],
  ['conflicts', '冲突特点', ['conflicts']],
  ['stages', '关系变化', ['stages', 'changes', 'timeline', 'turning_points', 'events']],
] as const

function evidenceOf(claim: ReportClaim): string[] {
  return (Array.isArray(claim.evidence) ? claim.evidence : []).flatMap((item) =>
    typeof item?.messageId === 'string' && item.messageId ? [item.messageId] : [],
  )
}

/** Uses the most recent structured report for this contact, including historic section names. */
export function buildPortrait(reports: CloudReport[]): {
  nodes: PortraitNode[]
  report: CloudReport | null
  summary: string
} {
  let latest: CloudReport | null = null
  let summary = ''
  const result: PortraitNode[] = []
  const occupied = new Set<string>()
  for (const report of [...reports].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    if (report.status !== 'completed') continue
    const content = report.content
    if (
      typeof content !== 'object' ||
      !content ||
      !('sections' in content) ||
      !Array.isArray(content.sections)
    )
      continue
    const sections = content.sections as Array<{ key: string; claims?: ReportClaim[] } | null>
    const first = latest === null
    if (first) {
      latest = report
      summary =
        'overview' in content && typeof content.overview === 'string' ? content.overview : ''
    }
    const nodes = dimensions.flatMap(([id, title, keys]): PortraitNode[] => {
      if (occupied.has(id)) return []
      const claims = sections.flatMap((section) =>
        section &&
        (keys as readonly string[]).includes(section.key) &&
        Array.isArray(section.claims)
          ? section.claims
              .filter(
                (claim) =>
                  typeof claim?.conclusion === 'string' &&
                  Boolean(claim.conclusion.trim()) &&
                  (claim.judgement === 'inference' ||
                    (claim.judgement === 'fact' && evidenceOf(claim).length > 0)),
              )
              .map((claim) => ({ claim, key: section.key }))
          : [],
      )
      const first = claims[0]?.claim
      if (!first) return []
      occupied.add(id)
      return [
        {
          id,
          title,
          observation: first.conclusion,
          explanation: first.note,
          reportId: report.id,
          evidence: [...new Set(claims.flatMap(({ claim }) => evidenceOf(claim)))],
        },
        ...claims.map(({ claim, key }, index) => ({
          id: `${id}-${index}`,
          parent: id,
          title: cloudSectionTitles[key] ?? title,
          reportId: report.id,
          observation: claim.conclusion,
          explanation: claim.note,
          evidence: [...new Set(evidenceOf(claim))],
        })),
      ]
    })
    result.push(...nodes)
    const scope =
      'scope' in content && content.scope && typeof content.scope === 'object' ? content.scope : {}
    const incremental =
      'historicalAnalyzedMessages' in scope && Number(scope.historicalAnalyzedMessages) > 0
    // A full report defines the baseline. Earlier reports cannot overwrite current dimensions.
    if (!incremental || occupied.size === dimensions.length) break
  }
  return { nodes: result, report: latest, summary }
}
