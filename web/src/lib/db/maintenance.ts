import { AppError, errorCodes } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { deleteRelationDatabase, openDatabase, relationDb } from '@/lib/db'
import { deleteSecretDatabase } from '@/lib/local-secrets'
import { createContact, getContact, listContacts } from '@/lib/db/repositories/contacts'
import { createConversation, listConversations } from '@/lib/db/repositories/conversations'
import { createMessage, listMessages } from '@/lib/db/repositories/messages'
import { contactPayloadSchema, messagePayloadSchema } from '@/lib/db/repositories/payloads'
import { contactAad, decryptWithSchema } from '@/lib/db/repositories/encryption'
import { createJob, finishJob, updateJob } from '@/lib/db/jobs'
import { deleteContactKey, loadContactKey } from '@/lib/vault/keys'
import { recordAad } from '@/lib/vault/crypto'

export interface DataCounts {
  contacts: number
  conversations: number
  messages: number
  contactKeys: number
}

export async function getDataCounts(): Promise<DataCounts> {
  const db = await openDatabase()
  const [contacts, conversations, messages, contactKeys] = await Promise.all([
    db.contacts.count(),
    db.conversations.count(),
    db.messages.count(),
    db.contactKeys.count(),
  ])
  return { contacts, conversations, messages, contactKeys }
}

const CONTACT_SCOPED_STORES = [
  'messages',
  'participants',
  'conversations',
  'reportSnapshots',
  'reports',
  'personas',
  'personaMemories',
  'advisorMessages',
  'advisorSessions',
  'simulationMessages',
  'simulationSessions',
  'importJobs',
] as const

const BATCH_SIZE = 200

async function deleteByContactId(
  store: (typeof CONTACT_SCOPED_STORES)[number],
  contactId: string,
): Promise<number> {
  const db = relationDb()
  const table = db.table<{ id: string; contactId?: string }, string>(store)
  let deleted = 0
  for (;;) {
    const keys = await table.where('contactId').equals(contactId).limit(BATCH_SIZE).primaryKeys()
    if (keys.length === 0) break
    await table.bulkDelete(keys)
    deleted += keys.length
  }
  return deleted
}

/**
 * 联系人级联删除：
 * 1. 先删除子密钥（加密擦除），即使后续中断，残留密文也不可解密；
 * 2. 分批删除各表数据并记录任务进度；
 * 3. 最后删除联系人行。
 */
export async function deleteContactCascade(contactId: string): Promise<{ deleted: number }> {
  const db = await openDatabase()
  const contact = await db.contacts.get(contactId)
  if (!contact) {
    throw new AppError({ code: errorCodes.notFound, message: '联系人不存在' })
  }

  const job = await createJob('contact_delete', { contactId, phase: 'crypto-erase' })
  await db.contacts.put({ ...contact, status: 'deleting', updatedAt: Date.now() })
  await deleteContactKey(contactId)

  let deleted = 0
  try {
    // 报告证据没有 contactId 索引，先按报告 ID 清理。
    const reportIds = await db.reports.where('contactId').equals(contactId).primaryKeys()
    for (let index = 0; index < reportIds.length; index += BATCH_SIZE) {
      const chunk = reportIds.slice(index, index + BATCH_SIZE)
      deleted += await db.evidence.where('reportId').anyOf(chunk).delete()
    }

    for (const store of CONTACT_SCOPED_STORES) {
      await updateJob(job.id, { progress: { current: deleted, total: null, phase: store } })
      deleted += await deleteByContactId(store, contactId)
    }

    await db.contacts.delete(contactId)
    await finishJob(job.id, 'done', { checkpoint: 'complete' })
    logger.info('contact_deleted', { contactId, deleted })
    return { deleted }
  } catch (error) {
    await finishJob(job.id, 'failed', { errorCode: errorCodes.storageUnavailable })
    throw new AppError({
      code: errorCodes.storageUnavailable,
      message: '联系人删除未完成，子密钥已销毁，可重试剩余清理',
      cause: error,
    })
  }
}

export type IntegritySeverity = 'error' | 'warning' | 'info'

export interface IntegrityIssue {
  code:
    | 'contact_unreadable'
    | 'orphan_conversation'
    | 'orphan_message'
    | 'orphan_contact_key'
    | 'sample_decrypt_failed'
    | 'stats_mismatch'
  /** error：真实结构问题；warning：历史兼容或统计差异；info：正常但值得说明。 */
  severity: IntegritySeverity
  entity: string
  id: string
  /** 人类可读的原因，说明为什么被判定为异常。 */
  reason: string
}

