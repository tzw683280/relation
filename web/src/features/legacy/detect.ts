import { openDatabase } from '@/lib/db'
import { contactAad } from '@/lib/db/repositories/encryption'
import type { CipherRecord } from '@/lib/vault/crypto'
import { decryptJson, recordAad } from '@/lib/vault/crypto'
import { loadContactKey } from '@/lib/vault/keys'
import { ensureVault } from '@/lib/vault/vault'

/**
 * 旧本地数据检测（只读）。
 *
 * - 不升级、不清空、不删除 IndexedDB；
 * - 解密失败或结构不明的记录标记为 unsupported，保留在本机，不上传；
 * - 模拟会话只统计数量，永远不会进入真实聊天、关系档案或顾问历史。
 */

export interface LegacyPersonaProfile {
  legacyId: string
  contactId: string | null
  contactName: string
  mode: string
  profile: Record<string, unknown>
  sampleMessageIds: string[]
  source: Record<string, unknown>
  legacyUpdatedAt: number | null
  status: 'ok' | 'unsupported'
  reason: string
}

export interface LegacyAdvisorSession {
  legacyId: string
  contactId: string | null
  contactName: string
  userId: string | null
  accountMatch: boolean | null
  reportId: string | null
  contextKind: 'report' | 'archive' | 'none'
  problem: string
  otherMessage: string
  intent: string
  messages: Array<Record<string, unknown>>
  feedback: Record<string, unknown>
  createdAt: number | null
  updatedAt: number | null
  status: 'ok' | 'unsupported'
  reason: string
}

