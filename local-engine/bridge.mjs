// Relation 本地微信读取引擎的受限桥（仅监听 127.0.0.1）。
//
// 安全模型：
//   * 云端只签发一次性配对码，浏览器把配对码交给本机助手完成绑定；
//   * 本机长期绑定信息只保存在 Windows Credential Manager，不返回给浏览器；
//   * 浏览器每次会话通过云端登录态换取短期本机会话，不持有长期令牌；
//   * 所有请求校验 Host / Origin，只接受本机或显式配置的生产来源；
//   * 子进程调用固定脚本 engine_cli.py，参数数组拼装，不经过 shell；
//   * 不写日志到磁盘，不记录聊天内容、配对码、会话令牌或 API Key。

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_SCRIPT = path.join(HERE, 'engine_cli.py')
const CACHE_SCRIPT = path.join(HERE, 'wechat_cache.py')
const QQ_PROBE_SCRIPT = path.join(HERE, 'connectors', 'qq_probe.py')
const QQ_READER_SCRIPT = path.join(HERE, 'connectors', 'qq_reader.py')
const PORT = Number(process.env.RELATION_ENGINE_PORT || 47653)
const HOST = '127.0.0.1'
const RUNTIME_PYTHON = path.join(HERE, '..', 'runtime', 'python', 'python.exe')
const PYTHON = process.env.RELATION_ENGINE_PYTHON || (existsSync(RUNTIME_PYTHON) ? RUNTIME_PYTHON : path.join(HERE, '.venv', 'Scripts', 'python.exe'))
const QQ_PYTHON = process.env.RELATION_QQ_PYTHON || PYTHON
const { version: ENGINE_VERSION } = JSON.parse(readFileSync(path.join(HERE, 'package.json'), 'utf8'))
const ENGINE_NAME = (process.env.RELATION_ENGINE_NAME || 'Windows 本地助手').slice(0, 80)

/** 云端 API 地址：开发默认本机 3000；生产可由安装器写入，或使用站点同源地址。 */
const CLOUD_API_OVERRIDE = process.env.RELATION_CLOUD_API_URL
  ? normalizeCloudApi(process.env.RELATION_CLOUD_API_URL)
  : null
const DEFAULT_CLOUD_API = 'http://localhost:3000'
const CLOUD_API_ORIGIN = CLOUD_API_OVERRIDE ? new URL(CLOUD_API_OVERRIDE).origin : null

/** Credential Manager 中的本机状态名称。 */
const ENGINE_ID_SECRET = 'Relation/assistant/id'
const PAIRING_SECRET = 'Relation/assistant/pairing'

/** 短期本机会话：只在内存中保存，进程退出即失效；云端解绑后最迟 15 分钟生效。 */
const SESSION_TTL_MS = 15 * 60 * 1000
const SESSION_HEADER = 'x-relation-session'
const sessions = new Map()

/**
 * 生产域名可通过 RELATION_ALLOWED_ORIGINS 显式追加（逗号分隔）。
 * 开发环境只接受 loopback 来源，且允许端口变化；端口变化不应让用户重新录入 Key。
 */
const EXTRA_ALLOWED_ORIGINS = new Set(
  (process.env.RELATION_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
)

function normalizeCloudApi(raw) {
  const parsed = new URL(raw)
  const loopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]' ||
    parsed.hostname === '::1'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('RELATION_CLOUD_API_URL 必须是 https 地址（开发环境允许本机 http）')
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('RELATION_CLOUD_API_URL 只填写站点 origin，不要包含 /api 等路径')
  }
  return parsed.toString().replace(/\/$/, '')
}

/**
 * 选择本次请求使用的云端 API：
 * 1. 显式配置优先；
 * 2. 生产站点与 API 同源时，直接使用已校验的页面 Origin；
 * 3. 开发环境回退到本机 3000。
 */
function cloudApiFor(origin) {
  if (CLOUD_API_OVERRIDE) return CLOUD_API_OVERRIDE
  if (origin) {
    try {
      const parsed = new URL(origin)
      if (parsed.protocol === 'https:') return parsed.origin
    } catch {
      // 已在 Origin 校验阶段拒绝非法来源。
    }
  }
  return DEFAULT_CLOUD_API
}

/**
 * 只允许本机来源或显式配置的生产来源。
 * loopback 允许任意端口：开发服务器换端口后仍可安全恢复。
 * 任意公网域名未经 RELATION_ALLOWED_ORIGINS 显式配置一律拒绝。
 */
function isAllowedOrigin(origin) {
  if (!origin) return true // 无 Origin 的请求来自本机命令行/健康检查
  if (EXTRA_ALLOWED_ORIGINS.has(origin)) return true
  if (CLOUD_API_ORIGIN && origin === CLOUD_API_ORIGIN) return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]'
    )
  } catch {
    return false
  }
}

function corsHeaders(origin) {
  return origin ? { 'access-control-allow-origin': origin, vary: 'origin' } : {}
}

/**
 * 允许代理的供应商固定地址。
 * 不接受调用方传入任意 URL，避免本地引擎被用作通用代理或 SSRF 跳板。
 */
const PROVIDER_BASES = {
  deepseek: 'https://api.deepseek.com',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  kimi: 'https://api.moonshot.cn/v1',
  bailian: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
}

const SESSION_RE = /^[A-Za-z0-9_@.:-]{1,200}$/
const WXID_RE = /^[A-Za-z0-9_-]{1,100}$/
const SECRET_RE = /^Relation\/[A-Za-z0-9/_.-]{1,80}$/
const PAIR_CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/i
const MAX_BODY = 8 * 1024

function json(res, status, payload, origin) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(origin ? { 'access-control-allow-origin': origin, vary: 'origin' } : {}),
  })
  res.end(body)
}

