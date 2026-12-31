import { useState } from 'react'
import { FloatingTip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/cn'

export interface RadarAxis {
  key: string
  label: string
  shortLabel: string
}

export interface RadarSeries {
  id: string
  label: string
  /**
   * 任意 CSS 颜色；建议使用语义令牌（var(--color-accent) 等）或 currentColor，
   * 以便浅色 / 深色主题自适应。缺省时跟随文字颜色。
   */
  color?: string
  dashed?: boolean
  /** 维度 key → 0-100 的行为强度；null 表示证据不足，不绘制顶点。 */
  values: Record<string, number | null>
}

export interface DimensionRadarProps {
  axes: RadarAxis[]
  series: RadarSeries[]
  onSelect?: (key: string) => void
  ariaLabel?: string
  className?: string
  /** 顶点数值后缀，例如 %。 */
  valueSuffix?: string
}

const WIDTH = 360
const HEIGHT = 340
const CENTER_X = 180
const CENTER_Y = 168
const RADIUS = 104
const LABEL_RADIUS = 128
const LEVELS = 4

function angleOf(index: number, count: number): number {
  return (-90 + (index * 360) / count) * (Math.PI / 180)
}

function pointAt(index: number, count: number, ratio: number): { x: number; y: number } {
  const angle = angleOf(index, count)
  return {
    x: CENTER_X + Math.cos(angle) * RADIUS * ratio,
    y: CENTER_Y + Math.sin(angle) * RADIUS * ratio,
  }
}

function polygonPoints(count: number, ratio: number): string {
  return Array.from({ length: count }, (_, index) => {
    const point = pointAt(index, count, ratio)
    return `${point.x.toFixed(1)},${point.y.toFixed(1)}`
  }).join(' ')
}

function labelAnchor(index: number, count: number): 'start' | 'middle' | 'end' {
  const cosine = Math.cos(angleOf(index, count))
  if (Math.abs(cosine) < 0.2) return 'middle'
  return cosine > 0 ? 'start' : 'end'
}

/** 系列颜色：缺省跟随文字颜色，避免调用方写死高饱和色。 */
function colorOf(item: RadarSeries): string {
  return item.color ?? 'currentColor'
}

interface PositionedPoint {
  index: number
  x: number
  y: number
}

/** 缺失维度时只连接相邻的可用顶点，避免跨过缺口造成误导。 */
function adjacentSegments(points: PositionedPoint[]) {
  const segments: Array<{ key: string; x1: number; y1: number; x2: number; y2: number }> = []
  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index]
    const next = points[index + 1]
    if (!current || !next) continue
    if (next.index - current.index !== 1) continue
    segments.push({
      key: `${current.index}-${next.index}`,
      x1: current.x,
      y1: current.y,
      x2: next.x,
      y2: next.y,
    })
  }
  return segments
}

/**
 * 通用六边形雷达图：支持多个数据系列（不同颜色 / 虚线），
 * 缺失维度不绘制顶点、不连线、不补 0。
 *
 * 主题适配：网格、标签与顶点描边全部走语义令牌，系列颜色由调用方传入令牌或 currentColor，
 * 因此浅色与深色下都保持清晰可读；展开动效为 200ms 的轻量缩放淡入（减少动态效果时自动收敛）。
 */