export interface IntegrityReport {
  status: 'ok' | 'warning' | 'failed'
  checkedAt: number
  counts: DataCounts
  issues: IntegrityIssue[]
  sampledMessages: number
  summary: Record<IntegritySeverity, number>
  notes: string[]
}

/**
 * 手动完整性检查：计数、引用、抽样解密、孤儿数据与统计一致性。
 *
 * 规则说明：
 * - 只有真正缺失父记录、密文不可解密等结构问题才算 error；
 * - 已删除联系人留下的子密钥（加密擦除残留）算 warning，不影响现有数据；
 * - 会话/联系人缓存的消息计数与实际不一致算 warning，不阻塞使用；
 * - 检查全程只读，不修改、不删除、不自动"修复"任何记录。
 */
export async function runIntegrityCheck(): Promise<IntegrityReport> {
  const db = await openDatabase()
  const issues: IntegrityIssue[] = []
  const counts = await getDataCounts()

  const contacts = await db.contacts.toArray()
  const contactIds = new Set(contacts.map((row) => row.id))
  const unreadableContacts = new Set<string>()

  for (const row of contacts) {
    try {
      const key = await loadContactKey(row.id)
      const parsed = await decryptWithSchema(
        contactPayloadSchema,
        key,
        row.enc,
        contactAad(row.id, row.enc.kv),
      )
      if (!parsed.displayName) throw new Error('empty displayName')
    } catch {
      unreadableContacts.add(row.id)
      issues.push({
        code: 'contact_unreadable',
        severity: 'error',
        entity: 'contacts',
        id: row.id,
        reason: '联系人子密钥缺失或密文无法解密，该联系人及其聊天内容当前不可读取。',
      })
    }
  }

  const conversations = await db.conversations.toArray()
  const conversationMap = new Map(conversations.map((row) => [row.id, row]))
  for (const row of conversations) {
    if (!contactIds.has(row.contactId)) {
      issues.push({
        code: 'orphan_conversation',
        severity: 'error',
        entity: 'conversations',
        id: row.id,
        reason: '会话引用的联系人不存在；无法确认归属，保留原始记录不自动删除。',
      })
    }
  }

  const messages = await db.messages.toArray()
  const messageCountByConversation = new Map<string, number>()
  const messageCountByContact = new Map<string, number>()
  for (const row of messages) {
    messageCountByConversation.set(
      row.conversationId,
      (messageCountByConversation.get(row.conversationId) ?? 0) + 1,
    )
    messageCountByContact.set(row.contactId, (messageCountByContact.get(row.contactId) ?? 0) + 1)

    const conversation = conversationMap.get(row.conversationId)
    let reason = ''
    if (!contactIds.has(row.contactId)) reason = '消息引用的联系人不存在。'
    else if (!conversation) reason = '消息引用的会话不存在。'
    else if (conversation.contactId !== row.contactId) {
      reason = '消息的联系人与所属会话不一致。'
    }
    if (reason) {
      issues.push({
        code: 'orphan_message',
        severity: 'error',
        entity: 'messages',
        id: row.id,
        reason,
      })
    }
  }

  const keys = await db.contactKeys.toArray()
  for (const row of keys) {
    if (!contactIds.has(row.id)) {
      issues.push({
        code: 'orphan_contact_key',
        severity: 'warning',
        entity: 'contactKeys',
        id: row.id,
        reason: '联系人已被删除后残留的子密钥（加密擦除结果）；不影响现有数据，可保留。',
      })
    }
  }

  // 统计口径差异只作警告：缓存计数可能因历史中断而滞后，不代表数据丢失。
  for (const row of conversations) {
    const actual = messageCountByConversation.get(row.id) ?? 0
    if (row.messageCount !== actual) {
      issues.push({
        code: 'stats_mismatch',
        severity: 'warning',
        entity: 'conversations',
        id: row.id,
        reason: `会话缓存消息数为 ${row.messageCount}，实际为 ${actual}；仅影响统计展示。`,
      })
    }
  }
  for (const contact of contacts) {
    const actual = messageCountByContact.get(contact.id) ?? 0
    if (contact.stats.messages !== actual) {
      issues.push({
        code: 'stats_mismatch',
        severity: 'warning',
        entity: 'contacts',
        id: contact.id,
        reason: `联系人缓存消息数为 ${contact.stats.messages}，实际为 ${actual}；仅影响统计展示。`,
      })
    }
  }

  // 抽样解密：最多 40 条（前 20 + 后 20）。
  // 已经判定为联系人不可读或消息归属异常的不再重复报错，避免同一根因产生大量重复项。
  const head = messages.slice(0, 20)
  const tail = messages.length > 20 ? messages.slice(-20) : []
  const sample = [...head, ...tail]
  let sampled = 0
  for (const row of sample) {
    if (unreadableContacts.has(row.contactId)) continue
    if (!contactIds.has(row.contactId) || !conversationMap.has(row.conversationId)) continue
    sampled += 1
    try {
      const key = await loadContactKey(row.contactId)
      await decryptWithSchema(
        messagePayloadSchema,
        key,
        row.enc,
        recordAad('messages', row.id, row.contactId, row.enc.ev, row.enc.kv),
      )
    } catch {
      issues.push({
        code: 'sample_decrypt_failed',
        severity: 'error',
        entity: 'messages',
        id: row.id,
        reason: '抽样解密失败：密文可能损坏，或该消息的加密密钥与当前设备不匹配。',
      })
    }
  }

  const summary: Record<IntegritySeverity, number> = { error: 0, warning: 0, info: 0 }
  for (const issue of issues) summary[issue.severity] += 1
  const status: IntegrityReport['status'] =
    summary.error > 0 ? 'failed' : summary.warning > 0 ? 'warning' : 'ok'

  return {
    status,
    checkedAt: Date.now(),
    counts,
    issues,
    sampledMessages: sampled,
    summary,
    notes: [
      '此检查只读取本机 IndexedDB（旧版本地加密数据），不会访问或修改账号云端数据。',
      '检查全程只读：不会自动修复、删除或重建任何记录。',
      '云端账号数据请使用上方「账号数据备份」导出核对。',
    ],
  }
}