function fail(res, status, code, message, origin) {
  json(res, status, { ok: false, error: { code, message } }, origin)
}

function runEngine(args, timeoutMs = 120_000, input = null, script = ENGINE_SCRIPT, python = PYTHON) {
  return new Promise((resolve) => {
    const child = spawn(python, ['-B', script, ...args], {
      cwd: HERE,
      shell: false,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, code: 'ENGINE_TIMEOUT', message: '读取引擎响应超时' })
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk
      if (out.length > 32 * 1024 * 1024) child.kill()
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      err += chunk.slice(0, 4000)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, code: 'ENGINE_SPAWN_FAILED', message: `无法启动读取引擎：${error.message}` })
    })
    child.on('close', () => {
      clearTimeout(timer)
      const line = out.trim().split('\n').filter(Boolean).pop()
      if (!line) {
        resolve({
          ok: false,
          code: 'ENGINE_NO_OUTPUT',
          message: err.trim().slice(-300) || '读取引擎没有返回结果',
        })
        return
      }
      try {
        resolve({ ok: true, payload: JSON.parse(line) })
      } catch {
        resolve({ ok: false, code: 'ENGINE_BAD_OUTPUT', message: '读取引擎返回了无法解析的结果' })
      }
    })
    if (input !== null) {
      child.stdin.end(input)
    }
  })
}

let qqProbeInFlight = null

function runQqProbe() {
  qqProbeInFlight ??= runEngine([], 16_000, null, QQ_PROBE_SCRIPT).finally(() => { qqProbeInFlight = null })
  return qqProbeInFlight
}

function runQqReader(args, timeoutMs = 300_000) {
  return runEngine(args, timeoutMs, null, QQ_READER_SCRIPT, QQ_PYTHON)
}

/**
 * 微信解密缓存清理：异步执行，失败只记日志，不阻塞启动。
 * 只输出数量，不输出账号标识、完整目录或聊天内容。
 */
let cacheCleanupInFlight = null

function cleanupWechatCache() {
  cacheCleanupInFlight ??= runEngine(['cleanup'], 90_000, null, CACHE_SCRIPT, PYTHON)
    .then((result) => {
      if (!result.ok || result.payload?.ok === false) {
        console.warn('微信解密缓存清理失败（已忽略，不影响启动）')
        return
      }
      const deleted = Number(result.payload?.data?.deleted) || 0
      if (deleted > 0) console.log(`微信解密缓存清理完成：删除 ${deleted} 个过期目录`)
    })
    .catch(() => console.warn('微信解密缓存清理异常（已忽略）'))
    .finally(() => {
      cacheCleanupInFlight = null
    })
  return cacheCleanupInFlight
}

/** 仅允许不带 Origin 的本机调用，或来自 loopback 页面的调用。 */
function isLocalOrigin(origin) {
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]'
    )
  } catch {
    return false
  }
}

/**
 * 缓存清理的鉴权：
 * 1. 浏览器直连时使用短期本机会话；
 * 2. 本机 API 转发时没有会话，改用 Launcher 注入的本机访问令牌，
 *    并通过回环地址上的 /health 与 /api/v1/auth/me 校验。
 */
async function authorizeLocalCacheRequest(req, origin) {
  if (sessionOf(req)) return true
  const apiOrigin = CLOUD_API_ORIGIN || cloudApiFor(origin)
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(apiOrigin || '')) return false
  return verifyLocalQqRequest(req.headers.authorization, apiOrigin).catch(() => false)
}

/**
 * QQ 隐私保护：界面与日志都不需要完整 QQ 号、本地数据目录和密钥状态。
 * - 响应体裁剪：只保留功能必需字段（uin 用于会话/导入的账号隔离），其余技术字段不下发；
 * - 错误文本脱敏：去掉完整账号、本地路径与长数字，避免错误提示泄露隐私。
 */
const QQ_SENSITIVE_KEYS = new Set(['dataDir', 'dbDir', 'mediaDir', 'dbSize', 'walSize', 'keyCached', 'candidates'])

function stripQqSensitive(value) {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(stripQqSensitive)
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (QQ_SENSITIVE_KEYS.has(key)) continue
    out[key] = stripQqSensitive(item)
  }
  return out
}

