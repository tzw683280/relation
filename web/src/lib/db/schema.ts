import Dexie, { type Table } from 'dexie'

import type { CipherRecord } from '@/lib/vault/crypto'

/**
 * 数据库结构（Dexie）。
 *
 * - 表数量按 `DATA-MODEL.md` 固定为 20 个，阶段 2 建全表，避免后续每加功能都做结构迁移；
 * - 敏感内容一律放入 `enc`，索引只使用明文元数据；
 * - schemaVersion 与加密信封 `ev`、密钥版本 `kv` 三者独立。
 */

export const RELATION_DB_NAME = 'relation-ai'
export const RELATION_DB_VERSION = 2
export const SCHEMA_VERSION = 1

export type Platform = 'wechat' | 'qq' | 'other'
export type ContactStatus = 'active' | 'deleting' | 'deleted'

export interface ContactStats {
  conversations: number
  messages: number
  firstAt: number | null
  lastAt: number | null
}

export interface Provenance {
  platform: Platform
  importId: string
  sourceFileName: string
  sourceMessageId?: string
  parserId: string
  parserVersion: string
  normalizerVersion: string
  importedAt: number
  userEdited: boolean
  editedAt?: number
  editNote?: string
}

export interface ContactRow {
  id: string
  platform: Platform
  status: ContactStatus
  createdAt: number
  updatedAt: number
  stats: ContactStats
  enc: CipherRecord
}

export interface ConversationRow {
  id: string
  contactId: string
  platform: Platform
  isGroup: boolean
  participantCount: number
  messageCount: number
  firstMessageAt: number | null
  lastMessageAt: number | null
  importIds: string[]
  enc: CipherRecord
}

export interface ParticipantRow {
  id: string
  conversationId: string
  contactId: string | null
  senderKeyHash: string
  isSelf: boolean
  joinedAt?: number | null
  leftAt?: number | null
  enc: CipherRecord
}

export type MessageType =
  | 'text'
  | 'image'
  | 'voice'
  | 'video'
  | 'file'
  | 'sticker'
  | 'link'
  | 'location'
  | 'redpacket'
  | 'recall'
  | 'system'
  | 'other'

export type TimeConfidence =
  | 'exact_ms'
  | 'exact_s'
  | 'exact_minute'
  | 'exact_day'
  | 'inferred'
  | 'missing'

export type DedupStatus = 'unique' | 'suspected' | 'confirmed' | 'restored'

export interface MessageRow {
  id: string
  contactId: string
  conversationId: string
  senderKeyHash: string
  isSelf: boolean
  timestamp: number | null
  timeConfidence: TimeConfidence
  type: MessageType
  contentHash: string
  flags: string[]
  dedup: {
    status: DedupStatus
    duplicateOf?: string
    reason?: 'source_id' | 'composite' | 'manual' | 'incremental_overlap'
  }
  provenance: Provenance
  enc: CipherRecord
}

export interface ContactKeyRow {
  id: string
  kv: number
  wrappedKey: CipherRecord
  createdAt: number
}

export interface VaultKdf {
  id: 'PBKDF2-SHA256'
  iterations: number
  salt: Uint8Array<ArrayBuffer>
}

export interface WrappedKey {
  kv: number
  wrappedDek: CipherRecord
}

export interface VaultMetaRow {
  id: 'vault'
  formatVersion: 1
  keyVersion: number
  kdf: VaultKdf
  wrappedKeys: WrappedKey[]
  wrappedApiKeyKey: CipherRecord
  wrappedHmacKey: CipherRecord
  verifier: CipherRecord
  createdAt: number
  updatedAt: number
}

/** 设备级密钥：无需用户密码，CryptoKey 不可导出，仅保存在本机 IndexedDB。 */
export interface DeviceKeyRow {
  id: 'device'
  kv: number
  dek: CryptoKey
  apiKey: CryptoKey
  hmac: CryptoKey
  createdAt: number
  updatedAt: number
}