export function DimensionRadar({
  axes,
  series,
  onSelect,
  ariaLabel = '六维雷达图',
  className,
  valueSuffix = '%',
}: DimensionRadarProps) {
  const [tip, setTip] = useState<{ key: string; anchor: Element } | null>(null)
  const hovered = axes.find((axis) => axis.key === tip?.key)
  const count = axes.length
  const primary = series[0]
  const primaryValues = primary?.values ?? {}

  return (
    <figure className={cn('flex w-full flex-col items-center gap-2 text-ink', className)}>
      {tip && hovered && (
        <FloatingTip anchor={tip.anchor}>
          <strong>{hovered.label}</strong>
          {series.map((s) => (
            <div key={s.id}>
              {s.label} ·{' '}
              {s.values[hovered.key] == null
                ? '暂无法判断'
                : String(s.values[hovered.key]) + valueSuffix}
            </div>
          ))}
        </FloatingTip>
      )}
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role={onSelect ? 'group' : 'img'}
        aria-label={ariaLabel}
        className="w-full max-w-[420px] animate-fade-in"
      >
        {Array.from({ length: LEVELS }, (_, level) => (
          <polygon
            key={level}
            points={polygonPoints(count, (level + 1) / LEVELS)}
            fill="none"
            stroke={level === LEVELS - 1 ? 'var(--color-line-strong)' : 'var(--color-line)'}
            strokeWidth={level === LEVELS - 1 ? 1 : 0.65}
          />
        ))}
        {axes.map((axis, index) => {
          const target = pointAt(index, count, 1)
          return (
            <line
              key={axis.key}
              x1={CENTER_X}
              y1={CENTER_Y}
              x2={target.x}
              y2={target.y}
              stroke="var(--color-line)"
              strokeWidth={0.8}
            />
          )
        })}

        {series.map((item) => {
          const color = colorOf(item)
          const points: PositionedPoint[] = []
          axes.forEach((axis, index) => {
            const value = item.values[axis.key]
            if (value === null || value === undefined) return
            const target = pointAt(index, count, Math.max(0, Math.min(100, value)) / 100)
            points.push({ index, x: target.x, y: target.y })
          })
          const complete = points.length === count && count > 0
          const segments = adjacentSegments(points)
          return (
            <g
              key={item.id}
              className="origin-center [transform-box:fill-box] animate-scale-in"
              style={{ color }}
            >
              {complete ? (
                <polygon
                  points={points
                    .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
                    .join(' ')}
                  fill={color}
                  fillOpacity={0.11}
                  stroke={color}
                  strokeWidth={1.8}
                  strokeDasharray={item.dashed ? '5 4' : undefined}
                  strokeLinejoin="round"
                />
              ) : (
                segments.map((segment) => (
                  <line
                    key={`${item.id}-${segment.key}`}
                    x1={segment.x1}
                    y1={segment.y1}
                    x2={segment.x2}
                    y2={segment.y2}
                    stroke={color}
                    strokeWidth={1.6}
                    strokeLinecap="round"
                    strokeDasharray={item.dashed ? '5 4' : undefined}
                  />
                ))
              )}
              {points.map((point) => (
                <circle
                  key={`${item.id}-vertex-${point.index}`}
                  cx={point.x}
                  cy={point.y}
                  r={hovered?.key === axes[point.index]?.key ? 5 : 3.5}
                  className="radar-point"
                  onPointerEnter={(e) =>
                    setTip({ key: axes[point.index]!.key, anchor: e.currentTarget })
                  }
                  onPointerLeave={() => setTip(null)}
                  fill={color}
                  stroke="var(--color-surface)"
                  strokeWidth={1.4}
                />
              ))}
            </g>
          )
        })}

        {axes.map((axis, index) => {
          const outer = pointAt(index, count, 1)
          const labelPoint = {
            x: CENTER_X + (outer.x - CENTER_X) * (LABEL_RADIUS / RADIUS),
            y: CENTER_Y + (outer.y - CENTER_Y) * (LABEL_RADIUS / RADIUS),
          }
          const anchor = labelAnchor(index, count)
          const value = primaryValues[axis.key] ?? null
          const missing = value === null
          return (
            <g
              key={`axis-${axis.key}`}
              className="radar-axis"
              onPointerEnter={(e) => setTip({ key: axis.key, anchor: e.currentTarget })}
              onPointerLeave={() => setTip(null)}
              onFocus={(e) => setTip({ key: axis.key, anchor: e.currentTarget })}
              onBlur={() => setTip(null)}
            >
              <text
                x={labelPoint.x}
                y={labelPoint.y - 2}
                textAnchor={anchor}
                dominantBaseline="middle"
                fontSize={12}
                fontWeight={500}
                fill={missing ? 'var(--color-ink-muted)' : 'var(--color-ink)'}
              >
                {axis.shortLabel}
              </text>
              <text
                x={labelPoint.x}
                y={labelPoint.y + 12}
                textAnchor={anchor}
                dominantBaseline="middle"
                fontSize={10}
                fill="var(--color-ink-muted)"
              >
                {missing ? '暂无法判断' : `${value}${valueSuffix}`}
              </text>

              {onSelect ? (
                <g
                  role="button"
                  tabIndex={0}
                  aria-label={
                    missing
                      ? `${axis.label}：暂无法判断，查看说明`
                      : `${axis.label}：${value}${valueSuffix}，查看详情与证据`
                  }
                  className="cursor-pointer"
                  onClick={() => onSelect(axis.key)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      onSelect(axis.key)
                    }
                  }}
                >
                  <circle cx={outer.x} cy={outer.y} r={16} fill="transparent" />
                  <circle cx={outer.x} cy={outer.y} r={2.5} fill="var(--color-line-strong)" />
                </g>
              ) : null}
            </g>
          )
        })}

        <circle cx={CENTER_X} cy={CENTER_Y} r={2} fill="var(--color-line-strong)" />
      </svg>

      {series.length > 0 ? (
        <figcaption className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-[11px] text-ink-muted">
          {series.map((item) => {
            const color = colorOf(item)
            return (
              <span key={item.id} className="inline-flex items-center gap-1.5">
                <span
                  className="h-2 w-4 rounded-full"
                  style={{
                    backgroundColor: item.dashed ? 'transparent' : color,
                    borderTop: item.dashed ? `2px dashed ${color}` : undefined,
                  }}
                  aria-hidden="true"
                />
                {item.label}
              </span>
            )
          })}
          <span>缺失维度不连线、不补 0</span>
        </figcaption>
      ) : null}
    </figure>
  )
}
