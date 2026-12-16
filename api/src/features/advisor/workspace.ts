import { matchesConversation, matchesMessage } from '../conversations/identity.js'
import { createHash, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { userIdOf, type AppEnv } from '../../lib/auth.js'
import { decryptJson, encryptJson } from '../../lib/data-crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

const category = z.enum(['background', 'need', 'attitude', 'communication', 'recent'])
const certainty = z.enum(['user_fact', 'user_feeling', 'self_report', 'report_fact', 'inference', 'advice'])
const text = (max: number) => z.string().trim().min(1).max(max)
const change = z.object({
  operation: z.enum(['add', 'supplement', 'changed', 'refuted', 'conflict', 'continued']).default('add'),
  target: z.uuid().nullish(),
})
const proposal = change.extend({
  category: z.enum(['need', 'recent', 'attitude', 'communication']),
  kind: z.enum(['self_report', 'user_feeling', 'inference']), quote: text(600), text: text(400),
})
const source = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('report'), reportId: z.uuid() }),
  z.object({ kind: z.literal('upload'), title: text(240), format: z.enum(['json', 'text']), content: text(512_000) }),
  z.object({ kind: z.literal('current') }),
])
const action = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('merge'), source, fingerprint: text(64), brief: text(1200),
    findings: z.array(change.extend({ category, text: text(400), reference: z.number().int().nonnegative(),
      certainty: z.enum(['report_fact', 'inference']) })).min(1).max(24) }),
  z.object({ kind: z.literal('newChat') }),
  z.object({ kind: z.literal('openChat'), chatId: z.uuid() }),
  z.object({ kind: z.literal('turn'), chatId: z.uuid(), id: z.uuid(), question: text(4000), answer: text(12_000),
    proposals: z.array(proposal).max(4), recap: z.string().trim().max(1600).optional(),
    digest: text(800).optional() }),
  z.object({ kind: z.literal('feedback'), id: z.uuid(), turnId: z.uuid(), helpful: z.boolean(), note: z.string().trim().max(1000) }),
  z.object({ kind: z.literal('memory'), id: z.uuid().optional(), category, certainty: z.enum(['user_fact', 'user_feeling', 'inference']), text: text(600) }),
  z.object({ kind: z.literal('delete'), id: z.uuid() }),
  z.object({ kind: z.literal('clear') }),
])
const mutation = z.object({ contactId: z.uuid(), revision: z.uuid().nullable(), action })

type Memory = {
  id: string; category: z.infer<typeof category>; certainty: z.infer<typeof certainty>; text: string
  source: 'report' | 'user' | 'advisor'; at: number
  status?: 'current' | 'changed' | 'refuted' | 'conflict'
  operation?: z.infer<typeof change>['operation']
  previousId?: string; reportTitle?: string; updatedAt?: number; feedbackTurnId?: string
}
type Chat = { id: string; role: 'user' | 'assistant'; text: string; at: number; turnId: string; feedback?: { helpful: boolean; note: string } }
type Report = { id: string | null; title: string; origin: 'saved' | 'upload'; brief: string; period?: string }
type Conversation = { chatId: string; messages: Chat[]; recap: string; contextAfter: number; recapThrough?: number }
type Workspace = Conversation & {
  contactId: string; revision: string | null; report: Report | null; entries: Memory[]
  otherChats: Conversation[]; uploadMaterial?: Material[]; initializedAt?: number
  digest?: string; turnsSinceDigest?: number
}
type Material = { text: string; fact: boolean; refs?: string[] }

function newWorkspace(contactId: string, chatId: string): Workspace {
  return { contactId, chatId, revision: null, report: null, entries: [], messages: [], recap: '', contextAfter: 0, otherChats: [] }
}