/** 清空全部本地数据：数据库、保险库元数据、联系人子密钥、API Key 配置。 */
export async function clearAllLocalData(): Promise<void> {
  await deleteRelationDatabase()
  await deleteSecretDatabase()
  logger.info('local_data_cleared')
}

/** 演示数据：名称带「演示」前缀，写入真实的加密存储，用于体验备份/检查流程。 */
export async function seedDemoData(): Promise<{
  contacts: number
  conversations: number
  messages: number
}> {
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const lin = await createContact({
    displayName: '演示 · 林知远',
    platform: 'wechat',
    note: '演示数据，可随时清空',
    relationshipLabel: '演示样例',
  })
  const linConversation = await createConversation({
    contactId: lin.id,
    title: '与林知远的演示会话',
  })
  const linLines = [
    { text: '那版方案我今晚再过一遍，明天上午发你。', isSelf: false, offset: 0 },
    { text: '好，我先把风险点整理成一页。', isSelf: true, offset: 60_000 },
    { text: '辛苦，明早十点前给我就行。', isSelf: false, offset: 120_000 },
  ]
  for (const line of linLines) {
    await createMessage({
      contactId: lin.id,
      conversationId: linConversation.id,
      text: line.text,
      isSelf: line.isSelf,
      timestamp: now - 2 * day + line.offset,
    })
  }

  const zhou = await createContact({
    displayName: '演示 · 周叙',
    platform: 'qq',
    note: '演示数据，可随时清空',
    relationshipLabel: '演示样例',
  })
  const zhouConversation = await createConversation({
    contactId: zhou.id,
    title: '与周叙的演示会话',
  })
  const zhouLines = [
    { text: '第三章的节奏可以再慢一点。', isSelf: false, offset: 0 },
    { text: '收到，我调整后再发你。', isSelf: true, offset: 90_000 },
  ]
  for (const line of zhouLines) {
    await createMessage({
      contactId: zhou.id,
      conversationId: zhouConversation.id,
      text: line.text,
      isSelf: line.isSelf,
      timestamp: now - day + line.offset,
    })
  }

  logger.info('demo_data_seeded', { contacts: 2, conversations: 2, messages: 5 })
  return { contacts: 2, conversations: 2, messages: 5 }
}

export interface DemoAnalysisSeedResult {
  added: number
  reason: string
}

