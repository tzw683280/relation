import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const frontend = 'http://localhost:5180'
const api = 'http://127.0.0.1:47654'
const bridge = 'http://127.0.0.1:47653'
const root = new URL('../../', import.meta.url)
const children = new Set()
let stopping = false

async function health(origin) {
  try {
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1500) })
    return response.ok ? (await response.json()).data : null
  } catch {
    return null
  }
}

function assertFree(port) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', () => reject(new Error(`端口 ${port} 已被占用，请先停止对应的开发服务。`)))
    server.listen(port, '127.0.0.1', () => server.close(resolve))
  })
}

function stop(exitCode) {
  if (stopping) return
  stopping = true
  process.exitCode = exitCode
  for (const child of children) {
    if (child.stdin) child.stdin.end()
    else child.kill()
  }
}

function start(label, args, directory, env, graceful = false) {
  const child = spawn(process.execPath, args, {
    cwd: new URL(directory, root),
    env: { ...process.env, ...env },
    stdio: [graceful ? 'pipe' : 'ignore', 'inherit', 'inherit'],
    windowsHide: true,
  })
  children.add(child)
  child.once('error', (error) => {
    console.error(`${label} 无法启动：${error.message}`)
    stop(1)
  })
  child.once('exit', (code) => {
    children.delete(child)
    if (!stopping) {
      console.error(`${label} 已退出（${code ?? 'signal'}）`)
      stop(code || 1)
    }
  })
}

async function waitFor(origin, ready) {
  for (let attempt = 0; attempt < 60 && !stopping; attempt++) {
    if (ready(await health(origin))) return
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  throw new Error(`服务未就绪：${origin}`)
}

process.once('SIGINT', () => stop(0))
process.once('SIGTERM', () => stop(0))

try {
  await Promise.all([assertFree(5180), assertFree(47654)])
  const existing = await health(bridge)
  const matchesBridge = (data) =>
    data?.engine === 'relation-wechat-engine' &&
    data.apiOrigin === api &&
    data.loopbackOnly === true
  if (existing && !matchesBridge(existing)) {
    throw new Error(
      '47653 上的助手未连接到当前本机 API，请从原启动方式停止该助手，再启动开发环境。',
    )
  }
  if (!existing) await assertFree(47653)

  const token = randomBytes(32).toString('hex')
  start(
    '本机 API',
    ['--import', 'tsx', 'src/index.ts'],
    'api/',
    {
      NODE_ENV: 'development',
      PORT: '47654',
      RELATION_LOCAL_MODE: 'true',
      RELATION_LOCAL_API_TOKEN: token,
      RELATION_SHUTDOWN_ON_STDIN_END: 'true',
      CORS_ORIGIN: `${frontend},${api}`,
    },
    true,
  )
  await waitFor(api, (data) => data?.service === 'relation-local-api' && data.db === 'up')

  if (!existing) {
    start('Node Bridge', ['bridge.mjs'], 'local-engine/', {
      RELATION_ENGINE_PORT: '47653',
      RELATION_CLOUD_API_URL: api,
      RELATION_ALLOWED_ORIGINS: frontend,
      RELATION_ENGINE_PYTHON: fileURLToPath(new URL('runtime/python/python.exe', root)),
    })
    await waitFor(bridge, matchesBridge)
  }

  start('Vite', ['node_modules/vite/bin/vite.js', '--mode', 'codex', '--strictPort'], 'web/', {
    VITE_API_BASE_URL: api,
    VITE_DEV_LOCAL_TOKEN: token,
  })
} catch (error) {
  if (!stopping) console.error(error.message)
  stop(1)
}
