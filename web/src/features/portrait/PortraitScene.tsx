import { useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentRef, RefObject } from 'react'
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import { OrbitControls, PerspectiveCamera } from '@react-three/drei'
import { Plane, QuadraticBezierCurve3, Vector3 } from 'three'

import { ContactAvatar } from '@/components/common/ContactAvatar'
import { nebulaStyles, type PortraitNode, type Position } from './portrait-data'
import { NebulaCluster, NebulaSpace } from './NebulaAtmosphere'

type OrbitControlsImpl = ComponentRef<typeof OrbitControls>

export interface PortraitEdge {
  id: string
  from: string
  to: string
  label: string
  evidence: string[]
}

export interface PortraitView {
  target: string | null
}

interface SceneProps {
  identity: { name: string; avatarUrl?: string | null; platform: string; group: boolean }
  nodes: PortraitNode[]
  edges: PortraitEdge[]
  positions: Record<string, Position>
  active: string | null
  hovered: string | null
  view: PortraitView | null
  pulse: string | null
  onHover: (id: string | null) => void
  onSelect: (id: string | null) => void
  onMove: (id: string, position: Position) => void
}

const startCamera: Position = [0, 0, 9.55]
const centerPosition: Position = [0, 0, 0]
const defaultStyle = { tone: '#ad8da7', angle: 0.16, seed: 229 }

function LinkMesh({
  edge,
  positions,
  highlight,
  onHover,
  onSelect,
}: {
  edge: PortraitEdge
  positions: SceneProps['positions']
  highlight: boolean
  onHover: SceneProps['onHover']
  onSelect: SceneProps['onSelect']
}) {
  const curve = useMemo(() => {
    const from = new Vector3(...(positions[edge.from] ?? centerPosition))
    const to = new Vector3(...(positions[edge.to] ?? centerPosition))
    const axis = to.clone().sub(from)
    const unit = axis.clone().normalize()
    const fullLength = axis.length()
    if (fullLength < 0.23) return null
    from.addScaledVector(unit, Math.min(0.47, fullLength * 0.27))
    to.addScaledVector(unit, -Math.min(0.47, fullLength * 0.27))
    const middle = from.clone().lerp(to, 0.5)
    const bend = Math.min(fullLength * 0.17, 0.68)
    middle.add(new Vector3(-unit.y * bend, unit.x * bend, 0.2))
    return new QuadraticBezierCurve3(from, middle, to)
  }, [edge.from, edge.to, positions])
  if (!curve) return null
  return (
    <group>
      <mesh raycast={() => null}>
        <tubeGeometry args={[curve, 22, highlight ? 0.018 : 0.009, 5, false]} />
        <meshBasicMaterial
          color={highlight ? '#987189' : '#b999ac'}
          transparent
          opacity={highlight ? 0.78 : 0.43}
          depthWrite={false}
        />
      </mesh>
      <mesh
        onPointerOver={(event) => {
          event.stopPropagation()
          onHover(edge.id)
        }}
        onPointerOut={() => onHover(null)}
        onClick={(event) => {
          event.stopPropagation()
          if (event.delta < 5) onSelect(edge.id)
        }}
      >
        <tubeGeometry args={[curve, 22, 0.07, 5, false]} />
        <meshBasicMaterial transparent opacity={0} depthWrite={false} />
      </mesh>
    </group>
  )
}