function workspaceId(userId: string, contactId: string) {
  const hex = createHash('sha256').update(`relation-advisor-workspace:${userId}:${contactId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const short = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : ''

function makeMemory(category: Memory['category'], certainty: Memory['certainty'], text: string, source: Memory['source']): Memory {
  return { id: randomUUID(), category, certainty, text, source, at: Date.now() }
}

function prepareReport(report: Report, content: unknown, contactId: string) {
  let input = record(content)
  for (let depth = 0; depth < 4; depth++) {
    if ([record(input.scope).contactId, input.contactId, input.contact_id].some((id) => id != null && id !== contactId))
      throw new AppError(errorCodes.validation, '报告中的联系人与当前联系人不一致。', 400)
    if (input.sections || input.overview || input.summary) break
    const nested = input.content ?? input.report ?? input.analysis
    if (typeof nested === 'string') {
      try { input = record(JSON.parse(nested)) } catch { break }
    } else if (nested && typeof nested === 'object') input = record(nested)
    else break
  }
  const scope = record(input.scope)
  const sections = Array.isArray(input.sections) ? input.sections :
    Object.entries(record(input.sections)).map(([key, value]) =>
      Array.isArray(value) ? { key, claims: value } : { key, ...record(value) })
  const dates = [scope.firstAt, scope.lastAt].map((value) => {
    if (typeof value !== 'number' || value <= 0) return ''
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('zh-CN')
  })
  if (dates.every(Boolean)) report.period = dates.join(' 至 ')
  const material: Material[] = []
  const overview = short(input.overview, 2000) || short(input.summary, 2000)
  if (overview) material.push({ text: overview, fact: false })
  for (const section of sections) {
    const value = record(section)
    const claims = value.claims ?? value.conclusions ?? value.items ?? [value.summary]
    if (!Array.isArray(claims)) continue
    const heading = short(value.title ?? value.key, 60)
    for (const item of claims) {
      const claim = record(item)
      const line = short(typeof item === 'string' ? item : claim.conclusion ?? claim.text ?? claim.claim, 600)
      if (!line || String(claim.id ?? '').endsWith('-insufficient')) continue
      const refs = report.origin === 'saved' && Array.isArray(claim.evidence)
        ? claim.evidence.map(e => record(e).messageId).filter((id): id is string => z.uuid().safeParse(id).success) : []
      const fact = claim.judgement === 'fact' && refs.length > 0
      const detail = short(claim.note, 300)
      const prefix = fact ? '' : claim.judgement === 'inference' ? '推断 · ' : '尚不确定 · '
      material.push({ text: prefix + (heading ? heading + ' · ' : '') + line + (detail ? '（' + detail + '）' : ''), fact, refs })
    }
  }
  const limitations = Array.isArray(input.limitations)
    ? input.limitations.slice(0, 3).map((item) => short(item, 120)).filter(Boolean).join('；') : ''
  if (!material.length) throw new AppError(errorCodes.validation, '这份报告缺少可用的摘要和分区结论，请选择其他已完成报告。原记忆已保留。', 400)
  if (limitations) material.push({ text: `报告局限：${limitations}`, fact: false })
  return { report, material, conversationId: scope.conversationId }
}

function prepareUpload(title: string, format: 'json' | 'text', content: string, contactId: string) {
  const report: Report = { id: null, title, origin: 'upload', brief: '' }
  if (format === 'json') {
    let data: unknown
    try { data = JSON.parse(content) } catch { throw new AppError(errorCodes.validation, '报告 JSON 无法解析。', 400) }
    const input = record(data)
    const body = record(input.content ?? input)
    if (!body.sections && !body.report && !body.analysis && !body.overview && !body.summary)
      throw new AppError(errorCodes.validation, '请选择关系报告 JSON，或上传 TXT、Markdown 报告。', 400)
    return prepareReport(report, input, contactId)
  }
  const blocks = content.replace(/^\uFEFF/, '').split(/\r?\n\s*\r?\n|\r?\n(?=#{1,6}\s)/)
    .map((block) => block.trim()).filter(Boolean)
  return {
    report,
    material: blocks.flatMap((block) => (block.match(/[\s\S]{1,800}/gu) ?? []).map((line) => ({ text: line, fact: false }))),
  }
}

function addMemory(state: Workspace, entry: Memory) {
  if (!state.entries.some((item) => isCurrent(item) && item.category === entry.category && item.text === entry.text)) state.entries.push(entry)
}

function isCurrent(entry: Memory) {
  return !entry.status || entry.status === 'current' || entry.status === 'conflict'
}

// Preserve superseded observations for review. A model cannot revoke user confirmations.
function reconcile(state: Workspace, next: Memory, update: z.infer<typeof change>) {
  const previous = update.target ? state.entries.find((item) => item.id === update.target && isCurrent(item)) : undefined
  if (update.operation !== 'add' && !previous) return false
  if (update.operation === 'add' && update.target) return false
  const duplicate = state.entries.find((item) => isCurrent(item) && item.category === next.category && item.text === next.text)
  if (previous && previous.category !== next.category) return false
  if (duplicate && previous === duplicate && update.operation !== 'conflict') return true
  if (previous && update.operation === 'continued') {
    previous.updatedAt = Date.now()
    previous.operation = 'continued'
    return true
  }
  if (previous && ['changed', 'refuted', 'conflict'].includes(update.operation)) {
    if (duplicate === previous) return false
    const protectedEntry = previous.source === 'user' || previous.certainty === 'user_fact' ||
      (next.source === 'report' && previous.source !== 'report') ||
      (next.certainty === 'inference' && previous.certainty !== 'inference')
    const conflict = protectedEntry || update.operation === 'conflict'
    if (!protectedEntry) {
      previous.status = conflict ? 'conflict' : update.operation === 'refuted' ? 'refuted' : 'changed'
      previous.updatedAt = next.at
    }
    if (conflict) {
      next.status = 'conflict'
      next.operation = 'conflict'
    }
  }
  next.operation ??= update.operation
  next.previousId = previous?.id
  if (!duplicate) state.entries.push(next)
  return true
}

async function reportMaterial(userId: string, state: Workspace, input: z.infer<typeof source>) {
  const contactId = state.contactId
  let prepared: { report: Report; material: Material[] }
  if (input.kind === 'upload') {
    prepared = prepareUpload(input.title, input.format, input.content, contactId)
  } else if (input.kind === 'current' && state.report?.origin === 'upload') {
    const material = state.uploadMaterial ?? state.entries.filter((entry) => entry.source === 'report' && isCurrent(entry))
      .map((entry) => ({ text: entry.text, fact: entry.certainty === 'report_fact' }))
    prepared = { report: state.report, material }
  } else {
    const reportId = input.kind === 'report' ? input.reportId : state.report?.id
    if (!reportId) throw new AppError(errorCodes.validation, '请选择有效报告。', 400)
    const { rows: [found] } = await pool.query<{ title: string; content: unknown; conversation_id: string | null }>(
      "SELECT title, content, conversation_id FROM relationship_reports WHERE id=$1 AND user_id=$2 AND contact_id=$3 AND status='completed'",
      [reportId, userId, contactId],
    )
    if (!found) throw new AppError(errorCodes.notFound, '该联系人没有这份已完成的报告。', 404)
    const saved = prepareReport({ id: reportId, title: found.title, origin: 'saved', brief: '' }, decryptJson(found.content), contactId)
    if (saved.conversationId && found.conversation_id && saved.conversationId !== found.conversation_id)
      throw new AppError(errorCodes.validation, '报告会话归属待核对，原记忆已保留。', 400)
    const refs = [...new Set(saved.material.flatMap(item => item.refs ?? []))]
    if (refs.length) {
      // Only verify source metadata here. The advisor never needs message bodies.
      const result = await pool.query(
        `SELECT m.id, m.external_id, m.metadata->>'accountUin' AS account, m.metadata->>'chatId' AS peer,
                m.metadata->>'sessionId' AS session, v.id AS conversation_id, v.kind, v.external_id AS key, ct.source, ct.external_id AS owner_key
         FROM messages m JOIN conversations v ON v.user_id=m.user_id AND v.id=m.conversation_id
         JOIN contacts ct ON ct.user_id=v.user_id AND ct.id=v.contact_id
         WHERE m.user_id=$1 AND m.id=ANY($2::uuid[]) AND ct.id=$3`, [userId, refs, contactId])
      const expected = found.conversation_id ?? saved.conversationId
      const valid = new Set(result.rows.filter(r => (!expected || expected === r.conversation_id) && matchesConversation(r.source,r.owner_key,r.key,r.kind) &&
        matchesMessage(r.source,r.key,r.external_id,{ accountUin:r.account, chatId:r.peer, sessionId:r.session })).map(r => r.id))
      if (result.rows.length !== refs.length || valid.size !== refs.length) {
        const other = await pool.query('SELECT 1 FROM messages WHERE user_id=$1 AND id=ANY($2::uuid[]) LIMIT 1',
          [userId, refs.filter(id => !valid.has(id))])
        if (other.rows.length) throw new AppError(errorCodes.validation, '报告含有与当前联系人不匹配的证据，请核对来源。原记忆已保留。', 400)
        for (const entry of saved.material) {
          if (entry.refs?.some(id => !valid.has(id))) {
            entry.fact = false
            entry.text = '原始证据待核对 · ' + entry.text
          }
        }
      }
    }
    prepared = saved
  }
  if (!prepared.material.length) throw new AppError(errorCodes.validation, '缺少报告内容，请重新上传。', 400)
  prepared.material = prepared.material.map(({text, fact}) => ({text, fact}))
  const fingerprint = createHash('sha256').update(JSON.stringify([userId, contactId, state.revision, prepared.report.id, prepared.report.title, prepared.report.period, prepared.material])).digest('hex')
  return { ...prepared, fingerprint }
}

export const advisorWorkspaceRoutes = new Hono<AppEnv>()

async function load(userId: string, contactId: string) {
  const owned = await pool.query('SELECT id, display_name, source FROM contacts WHERE user_id = $1 AND id = $2', [userId, contactId])
  if (!owned.rows.length) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
  const id = workspaceId(userId, contactId)
  const { rows: [row] } = await pool.query<{ messages: unknown; report_id: string | null }>(
    "SELECT messages, report_id FROM advisor_consultations WHERE id=$1 AND user_id=$2 AND contact_id=$3 AND context_kind='workspace'",
    [id, userId, contactId],
  )
  // Legacy plaintext JSONB is returned by reference. Keep the original row
  // immutable for the compare-and-swap even while normalizing old workspaces.
  const state = row ? decryptJson<Workspace>(structuredClone(row.messages)) : newWorkspace(contactId, id)
  if (!state || !Array.isArray(state.entries) || !Array.isArray(state.messages)) {
    throw new AppError(errorCodes.internal, '无法读取顾问工作区，请检查本机数据密钥。', 500)
  }
  // Pre-thread workspaces keep their original transcript as the first conversation.
  if (state.contactId && state.contactId !== contactId) throw new AppError(errorCodes.conflict, '工作区归属不一致。', 409)
  state.contactId = contactId
  state.revision ??= null
  state.contextAfter ??= 0
  state.recap ??= ''
  state.chatId ??= id
  state.otherChats ??= []
  state.recapThrough ??= state.recap ? Math.max(state.contextAfter, state.messages.length - 8) : state.contextAfter
  if (state.report?.origin === 'saved' && state.report.id !== row?.report_id) {
    state.report = null
    state.initializedAt = undefined
  }
  const identity = { name: owned.rows[0].display_name as string, platform: owned.rows[0].source as string }
  return { id, row, state, identity }
}

const PAGE = 40

// Advance only together with a saved summary, independently of UI pagination.
function recapBatch(chat: Conversation) {
  const start = Math.max(chat.contextAfter, chat.recapThrough ?? 0)
  const end = Math.min(start + 12, chat.messages.length - 8)
  return end - start >= 6 ? chat.messages.slice(start, end) : []
}

function resetRecaps(state: Workspace) {
  state.digest = undefined
  state.turnsSinceDigest = 2
  for (const chat of [state, ...state.otherChats]) {
    chat.recap = ''
    chat.recapThrough = Math.max(chat.contextAfter, chat.messages.length - 8)
  }
}

function view(state: Workspace, identity: { name: string; platform: string }, before = state.messages.length) {
  const end = Math.min(before, state.messages.length)
  const start = Math.max(0, end - PAGE)
  const chats = [state, ...state.otherChats].map((chat) => ({
    id: chat.chatId, title: chat.messages[0]?.text.slice(0, 45) || '新对话',
    at: chat.messages.at(-1)?.at ?? null,
  }))
  const current = state.entries.filter(isCurrent)
  const summary = category.options.flatMap((key) => current.filter((item) => item.category === key)
    .sort((a, b) => Number(b.certainty === 'user_fact') - Number(a.certainty === 'user_fact') ||
      (b.updatedAt ?? b.at) - (a.updatedAt ?? a.at))
    .slice(0, 2).map((item) => item.id))
  return {
    contactId: state.contactId, identity, revision: state.revision, chatId: state.chatId, chats,
    entries: state.entries, report: state.report, initializedAt: state.initializedAt ?? null,
    summary, recap: state.recap, messages: state.messages.slice(start, end),
    digest: state.digest ?? '', refreshDigest: (state.turnsSinceDigest ?? 0) >= 2,
    recapBatch: end === state.messages.length ? recapBatch(state).map(({ role, text }) => ({ role, text: text.slice(0, 400) })) : [],
    before: start > 0 ? start : null,
    contextAfter: Math.max(0, state.contextAfter - start),
  }
}

// The chooser only needs metadata. Decrypt just the selected report on confirmation.
advisorWorkspaceRoutes.get('/:contactId/reports', async (c) => {
  const contactId = z.uuid().parse(c.req.param('contactId'))
  const result = await pool.query(
    `SELECT rr.id, rr.title, rr.created_at AS "createdAt"
       FROM relationship_reports rr JOIN contacts ct ON ct.id=rr.contact_id AND ct.user_id=rr.user_id
      WHERE rr.user_id=$1 AND rr.contact_id=$2 AND rr.status='completed' ORDER BY rr.created_at DESC`,
    [userIdOf(c), contactId],
  )
  return c.json(ok({ contactId, items: result.rows }))
})

advisorWorkspaceRoutes.get('/:contactId', async (c) => {
  const contactId = z.uuid().parse(c.req.param('contactId'))
  const before = z.coerce.number().int().nonnegative().optional().parse(c.req.query('before'))
  const { state, identity } = await load(userIdOf(c), contactId)
  return c.json(ok({ item: view(state, identity, before) }))
})

advisorWorkspaceRoutes.post('/:contactId/prepare', async (c) => {
  const contactId = z.uuid().parse(c.req.param('contactId'))
  const userId = userIdOf(c)
  const input = z.object({ contactId: z.uuid(), revision: z.uuid().nullable(), source }).parse(await c.req.json())
  const { state } = await load(userId, contactId)
  if (input.contactId !== contactId || state.revision !== input.revision) throw new AppError(errorCodes.conflict, '工作区已切换或更新，请重新加载。', 409)
  const prepared = await reportMaterial(userId, state, input.source)
  return c.json(ok({ ...prepared, contactId, revision: state.revision }))
})

advisorWorkspaceRoutes.post('/:contactId', async (c) => {
  const userId = userIdOf(c)
  const contactId = z.uuid().parse(c.req.param('contactId'))
  const body = mutation.parse(await c.req.json())
  if (contactId !== body.contactId) throw new AppError(errorCodes.validation, '联系人不一致。', 400)
  const { id, row, state, identity } = await load(userId, contactId)
  const command = body.action
  if (command.kind === 'turn' && state.chatId !== command.chatId) throw new AppError(errorCodes.conflict, '对话已切换，请重新加载。', 409)
  if ((command.kind === 'turn' || command.kind === 'feedback') && state.messages.some((message) => message.id === command.id)) return c.json(ok({ item: view(state, identity) }))
  if (body.revision !== state.revision) throw new AppError(errorCodes.conflict, '顾问内容已在另一个窗口更新，请重新加载。', 409)

  if (command.kind === 'merge') {
    const prepared = await reportMaterial(userId, state, command.source)
    if (prepared.fingerprint !== command.fingerprint) throw new AppError(errorCodes.conflict, '报告已变化，请重新融合。', 409)
    const touched = new Set<string>()
    for (const finding of command.findings) {
      const ref = prepared.material[finding.reference]
      if (!ref || (finding.target && touched.has(finding.target))) {
        throw new AppError(errorCodes.validation, '融合结果引用有误，原记忆已保留。', 400)
      }
      if (finding.target) touched.add(finding.target)
      const fact = ref.fact && finding.certainty === 'report_fact' && ref.text.includes(finding.text)
      const entry = makeMemory(finding.category, fact ? 'report_fact' : 'inference', finding.text, 'report')
      entry.reportTitle = prepared.report.title
      if (!reconcile(state, entry, finding)) throw new AppError(errorCodes.validation, '融合目标与原记忆不匹配。', 400)
    }
    state.report = { ...prepared.report, brief: command.brief }
    state.uploadMaterial = prepared.report.origin === 'upload' ? prepared.material : undefined
    state.initializedAt = Date.now()
  } else if (command.kind === 'newChat' || command.kind === 'openChat') {
    if (command.kind === 'openChat' && command.chatId === state.chatId) return c.json(ok({ item: view(state, identity) }))
    const next = command.kind === 'newChat'
      ? { chatId: randomUUID(), messages: [], recap: '', contextAfter: 0, recapThrough: 0 }
      : state.otherChats.find((chat) => chat.chatId === command.chatId)
    if (!next) throw new AppError(errorCodes.notFound, '当前联系人没有这段对话。', 404)
    state.otherChats = state.otherChats.filter((chat) => chat.chatId !== next.chatId)
    if (state.messages.length) state.otherChats.unshift({
      chatId: state.chatId, messages: state.messages, recap: state.recap, contextAfter: state.contextAfter, recapThrough: state.recapThrough,
    })
    Object.assign(state, next)
  } else if (command.kind === 'turn') {
    if (!state.report?.brief) throw new AppError(errorCodes.validation, '请先使用当前联系人的报告建立记忆。', 400)
    const now = Date.now()
    state.turnsSinceDigest = (state.turnsSinceDigest ?? 0) + 1
    if (state.turnsSinceDigest >= 3 && command.digest) {
      state.digest = command.digest
      state.turnsSinceDigest = 0
    }
    const batch = recapBatch(state)
    if (command.recap && batch.length) {
      state.recap = command.recap
      state.recapThrough = (state.recapThrough ?? state.contextAfter) + batch.length
    }
    state.messages.push(
      { id: command.id, role: 'user', text: command.question, at: now, turnId: command.id },
      { id: randomUUID(), role: 'assistant', text: command.answer, at: now, turnId: command.id },
    )
    const userWords = command.question.split('\n').filter((line) => !/^\s*>/.test(line)).join('\n')
    for (const item of command.proposals) {
      if (!userWords.includes(item.quote)) continue
      // A model can only propose an attributed user quote or explicitly labelled inference.
      reconcile(state, makeMemory(item.category, item.kind, item.kind === 'inference' ? item.text : item.quote, 'advisor'), item)
    }
  } else if (command.kind === 'feedback') {
    const replied = state.messages.find((message) => message.role === 'assistant' && message.turnId === command.turnId)
    if (!replied) throw new AppError(errorCodes.notFound, '这条建议不存在。', 404)
    const feedback = { helpful: command.helpful, note: command.note }
    replied.feedback = feedback
    const label = command.helpful ? '这条建议有帮助' : '这条建议没有帮助'
    const note = command.note ? `${label}。用户补充：${command.note}` : label
    state.messages.push({ id: command.id, role: 'user', turnId: command.turnId, at: Date.now(), text: note, feedback })
    const result = makeMemory('recent', 'self_report', `${note.slice(0, 300)}（对应顾问建议：${replied.text.slice(0, 220)}）`, 'user')
    const previous = state.entries.find((item) => item.feedbackTurnId === command.turnId && isCurrent(item))
    if (previous) previous.status = 'changed'
    result.feedbackTurnId = command.turnId
    result.previousId = previous?.id
    state.entries.push(result)
    state.turnsSinceDigest = 2
  } else if (command.kind === 'memory') {
    if (command.category === 'background' && !state.report) throw new AppError(errorCodes.validation, '请先关联报告再编辑背景记忆。', 400)
    if (command.id) {
      const entry = state.entries.find((item) => item.id === command.id && isCurrent(item))
      if (!entry) throw new AppError(errorCodes.notFound, '记忆不存在。', 404)
      Object.assign(entry, { category: command.category, certainty: command.certainty, text: command.text, source: 'user', at: Date.now(), status: 'current', operation: undefined, updatedAt: undefined })
      resetRecaps(state)
    } else {
      addMemory(state, makeMemory(command.category, command.certainty, command.text, 'user'))
    }
  } else if (command.kind === 'delete') {
    state.entries = state.entries.filter((entry) => entry.id !== command.id)
    resetRecaps(state)
  } else {
    state.entries = []
    if (state.report) state.report.brief = ''
    state.digest = undefined
    state.turnsSinceDigest = 0
    for (const chat of [state, ...state.otherChats]) {
      chat.recap = ''
      chat.contextAfter = chat.messages.length
      chat.recapThrough = chat.contextAfter
    }
    state.initializedAt = undefined
  }

  state.revision = randomUUID()
  const result = row
    ? await pool.query(
      "UPDATE advisor_consultations SET messages=$4::jsonb, report_id=$5, updated_at=now() WHERE id=$1 AND user_id=$2 AND contact_id=$3 AND context_kind='workspace' AND messages=$6::jsonb AND report_id IS NOT DISTINCT FROM $7::uuid RETURNING id",
      [id, userId, contactId, encryptJson(state), state.report?.id ?? null, JSON.stringify(row.messages), row.report_id],
    )
    : await pool.query(
      "INSERT INTO advisor_consultations(id,user_id,contact_id,context_kind,messages,report_id,title,problem) VALUES($1,$2,$3,'workspace',$4::jsonb,$5,'沟通顾问','') ON CONFLICT(id) DO NOTHING RETURNING id",
      [id, userId, contactId, encryptJson(state), state.report?.id ?? null],
    )
  if (!result.rowCount) throw new AppError(errorCodes.conflict, '顾问内容已在另一个窗口更新，请重新加载。', 409)
  return c.json(ok({ item: view(state, identity) }))
})