export type JobType = 'contact_delete' | 'restore' | 'migration' | 'key_rotation'
export type JobStatus = 'pending' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled'

export interface JobRow {
  id: string
  type: JobType
  status: JobStatus
  contactId?: string
  progress: { current: number; total: number | null; phase: string }
  checkpoint?: string
  errorCode?: string
  createdAt: number
  updatedAt: number
}

export interface UsageLogRow {
  id: string
  providerId: string
  modelName: string
  feature: 'analysis' | 'advisor' | 'persona'
  requestId: string
  promptTokensEst: number
  completionTokensEst: number
  latencyMs: number
  status: 'ok' | 'error' | 'aborted'
  errorCode?: string
  createdAt: number
}

export interface SettingRow {
  key: string
  value: unknown
  updatedAt: number
}

/** 阶段 3+ 实体当前只需要通用结构：主键 + contactId + 加密体。 */
export interface GenericEntityRow {
  id: string
  contactId?: string
  enc?: CipherRecord
  [key: string]: unknown
}

export class RelationDatabase extends Dexie {
  contacts!: Table<ContactRow, string>
  conversations!: Table<ConversationRow, string>
  participants!: Table<ParticipantRow, string>
  messages!: Table<MessageRow, string>
  importJobs!: Table<GenericEntityRow, string>
  reports!: Table<GenericEntityRow, string>
  reportSnapshots!: Table<GenericEntityRow, string>
  evidence!: Table<GenericEntityRow, string>
  personas!: Table<GenericEntityRow, string>
  personaMemories!: Table<GenericEntityRow, string>
  advisorSessions!: Table<GenericEntityRow, string>
  advisorMessages!: Table<GenericEntityRow, string>
  simulationSessions!: Table<GenericEntityRow, string>
  simulationMessages!: Table<GenericEntityRow, string>
  providerConfigs!: Table<GenericEntityRow, string>
  contactKeys!: Table<ContactKeyRow, string>
  vaultMeta!: Table<VaultMetaRow, string>
  deviceKeys!: Table<DeviceKeyRow, string>
  usageLogs!: Table<UsageLogRow, string>
  jobs!: Table<JobRow, string>
  settings!: Table<SettingRow, string>

  constructor(name: string = RELATION_DB_NAME) {
    super(name)
    this.version(RELATION_DB_VERSION).stores({
      contacts: 'id, platform, updatedAt, status',
      conversations: 'id, contactId, [contactId+lastMessageAt], isGroup',
      participants: 'id, conversationId, contactId, senderKeyHash, [conversationId+isSelf]',
      messages:
        'id, contactId, conversationId, [conversationId+timestamp], [contactId+timestamp], contentHash, type, importId',
      importJobs: 'id, contactId, status, createdAt',
      reports: 'id, contactId, [contactId+createdAt], status, snapshotId',
      reportSnapshots: 'id, contactId, createdAt',
      evidence: 'id, reportId, claimId, messageId',
      personas: 'id, contactId, mode, updatedAt',
      personaMemories:
        'id, personaId, contactId, [personaId+status], [personaId+type], [personaId+provenance], contentHash',
      advisorSessions: 'id, contactId, updatedAt, status',
      advisorMessages: 'id, sessionId, contactId, [sessionId+createdAt]',
      simulationSessions: 'id, personaId, contactId, updatedAt, status',
      simulationMessages: 'id, sessionId, contactId, [sessionId+createdAt]',
      providerConfigs: 'id, providerId, featureKey, enabled',
      contactKeys: 'id, kv',
      vaultMeta: 'id',
      usageLogs: 'id, createdAt, feature, status',
      jobs: 'id, type, status, contactId',
      settings: 'key',
    })

    // v2：设备级密钥取代「保险库密码」，无需用户设置/输入任何密码。
    this.version(2).stores({
      deviceKeys: 'id',
    })
  }
}