function SceneNode({
  node,
  position,
  bright,
  dim,
  pulse,
  onDragChange,
  onFocus,
  onHover,
  onMove,
  onSelect,
}: {
  node: PortraitNode
  position: Position
  bright: boolean
  dim: boolean
  pulse: boolean
  onDragChange: (dragging: boolean) => void
  onFocus: (point: Position) => void
  onHover: SceneProps['onHover']
  onMove: SceneProps['onMove']
  onSelect: SceneProps['onSelect']
}) {
  const camera = useThree((state) => state.camera)
  const gesture = useRef<{
    plane: Plane
    offset: Vector3
    x: number
    y: number
    moved: boolean
  } | null>(null)
  const stopDrag = (event: ThreeEvent<PointerEvent>, select: boolean) => {
    if (!gesture.current) return
    event.stopPropagation()
    const moved = gesture.current.moved
    gesture.current = null
    onDragChange(false)
    const target = event.target as Element
    target.releasePointerCapture(event.pointerId)
    if (!moved && select) onSelect(node.id)
  }
  const style = nebulaStyles[node.parent ?? node.id] ?? defaultStyle
  const size = node.parent ? 0.074 : 0.13
  return (
    <group position={position}>
      <NebulaCluster
        tone={style.tone}
        seed={style.seed + (node.parent ? node.id.length * 23 : 0)}
        rotation={style.angle}
        bright={bright}
        dim={dim}
        satellite={Boolean(node.parent)}
      />
      <mesh raycast={() => null} rotation={[0.2, 0.5, style.angle]} scale={bright ? 1.16 : 1}>
        <octahedronGeometry args={[size, 0]} />
        <meshBasicMaterial color={style.tone} transparent opacity={dim ? 0.4 : 0.92} />
      </mesh>
      {pulse ? (
        <mesh raycast={() => null} rotation={[0.25, 0.2, style.angle]}>
          <torusGeometry args={[node.parent ? 0.21 : 0.37, 0.012, 8, 48]} />
          <meshBasicMaterial color="#af7c9a" transparent opacity={0.68} depthWrite={false} />
        </mesh>
      ) : null}
      <mesh
        scale={node.parent ? [0.32, 0.26, 0.32] : [0.74, 0.53, 0.58]}
        onPointerOver={(event) => {
          event.stopPropagation()
          onHover(node.id)
        }}
        onPointerOut={() => {
          if (!gesture.current) onHover(null)
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.stopPropagation()
          const point = new Vector3(...position)
          const plane = new Plane().setFromNormalAndCoplanarPoint(
            camera.getWorldDirection(new Vector3()),
            point,
          )
          const start = event.ray.intersectPlane(plane, new Vector3())
          if (!start) return
          gesture.current = {
            plane,
            offset: point.sub(start),
            x: event.clientX,
            y: event.clientY,
            moved: false,
          }
          onDragChange(true)
          const target = event.target as Element
          target.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          const drag = gesture.current
          if (
            !drag ||
            (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5 && !drag.moved)
          )
            return
          event.stopPropagation()
          drag.moved = true
          const result = event.ray.intersectPlane(drag.plane, new Vector3())
          if (result) onMove(node.id, result.add(drag.offset).clampScalar(-5, 5).toArray())
        }}
        onPointerUp={(event) => stopDrag(event, true)}
        onPointerCancel={(event) => stopDrag(event, false)}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => {
          if (event.delta >= 5) return
          event.stopPropagation()
          onFocus(position)
        }}
      >
        <sphereGeometry args={[1, 18, 12]} />
        <meshBasicMaterial transparent opacity={0} depthWrite={false} />
      </mesh>
    </group>
  )
}

function relatedTo(edges: PortraitEdge[], emphasis: string | null): Set<string> {
  const related = new Set<string>(emphasis ? [emphasis] : [])
  for (const edge of edges) {
    if (edge.id === emphasis || edge.from === emphasis || edge.to === emphasis) {
      related.add(edge.id)
      related.add(edge.from)
      related.add(edge.to)
    }
  }
  return related
}

type LabelRect = { x: number; y: number; w: number; h: number }
function intersects(a: LabelRect, b: LabelRect) {
  return a.x < b.x + b.w + 6 && a.x + a.w + 6 > b.x && a.y < b.y + b.h + 6 && a.y + a.h + 6 > b.y
}

