import { Hono } from 'hono'
import { z } from 'zod'

import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import {
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_SCOPES,
  MEMORY_STATUSES,
  applyMemoryUpdate,
  buildMemoryContext,
  confirmMemory,
  createMemory,
  deleteMemory,
  getPendingMessages,
  getProfiles,
  listMemories,
  listTimeline,
  listVersions,
  memoryCategoryLabels,
  memoryConfidenceLabels,
  memoryScopeLabels,
  memoryStatusLabels,
  reprofile,
  updateMemory,
  type MemoryConfidence,
  type MemoryContextKind,
  type MemoryScope,
  type MemoryStatus,
} from './service.js'

/**
 * 长期记忆 API。
 * - 所有接口都要求登录，并按 user_id 隔离；
 * - 联系人与关系记忆必须传 contactId，服务层会再次校验归属；
 * - 返回正文为解密后的内容，证据只返回消息 ID，由前端按现有证据弹层回查。
 */

const scopeSchema = z.enum(MEMORY_SCOPES)
const categorySchema = z.enum(MEMORY_CATEGORIES)
const statusSchema = z.enum(MEMORY_STATUSES)
const confidenceSchema = z.enum(MEMORY_CONFIDENCES)
const contactIdSchema = z.string().uuid().nullish()

const listQuerySchema = z.object({
  scope: scopeSchema.optional(),
  contactId: z.string().uuid().optional(),
  status: statusSchema.optional(),
  category: categorySchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
})

const createSchema = z.object({
  scope: scopeSchema,
  contactId: contactIdSchema,
  category: categorySchema,
  content: z.string().trim().min(1).max(2000),
  detail: z.string().max(4000).nullish(),
  status: statusSchema.optional(),
  confidence: confidenceSchema.optional(),
  evidenceMessageIds: z.array(z.string().uuid()).max(200).optional(),
})

const updateSchema = z.object({
  category: categorySchema.optional(),
  content: z.string().trim().min(1).max(2000).optional(),
  detail: z.string().max(4000).nullish(),
  status: statusSchema.optional(),
  confidence: confidenceSchema.optional(),
  evidenceMessageIds: z.array(z.string().uuid()).max(200).optional(),
})

const candidateSchema = z.object({
  scope: scopeSchema,
  category: categorySchema,
  content: z.string().trim().min(1).max(2000),
  detail: z.string().max(4000).nullish(),
  status: statusSchema.optional(),
  confidence: confidenceSchema.optional(),
  evidenceMessageIds: z.array(z.string().uuid()).max(200).optional(),
})

const applySchema = z.object({
  contactId: contactIdSchema,
  sourceKind: z.string().trim().min(1).max(50),
  sourceId: z.string().trim().min(1).max(200),
  candidates: z.array(candidateSchema).max(40),
  coveredMessageIds: z.array(z.string().uuid()).max(500).default([]),
})

const contextQuerySchema = z.object({
  kind: z.enum(['analysis', 'advisor', 'todos', 'general']).default('general'),
  contactId: z.string().uuid().optional(),
  maxChars: z.coerce.number().int().min(300).max(2400).optional(),
})

const profilesQuerySchema = z.object({
  contactId: z.string().uuid().optional(),
})

const timelineQuerySchema = z.object({
  contactId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(300).optional(),
})

const pendingQuerySchema = z.object({
  contactId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  maxChars: z.coerce.number().int().min(1000).max(30_000).optional(),
  messageIds: z.array(z.uuid()).max(120).optional(),
})

export const memoryRoutes = new Hono<AppEnv>()

memoryRoutes.use('*', requireAuth)

/** 元数据：类别/状态/可信度/归属的中文标签，供前端筛选器使用。 */
memoryRoutes.get('/meta', (c) =>
  c.json(
    ok({
      scopes: MEMORY_SCOPES.map((value) => ({ value, label: memoryScopeLabels[value] })),
      statuses: MEMORY_STATUSES.map((value) => ({ value, label: memoryStatusLabels[value] })),
      confidences: MEMORY_CONFIDENCES.map((value) => ({
        value,
        label: memoryConfidenceLabels[value],
      })),
      categories: MEMORY_CATEGORIES.map((value) => ({
        value,
        label: memoryCategoryLabels[value],
      })),
    }),
  ),
)