export interface LegacySnapshot {
  vaultReady: boolean
  localContactNames: Record<string, string>
  personaProfiles: LegacyPersonaProfile[]
  advisorSessions: LegacyAdvisorSession[]
  simulationSessions: number
  simulationMessages: number
  warning: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

function hasCipher(value: unknown): value is CipherRecord {
  const record = asRecord(value)
  return Boolean(
    record &&
      typeof record.ev === 'number' &&
      typeof record.kv === 'number' &&
      record.iv &&
      record.ct,
  )
}

/** 解密单条本地记录；没有 enc 时按明文读取，绝不因失败删除原记录。 */
async function readPlainText(
  store: string,
  row: Record<string, unknown>,
): Promise<{ plain: Record<string, unknown>; reason: string }> {
  if (!hasCipher(row.enc)) return { plain: row, reason: '' }
  const contactId = asString(row.contactId)
  if (!contactId) {
    return { plain: {}, reason: '旧记录缺少联系人标识，无法解密；已保留在本机' }
  }
  try {
    const key = await loadContactKey(contactId)
    const envelope = row.enc
    const aad = recordAad(store, asString(row.id), contactId, envelope.ev, envelope.kv)
    const plain = await decryptJson<unknown>(key, envelope, aad)
    const record = asRecord(plain)
    if (!record) return { plain: {}, reason: '解密结果不是可识别的数据结构；已保留在本机' }
    return { plain: record, reason: '' }
  } catch {
    return { plain: {}, reason: '无法使用本机设备密钥解密；已保留在本机' }
  }
}

async function loadLocalContactNames(vaultReady: boolean): Promise<Record<string, string>> {
  const names: Record<string, string> = {}
  if (!vaultReady) return names
  try {
    const db = await openDatabase()
    const rows = await db.contacts.toArray()
    for (const row of rows) {
      try {
        if (!hasCipher(row.enc)) continue
        const key = await loadContactKey(row.id)
        const plain = await decryptJson<unknown>(
          key,
          row.enc,
          contactAad(row.id, row.enc.kv),
        )
        const record = asRecord(plain)
        const name = asString(record?.displayName)
        if (name) names[row.id] = name
      } catch {
        // 单个联系人名称解密失败不影响其他记录。
      }
    }
  } catch {
    // 联系人名称只用于展示，读取失败不需要阻断迁移。
  }
  return names
}

function personaProfileOf(plain: Record<string, unknown>): Record<string, unknown> {
  const styleProfile = asRecord(plain.styleProfile)
  const traitProfile = asRecord(plain.traitProfile)
  const direct = asRecord(plain.profile)
  return {
    ...(direct ?? {}),
    ...(styleProfile ?? {}),
    ...(traitProfile ? { traitProfile } : {}),
  }
}

function normalizeAdvisorMessages(values: unknown[]): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = []
  for (const value of values) {
    const record = asRecord(value)
    if (!record) continue
    if (record.role !== 'user' && record.role !== 'assistant') continue
    const text = asString(record.text)
    if (!text) continue
    const at =
      asNumber(record.at) ??
      asNumber(record.createdAt) ??
      asNumber(record.created_at) ??
      Date.now()
    messages.push({
      ...record,
      id: asString(record.id) || crypto.randomUUID(),
      role: record.role,
      at,
      text,
    })
  }
  const seen = new Set<string>()
  return messages
    .sort((a, b) => Number(a.at) - Number(b.at))
    .filter((message) => {
      const id = String(message.id)
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
}

export async function detectLegacyData(currentUserId?: string): Promise<LegacySnapshot> {
  const empty: LegacySnapshot = {
    vaultReady: false,
    localContactNames: {},
    personaProfiles: [],
    advisorSessions: [],
    simulationSessions: 0,
    simulationMessages: 0,
    warning: '',
  }

  let vaultReady = true
  try {
    await ensureVault()
  } catch {
    vaultReady = false
  }

  let db
  try {
    db = await openDatabase()
  } catch {
    return { ...empty, vaultReady, warning: '无法打开本机旧数据库，未做任何删除或修改。' }
  }

  const localContactNames = await loadLocalContactNames(vaultReady)
  const [personaRows, sessionRows, messageRows, simulationSessions, simulationMessages] =
    await Promise.all([
      db.personas.toArray(),
      db.advisorSessions.toArray(),
      db.advisorMessages.toArray(),
      db.simulationSessions.count(),
      db.simulationMessages.count(),
    ])

  const personaProfiles: LegacyPersonaProfile[] = []
  for (const row of personaRows) {
    const plainResult = await readPlainText('personas', row)
    const profile = personaProfileOf(plainResult.plain)
    const contactId = asString(row.contactId) || asString(plainResult.plain.contactId) || null
    const contactName =
      asString(plainResult.plain.contactName) ||
      (contactId ? localContactNames[contactId] : '') ||
      '本地联系人'
    const sampleMessageIds = Array.isArray(plainResult.plain.sampleMessageIds)
      ? plainResult.plain.sampleMessageIds.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      : []
    personaProfiles.push({
      legacyId: asString(row.id) || crypto.randomUUID(),
      contactId,
      contactName,
      mode: asString(row.mode) || asString(plainResult.plain.mode) || 'style',
      profile,
      sampleMessageIds,
      source: {
        legacyStore: 'personas',
        legacyMode: asString(row.mode) || asString(plainResult.plain.mode) || 'style',
        legacyVersion:
          typeof plainResult.plain.version === 'number' ? plainResult.plain.version : null,
        disclaimerAcceptedAt: plainResult.plain.disclaimerAcceptedAt ?? null,
        sampleMessageIds,
      },
      legacyUpdatedAt: asNumber(row.updatedAt) ?? asNumber(plainResult.plain.updatedAt),
      status:
        plainResult.reason || Object.keys(profile).length === 0 ? 'unsupported' : 'ok',
      reason:
        plainResult.reason ||
        (Object.keys(profile).length === 0
          ? '旧档案没有可识别的人物表达特征；已保留在本机'
          : ''),
    })
  }

  // 旧消息行可能只保存 sessionId；解密时借用所属会话的联系人密钥。
  const sessionContactIds = new Map<string, string>()
  for (const row of sessionRows) {
    const sessionId = asString(row.id)
    const contactId = asString(row.contactId)
    if (sessionId && contactId) sessionContactIds.set(sessionId, contactId)
  }

  const messagesBySession = new Map<string, Array<Record<string, unknown>>>()
  for (const row of messageRows) {
    const rowSessionId = asString(row.sessionId)
    const rowContactId =
      asString(row.contactId) ||
      (rowSessionId ? (sessionContactIds.get(rowSessionId) ?? '') : '')
    const plainResult = await readPlainText('advisorMessages', {
      ...row,
      contactId: rowContactId,
    })
    if (!plainResult.plain) continue
    const sessionId =
      rowSessionId ||
      asString(plainResult.plain.sessionId) ||
      asString(plainResult.plain.session_id)
    if (!sessionId) continue
    const normalized = normalizeAdvisorMessages([plainResult.plain])
    const list = messagesBySession.get(sessionId) ?? []
    list.push(...normalized)
    messagesBySession.set(sessionId, list)
  }

  const advisorSessions: LegacyAdvisorSession[] = []
  for (const row of sessionRows) {
    const plainResult = await readPlainText('advisorSessions', row)
    const plain = plainResult.plain
    const providedMessages: unknown[] = Array.isArray(plain.messages)
      ? (plain.messages as unknown[])
      : []
    const sessionId = asString(row.id) || asString(plain.id) || crypto.randomUUID()
    const messages = normalizeAdvisorMessages([
      ...providedMessages,
      ...(messagesBySession.get(sessionId) ?? []),
    ])
    const problem = asString(plain.problem ?? plain.title)
    const contactId = asString(row.contactId) || asString(plain.contactId) || null
    const userId = asString(plain.userId) || null
    const reportId = asString(plain.reportId) || null
    const contextKind =
      plain.contextKind === 'report' || plain.contextKind === 'archive' || plain.contextKind === 'none'
        ? plain.contextKind
        : reportId
          ? 'report'
          : 'none'
    const status: 'ok' | 'unsupported' =
      plainResult.reason || !problem || messages.length === 0 ? 'unsupported' : 'ok'
    advisorSessions.push({
      legacyId: sessionId,
      contactId,
      contactName:
        asString(plain.contactName) ||
        (contactId ? localContactNames[contactId] : '') ||
        '未关联联系人',
      userId,
      accountMatch: userId ? userId === currentUserId : null,
      reportId,
      contextKind,
      problem,
      otherMessage: asString(plain.otherMessage),
      intent: asString(plain.intent),
      messages,
      feedback: asRecord(plain.feedback) ?? {},
      createdAt: asNumber(plain.createdAt) ?? asNumber(row.createdAt),
      updatedAt: asNumber(plain.updatedAt) ?? asNumber(row.updatedAt),
      status,
      reason:
        plainResult.reason ||
        (!problem
          ? '旧会话缺少问题内容；已保留在本机'
          : messages.length === 0
            ? '旧会话没有可识别的消息；已保留在本机'
            : ''),
    })
  }

  return {
    vaultReady,
    localContactNames,
    personaProfiles,
    advisorSessions,
    simulationSessions,
    simulationMessages,
    warning: vaultReady ? '' : '本机设备密钥未就绪，部分旧记录无法解密，已原样保留在本机。',
  }
}

/** 本地存在可迁移数据时返回提示；只统计数量，不上传、不删除。 */
export function legacyCounts(snapshot: LegacySnapshot): {
  persona: number
  advisor: number
  unsupported: number
  simulation: number
} {
  return {
    persona: snapshot.personaProfiles.filter((item) => item.status === 'ok').length,
    advisor: snapshot.advisorSessions.filter(
      (item) => item.status === 'ok' && item.accountMatch !== false,
    ).length,
    unsupported:
      snapshot.personaProfiles.filter((item) => item.status !== 'ok').length +
      snapshot.advisorSessions.filter((item) => item.status !== 'ok').length,
    simulation: snapshot.simulationSessions + snapshot.simulationMessages,
  }
}