function ProjectLabels({
  layer,
  positions,
  emphasis,
}: {
  layer: RefObject<HTMLDivElement | null>
  positions: SceneProps['positions']
  emphasis: string | null
}) {
  const point = useMemo(() => new Vector3(), [])
  useFrame(({ camera, size }) => {
    if (!layer.current) return
    const labels = [...layer.current.querySelectorAll<HTMLElement>('[data-portrait-anchor]')]
    const prioritize = (id?: string) =>
      id === 'center' ? 0 : id === emphasis ? 1 : id?.includes('-') ? 3 : 2
    const occupied: LabelRect[] = []
    for (const label of labels.sort(
      (a, b) => prioritize(a.dataset.portraitAnchor) - prioritize(b.dataset.portraitAnchor),
    )) {
      const id = label.dataset.portraitAnchor ?? 'center'
      point.set(...(positions[id] ?? centerPosition))
      point.project(camera)
      const x = ((point.x + 1) * size.width) / 2
      const y = ((1 - point.y) * size.height) / 2
      const visible =
        point.z > -1 && point.z < 1 && x >= 0 && x <= size.width && y >= 0 && y <= size.height
      label.style.transform = `translate(${x}px,${y}px)`
      label.style.visibility = 'hidden'
      const text = label.firstElementChild as HTMLElement | null
      if (!visible || !text) continue
      const w = text.offsetWidth
      const h = text.offsetHeight
      if (id === 'center') {
        occupied.push({ x: x - w / 2, y: y - 56, w, h })
        label.style.visibility = 'visible'
        continue
      }
      const small = label.dataset.satellite === 'true'
      // Prefer below the cluster. Flip above or move sideways only if the projected labels touch.
      const candidates = [
        [0, small ? 11 : 26],
        [0, -h - 24],
        [14, -h / 2],
        [-14, -h / 2],
      ]
      for (const [dx = 0, dy = 0] of candidates) {
        const rect = { x: x - w / 2 + dx, y: y + dy, w, h }
        if (
          rect.x < 6 ||
          rect.x + w > size.width - 6 ||
          rect.y < 6 ||
          rect.y + h > size.height - 8 ||
          occupied.some((other) => intersects(rect, other))
        )
          continue
        occupied.push(rect)
        text.style.transform = `translate(${dx}px,${dy}px) translateX(-50%)`
        label.style.visibility = 'visible'
        break
      }
    }
  })
  return null
}

function SceneContents({
  layer,
  ...props
}: SceneProps & { layer: RefObject<HTMLDivElement | null> }) {
  const controls = useRef<OrbitControlsImpl>(null)
  const [nodeDragging, setNodeDragging] = useState(false)
  const { camera, invalidate } = useThree()
  const aspect = useThree((state) => state.size.width / Math.max(1, state.size.height))
  const fov = Math.min(68, Math.max(41, 47 / Math.max(0.65, aspect)))
  const appliedView = useRef<PortraitView | null>(null)
  useEffect(() => {
    const orbit = controls.current
    if (!props.view || props.view === appliedView.current || !orbit) return
    appliedView.current = props.view
    const target = props.view.target ? props.positions[props.view.target] : null
    if (target) {
      const point = new Vector3(...target)
      const offset = camera.position.clone().sub(orbit.target).setLength(6.6)
      camera.position.copy(point.clone().add(offset))
      orbit.target.copy(point)
    } else {
      camera.position.set(...startCamera)
      orbit.target.set(0, 0, 0)
    }
    orbit.update()
    invalidate()
  }, [camera, invalidate, props.positions, props.view])
  const focus = (position: Position) => {
    const orbit = controls.current
    if (!orbit) return
    const point = new Vector3(...position)
    const offset = camera.position.clone().sub(orbit.target).setLength(5.5)
    camera.position.copy(point.clone().add(offset))
    orbit.target.copy(point)
    orbit.update()
    invalidate()
  }
  const emphasis = props.hovered ?? props.active
  const related = relatedTo(props.edges, emphasis)
  const displayEdges = props.edges.filter(
    (edge) =>
      related.has(edge.id) ||
      (props.active &&
        (edge.id === props.active || edge.from === props.active || edge.to === props.active)),
  )
  return (
    <>
      <PerspectiveCamera makeDefault position={startCamera} fov={fov} />
      <fog attach="fog" args={['#f7edf2', 9.8, 21]} />
      <OrbitControls
        ref={controls}
        enabled={!nodeDragging}
        enableDamping
        minDistance={4.5}
        maxDistance={17}
      />
      <NebulaSpace />
      <mesh position={[0, 0, -0.09]} rotation={[0.35, 0.18, -0.23]} raycast={() => null}>
        <torusGeometry args={[1.1, 0.008, 8, 100]} />
        <meshBasicMaterial color="#bc94aa" transparent opacity={0.34} depthWrite={false} />
      </mesh>
      <ProjectLabels layer={layer} positions={props.positions} emphasis={emphasis} />
      {displayEdges.map((edge) => (
        <LinkMesh
          key={edge.id}
          edge={edge}
          positions={props.positions}
          highlight={related.has(edge.id)}
          onHover={props.onHover}
          onSelect={props.onSelect}
        />
      ))}
      {props.nodes.map((node) => (
        <SceneNode
          key={node.id}
          node={node}
          position={props.positions[node.id] ?? centerPosition}
          bright={related.has(node.id) || props.pulse === node.id}
          dim={Boolean(emphasis) && !related.has(node.id) && props.pulse !== node.id}
          pulse={props.pulse === node.id}
          onDragChange={setNodeDragging}
          onFocus={focus}
          onHover={props.onHover}
          onMove={props.onMove}
          onSelect={props.onSelect}
        />
      ))}
    </>
  )
}