memoryRoutes.get('/', async (c) => {
  const query = listQuerySchema.parse({
    scope: c.req.query('scope') || undefined,
    contactId: c.req.query('contactId') || undefined,
    status: c.req.query('status') || undefined,
    category: c.req.query('category') || undefined,
    limit: c.req.query('limit') || undefined,
    offset: c.req.query('offset') || undefined,
  })
  const result = await listMemories(userIdOf(c), {
    scope: query.scope as MemoryScope | undefined,
    contactId: query.contactId ?? null,
    status: query.status as MemoryStatus | undefined,
    category: query.category,
    limit: query.limit,
    offset: query.offset,
  })
  return c.json(ok(result))
})

memoryRoutes.get('/profiles', async (c) => {
  const query = profilesQuerySchema.parse({ contactId: c.req.query('contactId') || undefined })
  const profiles = await getProfiles(userIdOf(c), query.contactId ?? null)
  return c.json(ok({ profiles }))
})

memoryRoutes.get('/timeline', async (c) => {
  const query = timelineQuerySchema.parse({
    contactId: c.req.query('contactId') || undefined,
    limit: c.req.query('limit') || undefined,
  })
  const items = await listTimeline(userIdOf(c), query.contactId ?? null, query.limit)
  return c.json(ok({ items }))
})

/** 供分析/顾问/待办注入的紧凑上下文；不返回证据正文或其他联系人。 */
memoryRoutes.get('/context', async (c) => {
  const query = contextQuerySchema.parse({
    kind: c.req.query('kind') || undefined,
    contactId: c.req.query('contactId') || undefined,
    maxChars: c.req.query('maxChars') || undefined,
  })
  const result = await buildMemoryContext(
    userIdOf(c),
    query.kind as MemoryContextKind,
    query.contactId ?? null,
    query.maxChars,
  )
  c.header('Cache-Control', 'no-store')
  return c.json(ok(result))
})

memoryRoutes.get('/pending-messages', async (c) => {
  const query = pendingQuerySchema.parse({
    contactId: c.req.query('contactId'),
    limit: c.req.query('limit') || undefined,
    maxChars: c.req.query('maxChars') || undefined,
    messageIds: c.req.query('messageIds')?.split(','),
  })
  const result = await getPendingMessages(
    userIdOf(c),
    query.contactId,
    query.limit,
    query.maxChars,
    query.messageIds,
  )
  c.header('Cache-Control', 'no-store')
  return c.json(ok(result))
})

memoryRoutes.post('/update', async (c) => {
  const body = applySchema.parse(await c.req.json())
  const result = await applyMemoryUpdate(userIdOf(c), {
    contactId: body.contactId ?? null,
    sourceKind: body.sourceKind,
    sourceId: body.sourceId,
    candidates: body.candidates.map((candidate) => ({
      ...candidate,
      status: candidate.status as MemoryStatus | undefined,
      confidence: candidate.confidence as MemoryConfidence | undefined,
    })),
    coveredMessageIds: body.coveredMessageIds,
  })
  return c.json(ok(result))
})

memoryRoutes.post('/reprofile', async (c) => {
  const body = z
    .object({ contactId: contactIdSchema })
    .parse(await c.req.json().catch(() => ({})))
  await reprofile(userIdOf(c), body.contactId ?? null)
  return c.json(ok({ done: true }))
})

memoryRoutes.post('/', async (c) => {
  const body = createSchema.parse(await c.req.json())
  const memory = await createMemory(userIdOf(c), {
    scope: body.scope as MemoryScope,
    contactId: body.contactId ?? null,
    category: body.category,
    content: body.content,
    detail: body.detail ?? null,
    status: body.status as MemoryStatus | undefined,
    confidence: body.confidence as MemoryConfidence | undefined,
    evidenceMessageIds: body.evidenceMessageIds,
  })
  return c.json(ok({ memory }), 201)
})

memoryRoutes.post('/:id/confirm', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const memory = await confirmMemory(userIdOf(c), id)
  return c.json(ok({ memory }))
})

memoryRoutes.get('/:id/versions', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const items = await listVersions(userIdOf(c), id)
  return c.json(ok({ items }))
})

memoryRoutes.patch('/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const body = updateSchema.parse(await c.req.json())
  if (Object.keys(body).length === 0) {
    throw new AppError(errorCodes.validation, '没有需要更新的字段', 400)
  }
  const memory = await updateMemory(userIdOf(c), id, {
    category: body.category,
    content: body.content,
    detail: body.detail,
    status: body.status as MemoryStatus | undefined,
    confidence: body.confidence as MemoryConfidence | undefined,
    evidenceMessageIds: body.evidenceMessageIds,
  })
  return c.json(ok({ memory }))
})

memoryRoutes.delete('/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  await deleteMemory(userIdOf(c), id)
  return c.json(ok({ deleted: true }))
})