function sanitizeQqMessage(text) {
  if (typeof text !== 'string' || !text) return text
  return text
    .replace(/qq:\d{5,20}:/g, 'qq:***:')
    .replace(/[A-Za-z]:\\[^\s"']+/g, '本地数据目录')
    .replace(/\b\d{5,20}\b/g, '***')
}

async function verifyLocalQqRequest(authorization, apiOrigin = CLOUD_API_ORIGIN) {
  if (!apiOrigin || typeof authorization !== 'string' ||
      !/^Bearer [A-Za-z0-9._-]{16,128}$/.test(authorization)) return false
  const options = { redirect: 'error', signal: AbortSignal.timeout(2500) }
  const health = await fetch(`${apiOrigin}/health`, options)
  if (!health.ok || (await health.json())?.data?.localMode !== true) return false
  const user = await fetch(`${apiOrigin}/api/v1/auth/me`, { ...options, headers: { authorization } })
  const valid = user.ok && (await user.json())?.ok === true
  if (!user.ok) await user.body?.cancel().catch(() => undefined)
  return valid
}

async function readSecret(name) {
  const result = await runEngine(['secret-get', '--name', name], 20_000)
  if (!result.ok) {
    throw bridgeError(result.code || 'SECRET_STORE_UNAVAILABLE', result.message || '无法读取本机凭据', 503)
  }
  if (result.payload?.ok === false) {
    const error = result.payload?.error
    throw bridgeError(
      error?.code || 'SECRET_STORE_UNAVAILABLE',
      error?.message || '无法读取本机凭据',
      503,
    )
  }
  const value = result.payload?.data?.value
  return typeof value === 'string' && value.length > 0 ? value : null
}

async function writeSecret(name, value) {
  const result = await runEngine(['secret-set', '--name', name], 20_000, `${value}\n`)
  if (!result.ok || result.payload?.ok === false) {
    const error = result.payload?.error
    throw bridgeError(
      error?.code || result.code || 'SECRET_STORE_UNAVAILABLE',
      error?.message || result.message || '无法写入本机凭据',
      503,
    )
  }
}

async function deleteSecret(name) {
  const result = await runEngine(['secret-delete', '--name', name], 20_000)
  if (!result.ok) {
    throw bridgeError(
      result.code || 'SECRET_STORE_UNAVAILABLE',
      result.message || '无法删除本机凭据',
      503,
    )
  }
  if (result.payload?.ok === false) {
    const error = result.payload?.error
    throw bridgeError(
      error?.code || 'SECRET_STORE_UNAVAILABLE',
      error?.message || '无法删除本机凭据',
      503,
    )
  }
}

function bridgeError(code, message, status = 400) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}

let engineIdCache = null

async function getEngineId() {
  if (engineIdCache) return engineIdCache
  const existing = await readSecret(ENGINE_ID_SECRET)
  if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) {
    engineIdCache = existing
    return existing
  }
  const next = randomUUID()
  await writeSecret(ENGINE_ID_SECRET, next)
  engineIdCache = next
  return next
}

let bindingCache

function parseBinding(raw) {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed.accountId === 'string' &&
      typeof parsed.email === 'string' &&
      typeof parsed.deviceId === 'string'
    ) {
      return {
        accountId: parsed.accountId,
        email: parsed.email,
        deviceId: parsed.deviceId,
        pairedAt: typeof parsed.pairedAt === 'string' ? parsed.pairedAt : null,
      }
    }
  } catch {
    // 损坏的本地绑定按未配对处理，不回退到任何明文。
  }
  return null
}

async function getBinding() {
  if (bindingCache !== undefined) return bindingCache
  const raw = await readSecret(PAIRING_SECRET)
  bindingCache = parseBinding(raw)
  return bindingCache
}

async function setBinding(binding) {
  await writeSecret(PAIRING_SECRET, JSON.stringify(binding))
  bindingCache = binding
}

async function clearBinding() {
  await deleteSecret(PAIRING_SECRET)
  bindingCache = null
}

function createSession(account) {
  const now = Date.now()
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token)
  }
  const token = randomBytes(24).toString('hex')
  const expiresAt = now + SESSION_TTL_MS
  sessions.set(token, {
    accountId: account.accountId,
    email: account.email,
    deviceId: account.deviceId,
    expiresAt,
  })
  return { token, expiresAt }
}

function sessionOf(req) {
  const token = req.headers[SESSION_HEADER]
  if (typeof token !== 'string' || !token) return null
  const session = sessions.get(token)
  if (!session) return null
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token)
    return null
  }
  return session
}

function requireSession(req, res, origin) {
  const session = sessionOf(req)
  if (!session) {
    fail(res, 401, 'SESSION_REQUIRED', '本机助手会话已失效，请在网页中重新连接', origin)
    return null
  }
  return session
}

async function callCloud(pathname, { method = 'POST', token, body, baseUrl = DEFAULT_CLOUD_API } = {}) {
  let response
  try {
    response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw bridgeError('CLOUD_UNREACHABLE', '无法连接 Relation 服务，请检查本机助手的 API 地址后重试', 503)
  }

  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok === false) {
    const error = payload?.error
    const status =
      response.status >= 400 && response.status < 500 ? response.status : 502
    throw bridgeError(
      error?.code || 'CLOUD_REQUEST_FAILED',
      error?.message || '云端请求失败，请重试',
      status,
    )
  }
  return payload?.data
}

/** 简单滑动窗口限流，避免本机接口被反复暴力尝试或打爆云端。 */
const limiter = {
  claim: { start: 0, count: 0 },
  attach: { start: 0, count: 0 },
}

function allowAttempt(kind, limit, windowMs = 60_000) {
  const entry = limiter[kind]
  const now = Date.now()
  if (now - entry.start > windowMs) {
    entry.start = now
    entry.count = 0
  }
  entry.count += 1
  return entry.count <= limit
}

function readBody(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function intParam(url, name, fallback, min, max) {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) return null
  return value
}

function validateSessionId(value) {
  return typeof value === 'string' && SESSION_RE.test(value)
}