export default function PortraitScene(props: SceneProps) {
  const layer = useRef<HTMLDivElement>(null)
  const emphasis = props.hovered ?? props.active
  const related = relatedTo(props.edges, emphasis)
  return (
    <div
      className="relative h-full overflow-hidden"
      style={{
        background:
          'radial-gradient(ellipse at 49% 52%, #fff9f2, transparent 49%), radial-gradient(ellipse at 82% 26%, #e5dbea, transparent 62%), linear-gradient(136deg, #f2dfe7, #faf1f2 53%, #ebdce9)',
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <Canvas
        camera={{ position: startCamera, fov: 40 }}
        dpr={[1, 1.5]}
        frameloop="demand"
        gl={{ alpha: true, antialias: true }}
        fallback={
          <p className="p-5 text-sm text-ink-muted">
            此环境无法初始化 WebGL，可从维度列表查看画像。
          </p>
        }
        onPointerMissed={(event) => {
          if (event.button === 0) props.onSelect(null)
        }}
        aria-label="可旋转、缩放和平移的 3D 人物画像"
      >
        <SceneContents {...props} layer={layer} />
      </Canvas>
      <div ref={layer} className="pointer-events-none absolute inset-0" aria-hidden="true">
        <div data-portrait-anchor="center" className="invisible absolute top-0 left-0 z-10">
          <div className="flex w-42 -translate-x-1/2 -translate-y-14 flex-col items-center gap-1.5 text-center">
            <div className="rounded-full border border-[#cda6b9]/75 bg-[#fff9f5] p-1.5 ring-8 ring-[#f6dfe9]/65 shadow-[0_7px_38px_#9f668731]">
              <ContactAvatar
                name={props.identity.name}
                avatarUrl={props.identity.avatarUrl}
                platform={props.identity.platform}
                size="2xl"
                isGroup={props.identity.group}
                className="[&>*:first-child]:size-23 sm:[&>*:first-child]:size-25"
              />
            </div>
            <span className="max-w-full truncate rounded-full bg-[#fff9f6]/92 px-2.5 text-base font-semibold tracking-tight text-ink">
              {props.identity.name}
            </span>
            <span className="rounded-full border border-[#ddc3cf]/85 bg-[#fff9f6] px-2 py-0.5 text-[10px] font-medium text-[#6e5262]">
              {props.identity.platform === 'qq'
                ? 'QQ'
                : props.identity.platform === 'wechat'
                  ? '微信'
                  : '本机联系人'}
            </span>
          </div>
        </div>
        {props.nodes.map((node) => (
          <div
            key={node.id}
            data-portrait-anchor={node.id}
            data-satellite={Boolean(node.parent)}
            className="invisible absolute top-0 left-0"
          >
            <span
              className={`block whitespace-nowrap rounded-full px-2 py-0.5 text-ink transition-colors ${node.parent ? 'bg-[#fdf4f8]/90 text-[10px]' : 'bg-[#fff9fa]/90 text-[12px] font-semibold'} ${emphasis && !related.has(node.id) ? 'opacity-60' : ''}`}
            >
              {node.parent
                ? (node.shortLabel ??
                  node.observation.slice(0, 12) + (node.observation.length > 12 ? '…' : ''))
                : node.title}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
