import { useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { Billboard } from '@react-three/drei'
import { Color, MathUtils, Vector3, type Group, type ShaderMaterial } from 'three'

const mistVertex = `
  varying vec2 skyUv;
  void main() {
    skyUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const mistFragment = `
  varying vec2 skyUv;
  uniform vec3 tint;
  uniform float density;
  uniform float phase;
  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float noise(vec2 p) {
    vec2 cell = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(cell), hash(cell + vec2(1,0)), u.x),
      mix(hash(cell + vec2(0,1)), hash(cell + vec2(1,1)), u.x), u.y);
  }
  void main() {
    vec2 p = (skyUv - .5) * 2.;
    vec2 q = p * vec2(1.05, 1.38);
    float n = .64 * noise(p * 3. + phase) + .36 * noise(p * 7.3 - phase);
    float ribbon = exp(-abs(q.y - .28 * sin(q.x * 3. + phase)) * (3.5 + 1.7 * n));
    float veil = exp(-dot(q, q) * (1.4 + 1.2 * n));
    float edge = 1. - smoothstep(.46, 1., length(p));
    vec3 color = mix(tint, vec3(1.0, .94, .97), .20 + .30 * n);
    gl_FragColor = vec4(color, edge * veil * (.27 + .73 * ribbon) * density);
    #include <colorspace_fragment>
  }
`

const dustVertex = `
  attribute float brightness;
  attribute float diameter;
  varying float grain;
  uniform float pixelRatio;
  void main() {
    vec4 point = modelViewMatrix * vec4(position, 1.0);
    grain = brightness;
    gl_PointSize = clamp(diameter * pixelRatio * (9.5 / max(1., -point.z)), 1., 14.);
    gl_Position = projectionMatrix * point;
  }
`

const dustFragment = `
  varying float grain;
  uniform vec3 tint;
  uniform float density;
  void main() {
    float radius = length(gl_PointCoord - vec2(.5)) * 2.;
    float dotFade = (1. - smoothstep(.12, 1., radius));
    gl_FragColor = vec4(mix(tint, vec3(1., .97, .96), grain * .51),
      dotFade * (.35 + grain * .65) * density);
    #include <colorspace_fragment>
  }