const server = createServer(async (req, res) => {
  const origin = req.headers.origin
  const allowedOrigin = origin && isAllowedOrigin(origin) ? origin : undefined

  // 拒绝非本机来源的 Host，防止 DNS rebinding。
  const host = (req.headers.host || '').split(':')[0]
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
    fail(res, 403, 'FORBIDDEN_HOST', '只接受本机访问')
    return
  }

  // 跨站请求必须来自已授权的本机/生产来源；只拒绝本次访问，不清空任何凭据。
  if (origin && !allowedOrigin) {
    fail(res, 403, 'FORBIDDEN_ORIGIN', '当前页面来源未获授权；请确认本机助手安装时已配置生产站点来源')
    return
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...corsHeaders(allowedOrigin),
      'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'access-control-allow-headers': `authorization,content-type,${SESSION_HEADER}`,
      'access-control-max-age': '600',
    })
    res.end()
    return
  }

  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)

  if (url.pathname === '/health') {
    json(
      res,
      200,
      {
        ok: true,
        data: {
          status: 'ok',
          engine: 'relation-wechat-engine',
          version: ENGINE_VERSION,
          apiOrigin: CLOUD_API_ORIGIN,
          qqClientStatus: true,
          pid: process.pid,
          loopbackOnly: true,
        },
      },
      allowedOrigin,
    )
    return
  }

  try {
    /** 配对状态：只返回是否已配对与账号邮箱，不返回任何凭据。 */
    if (req.method === 'GET' && url.pathname === '/pair/status') {
      try {
        const binding = await getBinding()
        return json(
          res,
          200,
          {
            ok: true,
            data: {
              reachable: true,
              paired: Boolean(binding),
              accountEmail: binding?.email ?? null,
              engineVersion: ENGINE_VERSION,
              credentialStore: 'available',
            },
          },
          allowedOrigin,
        )
      } catch (error) {
        return json(
          res,
          200,
          {
            ok: true,
            data: {
              reachable: true,
              paired: false,
              accountEmail: null,
              engineVersion: ENGINE_VERSION,
              credentialStore: 'unavailable',
              error: error instanceof Error ? error.message : '本机凭据管理器不可用',
            },
          },
          allowedOrigin,
        )
      }
    }

    /**
     * 首次配对：浏览器提供云端一次性配对码与当前登录态。
     * 云端兑换成功后，本机把账号与设备绑定写入 Credential Manager，并返回短期会话。
     */
    if (req.method === 'POST' && url.pathname === '/pair/claim') {
      if (!allowAttempt('claim', 10)) {
        return fail(res, 429, 'RATE_LIMITED', '配对尝试过于频繁，请稍后再试', allowedOrigin)
      }
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        return fail(res, 400, 'VALIDATION', '配对请求格式不正确', allowedOrigin)
      }
      const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : ''
      const token = typeof body?.token === 'string' ? body.token : ''
      if (!PAIR_CODE_RE.test(code) || token.length < 20) {
        return fail(res, 400, 'VALIDATION', '配对码或登录态不完整', allowedOrigin)
      }

      const existing = await getBinding()
      if (existing) {
        return fail(
          res,
          409,
          'DEVICE_ALREADY_PAIRED',
          `本机助手已绑定 ${existing.email}，请先在原账号解除绑定后再配对`,
          allowedOrigin,
        )
      }

      const engineId = await getEngineId()
      const account = await callCloud('/api/v1/devices/pairing/redeem', {
        token,
        baseUrl: cloudApiFor(allowedOrigin),
        body: { code, engineId, name: ENGINE_NAME, platform: 'windows' },
      })
      if (!account?.deviceId || !account?.userId || typeof account?.email !== 'string') {
        return fail(res, 502, 'CLOUD_BAD_RESPONSE', '云端没有返回有效的设备信息', allowedOrigin)
      }

      const binding = {
        accountId: account.userId,
        email: account.email,
        deviceId: account.deviceId,
        pairedAt: typeof account.pairedAt === 'string' ? account.pairedAt : new Date().toISOString(),
      }
      await setBinding(binding)
      const session = createSession(binding)
      return json(
        res,
        200,
        {
          ok: true,
          data: {
            sessionToken: session.token,
            expiresAt: new Date(session.expiresAt).toISOString(),
            account: { id: binding.accountId, email: binding.email },
            deviceId: binding.deviceId,
          },
        },
        allowedOrigin,
      )
    }

    /**
     * 已有配对：浏览器用云端登录态换取短期本机会话。
     * 云端校验设备仍绑定到该账号；账号不一致时拒绝，避免多账号共用电脑时越界。
     */
    if (req.method === 'POST' && url.pathname === '/session/attach') {
      if (!allowAttempt('attach', 30)) {
        return fail(res, 429, 'RATE_LIMITED', '请求过于频繁，请稍后再试', allowedOrigin)
      }
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        return fail(res, 400, 'VALIDATION', '请求格式不正确', allowedOrigin)
      }
      const token = typeof body?.token === 'string' ? body.token : ''
      if (token.length < 20) {
        return fail(res, 400, 'VALIDATION', '缺少有效的云端登录态', allowedOrigin)
      }

      const binding = await getBinding()
      if (!binding) {
        return fail(res, 409, 'DEVICE_NOT_PAIRED', '本机助手尚未与当前账号配对', allowedOrigin)
      }

      try {
        const engineId = await getEngineId()
        const account = await callCloud('/api/v1/devices/verify', {
          token,
          baseUrl: cloudApiFor(allowedOrigin),
          body: { engineId },
        })
        if (account?.userId !== binding.accountId) {
          return fail(
            res,
            403,
            'ACCOUNT_MISMATCH',
            '当前登录账号与本机助手绑定的账号不一致，请切换账号或重新配对',
            allowedOrigin,
          )
        }
        const session = createSession(binding)
        return json(
          res,
          200,
          {
            ok: true,
            data: {
              sessionToken: session.token,
              expiresAt: new Date(session.expiresAt).toISOString(),
              account: { id: binding.accountId, email: binding.email },
              deviceId: binding.deviceId,
            },
          },
          allowedOrigin,
        )
      } catch (error) {
        // 设备记录已失效或是被重置：清掉本机绑定，让页面回到「待配对」，
        // 用户可以直接重新配对，而不是卡在「已连接但所有操作都失败」。
        if (error?.code === 'DEVICE_REVOKED' || error?.code === 'DEVICE_NOT_PAIRED') {
          await clearBinding().catch(() => undefined)
        }
        throw error
      }
    }

    /** 解绑：清除本机绑定并尽量通知云端吊销设备。 */
    if (req.method === 'POST' && url.pathname === '/pair/unbind') {
      if (!requireSession(req, res, allowedOrigin)) return
      let body = {}
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        body = {}
      }
      const token = typeof body?.token === 'string' ? body.token : ''
      const binding = await getBinding()
      let cloudRevoked = false
      if (binding && token.length >= 20) {
        try {
          await callCloud(`/api/v1/devices/${encodeURIComponent(binding.deviceId)}`, {
            method: 'DELETE',
            token,
            baseUrl: cloudApiFor(allowedOrigin),
          })
          cloudRevoked = true
        } catch {
          // 云端不可达时仍要允许本机解绑；云端记录会在下次校验失败时被视为失效。
        }
      }
      await clearBinding()
      sessions.clear()
      return json(res, 200, { ok: true, data: { success: true, cloudRevoked } }, allowedOrigin)
    }

    /** 以下接口都要求短期本机会话，不再接受长期令牌。 */
    if (req.method === 'GET' && url.pathname === '/pair/session') {
      const session = requireSession(req, res, allowedOrigin)
      if (!session) return
      return json(
        res,
        200,
        { ok: true, data: { account: { id: session.accountId, email: session.email } } },
        allowedOrigin,
      )
    }

    // 兼容旧客户端：旧的长期令牌头不再被接受。
    if (req.headers['x-relation-token']) {
      return fail(
        res,
        401,
        'LEGACY_TOKEN_DISABLED',
        '长期令牌已停用，请刷新 Relation 页面重新连接本机助手',
        allowedOrigin,
      )
    }

    /**
     * 模型请求代理：Key 只在本地引擎内读取并使用，不返回给浏览器。
     * 只允许固定供应商与固定端点，不接受任意 URL。
     */
    if (req.method === 'POST' && url.pathname === '/provider/invoke') {
      if (!requireSession(req, res, allowedOrigin)) return
      const raw = await readBody(req, 32 * 1024 * 1024)
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
      }
      const providerId = body?.providerId
      const endpoint = body?.endpoint
      const base = PROVIDER_BASES[providerId]
      if (!base) {
        return fail(res, 400, 'VALIDATION', '未知的模型供应商', allowedOrigin)
      }
      if (endpoint !== 'chat' && endpoint !== 'models') {
        return fail(res, 400, 'VALIDATION', '不支持的供应商端点', allowedOrigin)
      }
      if (endpoint === 'chat' && (!body?.payload || typeof body.payload !== 'object')) {
        return fail(res, 400, 'VALIDATION', '聊天请求体不合法', allowedOrigin)
      }

      const secret = await runEngine(
        ['secret-get', '--name', `Relation/provider/${providerId}`],
        20_000,
      )
      if (!secret.ok) {
        return fail(res, 502, secret.code || 'ENGINE_FAILED', secret.message || '读取凭据失败', allowedOrigin)
      }
      const apiKey = secret.payload?.data?.value
      if (!apiKey) {
        return fail(res, 409, 'NO_KEY', '该供应商尚未保存 API Key', allowedOrigin)
      }

      const target = endpoint === 'chat' ? `${base}/chat/completions` : `${base}/models`
      const controller = new AbortController()
      const onClose = () => controller.abort()
      req.on('close', onClose)
      try {
        const upstream = await fetch(target, {
          method: endpoint === 'chat' ? 'POST' : 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: endpoint === 'chat' ? JSON.stringify(body.payload) : undefined,
          signal: controller.signal,
        })
        const text = await upstream.text()
        return json(
          res,
          200,
          {
            ok: true,
            data: {
              status: upstream.status,
              contentType: upstream.headers.get('content-type'),
              body: text,
            },
          },
          allowedOrigin,
        )
      } catch {
        if (controller.signal.aborted) {
          return fail(res, 499, 'ABORTED', '请求已取消', allowedOrigin)
        }
        return fail(res, 502, 'PROVIDER_UNREACHABLE', '无法连接模型供应商', allowedOrigin)
      } finally {
        req.off('close', onClose)
      }
    }

    if (url.pathname.startsWith('/qq/')) {
      const apiOrigin = CLOUD_API_ORIGIN || cloudApiFor(origin)
      if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(apiOrigin || '') ||
          (origin && !isAllowedOrigin(origin))) {
        return fail(res, 403, 'QQ_LOCAL_ONLY', 'QQ 读取仅供本机 Relation 使用', allowedOrigin)
      }
      if (!await verifyLocalQqRequest(req.headers.authorization, apiOrigin).catch(() => false)) {
        return fail(res, 401, 'UNAUTHORIZED', '请通过 Relation 桌面启动器连接本机 API', allowedOrigin)
      }
      if (req.method === 'GET' && url.pathname === '/qq/status') {
        const result = await runQqReader(['status'], 120_000)
        if (!result.ok || result.payload?.ok !== true) {
          return fail(res, 502, 'QQ_STATUS_FAILED',
            sanitizeQqMessage(result.message || result.payload?.error) || '无法检查本机 QQ', allowedOrigin)
        }
        return json(res, 200, { ok: true, data: stripQqSensitive(result.payload) }, allowedOrigin)
      }
      if (req.method === 'GET' && url.pathname === '/qq/sessions') {
        const args = ['sessions']
        const account = url.searchParams.get('account')
        if (account && /^[1-9]\d{4,19}$/.test(account)) args.push('--account', account)
        const result = await runQqReader(args, 300_000)
        if (!result.ok) {
          return fail(res, 502, result.code || 'QQ_SESSIONS_FAILED',
            sanitizeQqMessage(result.message) || '无法读取 QQ 会话列表', allowedOrigin)
        }
        if (result.payload?.ok !== true) {
          return fail(res, 502, 'QQ_SESSIONS_FAILED',
            sanitizeQqMessage(result.payload?.error) || '无法读取 QQ 会话列表', allowedOrigin)
        }
        return json(res, 200, { ok: true, data: stripQqSensitive(result.payload) }, allowedOrigin)
      }
      if (req.method === 'POST' &&
          (url.pathname === '/qq/payload' || url.pathname === '/qq/read')) {
        let body = {}
        try {
          const raw = await readBody(req)
          body = raw ? JSON.parse(raw) : {}
        } catch {
          return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
        }
        const args = [url.pathname === '/qq/read' ? 'read' : 'payload']
        if (body?.kind !== undefined && !['private', 'group'].includes(body.kind)) {
          return fail(res, 400, 'VALIDATION', 'QQ 会话类型不正确', allowedOrigin)
        }
        if (typeof body?.kind === 'string') args.push('--kind', body.kind)
        if (typeof body?.chatId === 'string' && body.chatId) args.push('--chat', body.chatId)
        for (const [field, flag] of [['start', '--start'], ['end', '--end']]) {
          if (typeof body?.[field] === 'string' && body[field]) args.push(flag, body[field])
        }
        if (Number.isInteger(body?.afterTs)) args.push('--after-ts', String(body.afterTs))
        if ((typeof body?.afterId === 'string' && /^\d+$/.test(body.afterId)) ||
            Number.isInteger(body?.afterId)) {
          args.push('--after-id', String(body.afterId))
        }
        if (Number.isInteger(body?.limit)) args.push('--limit', String(body.limit))
        if (typeof body?.account === 'string' && /^[1-9]\d{4,19}$/.test(body.account)) {
          args.push('--account', body.account)
        }
        if (Array.isArray(body?.sessions) && body.sessions.length > 0) {
          const externalPattern = /^qq:\d{5,20}:(private|group):[\w-]{1,80}$/
          const cleaned = body.sessions.slice(0, 200).map((item) => {
            if (typeof item === 'string') return externalPattern.test(item) ? item : null
            if (!item || typeof item !== 'object') return null
            if (typeof item.externalId !== 'string' || !externalPattern.test(item.externalId)) return null
            const entry = { externalId: item.externalId }
            if (Number.isInteger(item.afterTs)) entry.afterTs = item.afterTs
            if (typeof item.afterId === 'string' && /^\d+$/.test(item.afterId)) entry.afterId = item.afterId
            else if (Number.isInteger(item.afterId)) entry.afterId = item.afterId
            return entry
          }).filter(Boolean)
          if (cleaned.length > 0) args.push('--sessions', JSON.stringify(cleaned))
        }
        const result = await runQqReader(args, 300_000)
        if (!result.ok) {
          return fail(res, 502, result.code || 'QQ_READ_FAILED',
            sanitizeQqMessage(result.message) || 'QQ 读取失败', allowedOrigin)
        }
        if (result.payload?.ok !== true) {
          return fail(res, 502, 'QQ_READ_FAILED',
            sanitizeQqMessage(result.payload?.error) || 'QQ 读取失败', allowedOrigin)
        }
        return json(res, 200, { ok: true, data: stripQqSensitive(result.payload) }, allowedOrigin)
      }
      if (req.method === 'POST' && url.pathname === '/qq/media') {
        let body = {}
        try {
          const raw = await readBody(req, 64 * 1024)
          body = raw ? JSON.parse(raw) : {}
        } catch {
          return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
        }
        const externalPattern = /^qq:\d{5,20}:(private|group):[\w-]{1,80}$/
        const sessions = Array.isArray(body?.sessions)
          ? body.sessions.filter((item) => typeof item === 'string' && externalPattern.test(item)).slice(0, 200)
          : []
        if (sessions.length === 0) {
          return fail(res, 400, 'VALIDATION', '请至少选择一个有效的会话', allowedOrigin)
        }
        const args = ['media', '--sessions', JSON.stringify(sessions)]
        if (typeof body?.account === 'string' && /^[1-9]\d{4,19}$/.test(body.account)) {
          args.push('--account', body.account)
        }
        for (const [field, flag] of [['start', '--start'], ['end', '--end']]) {
          if (typeof body?.[field] === 'string' && body[field]) args.push(flag, body[field])
        }
        if (Number.isInteger(body?.limit)) {
          args.push('--limit', String(Math.min(Math.max(body.limit, 1), 50000)))
        }
        const result = await runQqReader(args, 600_000)
        if (!result.ok) {
          return fail(res, 502, result.code || 'QQ_MEDIA_FAILED',
            sanitizeQqMessage(result.message) || 'QQ 媒体提取失败', allowedOrigin)
        }
        if (result.payload?.ok !== true) {
          return fail(res, 502, 'QQ_MEDIA_FAILED',
            sanitizeQqMessage(result.payload?.error) || 'QQ 媒体提取失败', allowedOrigin)
        }
        return json(res, 200, { ok: true, data: stripQqSensitive(result.payload) }, allowedOrigin)
      }
      return fail(res, 404, 'QQ_ROUTE', 'QQ 接口不存在', allowedOrigin)
    }

    if (req.method === 'GET' && url.pathname === '/engine/status') {
      if (!requireSession(req, res, allowedOrigin)) return
      const result = await runEngine(['status'], 30_000)
      return respond(res, result, allowedOrigin)
    }

    if (req.method === 'GET' && url.pathname === '/wechat/accounts') {
      if (!requireSession(req, res, allowedOrigin)) return
      const result = await runEngine(['accounts'], 60_000)
      return respond(res, result, allowedOrigin)
    }

    /** 清理本机微信解密缓存：仅本机来源，返回删除的目录数量，不返回路径。 */
    if (req.method === 'POST' && url.pathname === '/wechat/cache/purge') {
      if (!isLocalOrigin(origin)) {
        return fail(res, 403, 'LOCAL_ONLY', '缓存清理仅允许本机操作', allowedOrigin)
      }
      if (!await authorizeLocalCacheRequest(req, origin)) {
        return fail(res, 401, 'UNAUTHORIZED', '本机助手会话已失效，请重新连接', allowedOrigin)
      }
      let body = {}
      try {
        const raw = await readBody(req)
        body = raw ? JSON.parse(raw) : {}
      } catch {
        return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
      }
      const account = body?.account
      if (account !== undefined && account !== null &&
          !(typeof account === 'string' && WXID_RE.test(account))) {
        return fail(res, 400, 'VALIDATION', 'wxid 格式不正确', allowedOrigin)
      }
      const args = typeof account === 'string' && account
        ? ['purge', '--account', account]
        : ['purge-all']
      const result = await runEngine(args, 90_000, null, CACHE_SCRIPT, PYTHON)
      if (!result.ok || result.payload?.ok === false) {
        return fail(res, 502, 'CACHE_PURGE_FAILED', '清理本机微信解密缓存失败', allowedOrigin)
      }
      const deleted = Number(result.payload?.data?.deleted) || 0
      return json(res, 200, { ok: true, data: { deleted } }, allowedOrigin)
    }

    if (req.method === 'POST' && url.pathname === '/wechat/connect') {
      if (!requireSession(req, res, allowedOrigin)) return
      let body = {}
      try {
        const raw = await readBody(req)
        body = raw ? JSON.parse(raw) : {}
      } catch {
        return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
      }
      const wxid = body?.wxid
      if (wxid !== undefined && wxid !== null && !(typeof wxid === 'string' && WXID_RE.test(wxid))) {
        return fail(res, 400, 'VALIDATION', 'wxid 格式不正确', allowedOrigin)
      }
      const args = []
      if (typeof wxid === 'string') args.push('--wxid', wxid)
      args.push('connect')
      if (body?.force === true) args.push('--force')
      const result = await runEngine(args, 300_000)
      return respond(res, result, allowedOrigin)
    }

    if (req.method === 'GET' && url.pathname === '/wechat/sessions') {
      if (!requireSession(req, res, allowedOrigin)) return
      const wxid = url.searchParams.get('wxid')
      if (wxid && !WXID_RE.test(wxid)) {
        return fail(res, 400, 'VALIDATION', 'wxid 格式不正确', allowedOrigin)
      }
      const args = []
      if (wxid) args.push('--wxid', wxid)
      args.push('sessions')
      const result = await runEngine(args, 120_000)
      return respond(res, result, allowedOrigin)
    }

    if (req.method === 'GET' && url.pathname === '/wechat/messages') {
      if (!requireSession(req, res, allowedOrigin)) return
      const session = url.searchParams.get('session')
      if (!validateSessionId(session)) {
        return fail(res, 400, 'VALIDATION', 'session 参数缺失或格式不正确', allowedOrigin)
      }
      const wxid = url.searchParams.get('wxid')
      if (wxid && !WXID_RE.test(wxid)) {
        return fail(res, 400, 'VALIDATION', 'wxid 格式不正确', allowedOrigin)
      }
      const limit = intParam(url, 'limit', 100, 1, 1000)
      const offset = intParam(url, 'offset', 0, 0, 5_000_000)
      const start = intParam(url, 'start', null, 0, 4_000_000_000)
      const end = intParam(url, 'end', null, 0, 4_000_000_000)
      if (limit === null || offset === null) {
        return fail(res, 400, 'VALIDATION', '分页参数超出范围', allowedOrigin)
      }
      if (start !== null && end !== null && start > end) {
        return fail(res, 400, 'VALIDATION', '起始时间不能晚于结束时间', allowedOrigin)
      }
      const args = []
      if (wxid) args.push('--wxid', wxid)
      args.push('messages', '--session', session, '--limit', String(limit), '--offset', String(offset))
      if (start !== null) args.push('--start', String(start))
      if (end !== null) args.push('--end', String(end))
      const result = await runEngine(args, 180_000)
      return respond(res, result, allowedOrigin)
    }

    /** 提取图片与表情：只写本机媒体目录并返回逐消息关联，不返回绝对路径。 */
    if (req.method === 'POST' && url.pathname === '/wechat/media') {
      if (!requireSession(req, res, allowedOrigin)) return
      let body = {}
      try {
        const raw = await readBody(req)
        body = raw ? JSON.parse(raw) : {}
      } catch {
        return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
      }
      const session = body?.session
      if (!validateSessionId(session)) {
        return fail(res, 400, 'VALIDATION', 'session 参数缺失或格式不正确', allowedOrigin)
      }
      const wxid = body?.wxid
      if (wxid !== undefined && wxid !== null && !(typeof wxid === 'string' && WXID_RE.test(wxid))) {
        return fail(res, 400, 'VALIDATION', 'wxid 格式不正确', allowedOrigin)
      }
      const args = []
      if (typeof wxid === 'string' && wxid) args.push('--wxid', wxid)
      args.push('media', '--session', session)
      for (const [field, flag, limit] of [
        ['start', '--start', 4_000_000_000],
        ['end', '--end', 4_000_000_000],
        ['maxItems', '--max-items', 20_000],
      ]) {
        const value = body?.[field]
        if (value === undefined || value === null) continue
        if (!Number.isInteger(value) || value < 0 || value > limit) {
          return fail(res, 400, 'VALIDATION', `${field} 参数超出范围`, allowedOrigin)
        }
        args.push(flag, String(value))
      }
      if (body?.noKeyScan === true) args.push('--no-key-scan')
      const result = await runEngine(args, 600_000)
      if (result.ok && result.payload?.data && typeof result.payload.data === 'object') {
        delete result.payload.data.mediaDir
      }
      return respond(res, result, allowedOrigin)
    }

    // 只返回是否存在，不返回 Key 内容；供配置状态检测使用。
    const presenceMatch = url.pathname.match(/^\/secrets\/(.+)\/presence$/)
    if (presenceMatch && req.method === 'GET') {
      if (!requireSession(req, res, allowedOrigin)) return
      const name = decodeURIComponent(presenceMatch[1])
      if (!SECRET_RE.test(name)) {
        return fail(res, 400, 'VALIDATION', '凭据名称不合法', allowedOrigin)
      }
      const result = await runEngine(['secret-get', '--name', name], 20_000)
      if (!result.ok) {
        return respond(res, result, allowedOrigin)
      }
      return json(
        res,
        200,
        { ok: true, data: { present: Boolean(result.payload?.data?.value) } },
        allowedOrigin,
      )
    }

    /**
     * 写入后的等值校验：Key 只在本机进程内比较，不返回给调用方。
     * 浏览器用它在保存后确认确实写入了 Credential Manager。
     */
    const verifyMatch = url.pathname.match(/^\/secrets\/(.+)\/verify$/)
    if (verifyMatch && req.method === 'POST') {
      if (!requireSession(req, res, allowedOrigin)) return
      const name = decodeURIComponent(verifyMatch[1])
      if (!SECRET_RE.test(name)) {
        return fail(res, 400, 'VALIDATION', '凭据名称不合法', allowedOrigin)
      }
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
      }
      const value = body?.value
      if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
        return fail(res, 400, 'VALIDATION', '密钥内容不合法', allowedOrigin)
      }
      const result = await runEngine(['secret-get', '--name', name], 20_000)
      if (!result.ok) {
        return respond(res, result, allowedOrigin)
      }
      const stored = result.payload?.data?.value
      return json(
        res,
        200,
        { ok: true, data: { matches: typeof stored === 'string' && stored === value } },
        allowedOrigin,
      )
    }

    // 设备级凭据：读写 Windows Credential Manager，密钥不经过任何服务器。
    const secretMatch = url.pathname.match(/^\/secrets\/(.+)$/)
    if (secretMatch) {
      if (!requireSession(req, res, allowedOrigin)) return
      const name = decodeURIComponent(secretMatch[1])
      if (!SECRET_RE.test(name)) {
        return fail(res, 400, 'VALIDATION', '凭据名称不合法（需形如 Relation/provider/deepseek）', allowedOrigin)
      }
      if (req.method === 'GET') {
        // 明文读取对浏览器关闭：存在性用 presence，模型请求走 /provider/invoke。
        return fail(
          res,
          403,
          'SECRET_READ_DISABLED',
          '出于安全考虑，页面不能读取明文 API Key',
          allowedOrigin,
        )
      }
      if (req.method === 'PUT') {
        let body
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return fail(res, 400, 'VALIDATION', '请求体格式不正确', allowedOrigin)
        }
        const value = body?.value
        if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
          return fail(res, 400, 'VALIDATION', '密钥内容不合法', allowedOrigin)
        }
        const result = await runEngine(['secret-set', '--name', name], 20_000, `${value}\n`)
        return respond(res, result, allowedOrigin)
      }
      if (req.method === 'DELETE') {
        const result = await runEngine(['secret-delete', '--name', name], 20_000)
        return respond(res, result, allowedOrigin)
      }
      return fail(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法', allowedOrigin)
    }

    return fail(res, 404, 'NOT_FOUND', '接口不存在', allowedOrigin)
  } catch (error) {
    const status = typeof error?.status === 'number' ? error.status : 500
    const code = typeof error?.code === 'string' ? error.code : 'BRIDGE_ERROR'
    return fail(res, status, code, error?.message || '本地桥异常', allowedOrigin)
  }
})