const ANALYSIS_DEMO_SCRIPT: ReadonlyArray<{ daysAgo: number; isSelf: boolean; text: string }> = [
  { daysAgo: 40, isSelf: false, text: '这周的评审你方便哪天？' },
  { daysAgo: 40, isSelf: true, text: '周四下午可以，我把上周的反馈也整理一下。' },
  { daysAgo: 39, isSelf: false, text: '好，那我先跟产品那边确认范围。' },
  { daysAgo: 33, isSelf: true, text: '方案初稿发你邮箱了，第 3 部分我有点拿不准。' },
  { daysAgo: 33, isSelf: false, text: '看到了，整体没问题，第 3 部分我今晚细看。' },
  { daysAgo: 32, isSelf: true, text: '不着急，你明天看完再说也行。' },
  { daysAgo: 30, isSelf: false, text: '第 3 部分的风险描述太保守了，可能会被挑战。' },
  { daysAgo: 30, isSelf: true, text: '嗯，我改得更直接一点。你更担心哪一段？' },
  { daysAgo: 29, isSelf: false, text: '主要是成本和排期那段，别只写「待评估」。' },
  { daysAgo: 29, isSelf: true, text: '明白，我补两个区间估算。' },
  { daysAgo: 20, isSelf: false, text: '这两天有点忙，消息回慢了，抱歉。' },
  { daysAgo: 20, isSelf: true, text: '没事，你先忙。需要我接手哪块直接说。' },
  { daysAgo: 19, isSelf: false, text: '谢谢。那版预算表你帮我再看一眼？' },
  { daysAgo: 19, isSelf: true, text: '好，我今晚看，明早给你结论。' },
  { daysAgo: 12, isSelf: false, text: '上次那个会我可能误解你的意思了，以为你不认同方向。' },
  { daysAgo: 12, isSelf: true, text: '没有不认同，我只是担心时间不够。下次我直接说担心点。' },
  { daysAgo: 11, isSelf: false, text: '那就好。以后有顾虑你直接讲，我不太会读空气。' },
  { daysAgo: 5, isSelf: true, text: '这周整体挺顺的，谢谢你顶住了产品那边。' },
  { daysAgo: 4, isSelf: false, text: '应该的。你也别什么都自己扛，累的时候说一声。' },
  { daysAgo: 2, isSelf: true, text: '收到。下周我把复盘写出来，我们一起过一遍。' },
]

/**
 * 仅为「演示 · 林知远」补全一段足以分析的双向对话。
 * 真实联系人和其它演示联系人一律不改动。
 */
export async function seedDemoAnalysisConversation(
  contactId: string,
): Promise<DemoAnalysisSeedResult> {
  const contact = await getContact(contactId)
  if (!contact.displayName.startsWith('演示')) {
    return { added: 0, reason: '仅支持为演示联系人补全样例，真实数据不会被改动。' }
  }
  if (!contact.displayName.includes('林知远')) {
    return { added: 0, reason: '本轮分析演示仅准备了「演示 · 林知远」的对话样例。' }
  }

  const conversations = await listConversations(contactId)
  const conversation = conversations.find((item) => !item.isGroup) ?? conversations[0]
  if (!conversation) {
    return { added: 0, reason: '该演示联系人还没有会话，无法补全。' }
  }

  const existing = await listMessages({
    contactId,
    conversationId: conversation.id,
    limit: 500,
  })
  if (existing.length >= 6) {
    return { added: 0, reason: '当前演示会话已有足够消息，无需补全。' }
  }

  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  for (const [index, line] of ANALYSIS_DEMO_SCRIPT.entries()) {
    await createMessage({
      contactId,
      conversationId: conversation.id,
      text: line.text,
      isSelf: line.isSelf,
      timestamp: now - line.daysAgo * day + index * 60_000,
    })
  }

  logger.info('demo_analysis_seeded', { contactId, added: ANALYSIS_DEMO_SCRIPT.length })
  return { added: ANALYSIS_DEMO_SCRIPT.length, reason: '' }
}

/** 一键写入「可直接分析」的演示数据：标准演示数据 + 林知远的分析对话。 */
export async function seedDemoAnalysisData(): Promise<{
  contacts: number
  conversations: number
  messages: number
}> {
  const base = await seedDemoData()
  const contacts = await listContacts()
  const lin = contacts.find((contact) => contact.displayName.includes('林知远'))
  if (!lin) return base
  const appended = await seedDemoAnalysisConversation(lin.id)
  return { ...base, messages: base.messages + appended.added }
}