`

type DustShape = 'cloud' | 'orbit' | 'field'

function makeDust(shape: DustShape, seed: number, count: number) {
  const positions = new Float32Array(count * 3)
  const brightness = new Float32Array(count)
  const diameters = new Float32Array(count)
  let cursor = seed
  const random = () => {
    cursor = (Math.imul(cursor, 1664525) + 1013904223) >>> 0
    return cursor / 4294967296
  }
  for (let index = 0; index < count; index++) {
    const angle = random() * Math.PI * 2
    const distance = Math.sqrt(random())
    const trace = (random() - 0.5) * 0.32
    const base = index * 3
    if (shape === 'orbit') {
      const radius = (index % 3 === 0 ? 1.03 : 1.35) + trace
      positions[base] = Math.cos(angle) * radius
      positions[base + 1] = Math.sin(angle) * radius * 0.57 + trace
      positions[base + 2] = Math.sin(angle) * 0.61 + trace
    } else if (shape === 'field') {
      positions[base] = Math.cos(angle) * distance * 7
      positions[base + 1] = Math.sin(angle) * distance * 4
      positions[base + 2] = -1 - random() * 4
    } else {
      const radius = distance * (0.64 + random() * 0.36)
      positions[base] = Math.cos(angle) * radius * 1.08
      positions[base + 1] = Math.sin(angle + radius * 1.65) * radius * 0.57 + trace * 0.6
      positions[base + 2] = (random() - 0.5) * (0.35 + radius * 0.55)
    }
    brightness[index] = random()
    diameters[index] = random() < 0.12 ? 3.4 + random() * 3 : 1.2 + random() * 2.2
  }
  return { positions, brightness, diameters }
}

function Dust({
  shape,
  seed,
  count,
  color,
  density,
  materialRef,
}: {
  shape: DustShape
  seed: number
  count: number
  color: string
  density: number
  materialRef?: React.Ref<ShaderMaterial>
}) {
  const pixelRatio = useThree((state) => state.gl.getPixelRatio())
  const { positions, brightness, diameters } = useMemo(
    () => makeDust(shape, seed, count),
    [shape, seed, count],
  )
  const uniforms = useMemo(
    () => ({
      tint: { value: new Color(color) },
      density: { value: density },
      pixelRatio: { value: pixelRatio },
    }),
    [color, density, pixelRatio],
  )
  return (
    <points raycast={() => null}>
      <bufferGeometry>
        <bufferAttribute attach="attributes-position" args={[positions, 3]} />
        <bufferAttribute attach="attributes-brightness" args={[brightness, 1]} />
        <bufferAttribute attach="attributes-diameter" args={[diameters, 1]} />
      </bufferGeometry>
      <shaderMaterial
        ref={materialRef}
        uniforms={uniforms}
        vertexShader={dustVertex}
        fragmentShader={dustFragment}
        transparent
        depthWrite={false}
      />
    </points>
  )
}

function Mist({
  color,
  phase,
  density,
  size,
  offset,
  materialRef,
}: {
  color: string
  phase: number
  density: number
  size: [number, number]
  offset?: [number, number, number]
  materialRef?: React.Ref<ShaderMaterial>
}) {
  const uniforms = useMemo(
    () => ({
      tint: { value: new Color(color) },
      density: { value: density },
      phase: { value: phase },
    }),
    [color, density, phase],
  )
  return (
    <Billboard position={offset}>
      <mesh raycast={() => null}>
        <planeGeometry args={size} />
        <shaderMaterial
          ref={materialRef}
          uniforms={uniforms}
          vertexShader={mistVertex}
          fragmentShader={mistFragment}
          transparent
          depthWrite={false}
        />
      </mesh>
    </Billboard>
  )
}

export function NebulaCluster({
  tone,
  seed,
  rotation,
  bright,
  dim,
  satellite,
}: {
  tone: string
  seed: number
  rotation: number
  bright: boolean
  dim: boolean
  satellite: boolean
}) {
  const group = useRef<Group>(null)
  const cloud = useRef<ShaderMaterial>(null)
  const dust = useRef<ShaderMaterial>(null)
  const scale = useMemo(() => new Vector3(), [])
  const motion = useThree((state) => state.invalidate)
  useFrame((_, delta) => {
    if (!group.current || !cloud.current || !dust.current) return
    const target = (satellite ? 0.46 : 1) * (bright ? 1.17 : 1)
    const current = group.current.scale.x
    const step = MathUtils.damp(current, target, 10, delta)
    scale.setScalar(Math.abs(step - target) < 0.003 ? target : step)
    group.current.scale.copy(scale)
    const veil = cloud.current.uniforms.density
    const particles = dust.current.uniforms.density
    if (veil) veil.value = dim ? 0.22 : bright ? 0.82 : 0.64
    if (particles) particles.value = dim ? 0.25 : bright ? 0.97 : 0.72
    if (Math.abs(step - target) >= 0.003) motion()
  })
  return (
    <group ref={group} scale={satellite ? 0.46 : 1} rotation={[0.2, 0.18, rotation]}>
      <Mist
        color={tone}
        phase={seed * 0.008}
        density={0.64}
        size={[2.85, 2.28]}
        offset={[0, 0, -0.19]}
        materialRef={cloud}
      />
      <Dust
        shape="cloud"
        seed={seed}
        count={satellite ? 26 : 148}
        color={tone}
        density={0.72}
        materialRef={dust}
      />
    </group>
  )
}

export function NebulaSpace() {
  return (
    <>
      <Mist
        color="#cbaacb"
        phase={2.3}
        density={0.35}
        size={[14, 10]}
        offset={[0.15, -0.1, -4.3]}
      />
      <Mist
        color="#d5a2b8"
        phase={4.2}
        density={0.42}
        size={[9.5, 4.8]}
        offset={[-2.1, 0.8, -2.6]}
      />
      <Dust shape="field" seed={431} count={210} color="#c2a1b6" density={0.37} />
      <Mist color="#efd2dd" phase={1.0} density={0.55} size={[4.2, 3.45]} offset={[0, 0, -0.5]} />
      <group rotation={[0.25, 0.17, -0.26]}>
        <Dust shape="orbit" seed={291} count={150} color="#d4a7bd" density={0.78} />
      </group>
    </>
  )
}