function respond(res, result, origin) {
  if (!result.ok) {
    return fail(res, 502, result.code || 'ENGINE_FAILED', result.message || '读取引擎失败', origin)
  }
  const payload = result.payload
  if (payload?.ok === false) {
    const code = payload.error?.code || 'ENGINE_FAILED'
    const status = code === 'VALIDATION' ? 400 : code === 'NOT_CONNECTED' ? 409 : 502
    return json(res, status, payload, origin)
  }
  return json(res, 200, payload, origin)
}

async function existingInstanceAlive() {
  try {
    const response = await fetch(`http://${HOST}:${PORT}/health`, {
      signal: AbortSignal.timeout(2_000),
    })
    const payload = await response.json()
    return payload?.data?.engine === 'relation-wechat-engine'
  } catch {
    return false
  }
}

server.on('error', async (error) => {
  if (error.code === 'EADDRINUSE') {
    if (await existingInstanceAlive()) {
      // 单实例：已有引擎在运行，不再启动第二个，避免端口/凭据操作冲突。
      console.log(`Relation 本地引擎已在运行（端口 ${PORT}），本次启动自动退出。`)
      process.exit(0)
    }
    console.error(`端口 ${PORT} 被其他程序占用，无法启动本地引擎。`)
    process.exit(1)
  }
  console.error(`本地引擎启动失败：${error.message}`)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  console.log(`Relation 本地读取引擎桥已启动：http://${HOST}:${PORT}`)
  console.log(
    `云端地址：${CLOUD_API_OVERRIDE || '同源（生产）或 http://localhost:3000（开发）'}`,
  )
  console.log('请在 Relation 网页中完成本机助手配对；端口不要暴露到局域网。')
  // 启动时异步清理过期缓存；失败只记日志，不影响服务可用性。
  void cleanupWechatCache()
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3_000).unref()
  })
}
