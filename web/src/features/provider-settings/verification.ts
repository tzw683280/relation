import type { ProviderId } from '@/constants/providers'
import type { ProviderConfig } from '@/features/provider-settings/storage'
import { outputBudgetFor } from '@/features/analysis/model-params'
import { requestChatCompletion } from '@/features/analysis/provider'

/**
 * 模型可用性检测：使用当前用户自己的 API Key 测试某个模型能否调用。
 *
 * - 全局模型清单由产品统一维护，与这里的检测结果无关；
 * - 检测结果按「用户 + 供应商 + 模型」保存，只代表当前账号；
 * - 结果只存状态与说明，不包含 API Key 或聊天内容。
 */

export type ModelAccessStatus = 'untested' | 'ok' | 'no_permission' | 'quota' | 'error'

export const modelAccessLabels: Record<ModelAccessStatus, string> = {
  untested: '尚未测试当前账号',
  ok: '当前账号连接成功',
  no_permission: '当前账号无调用权限',
  quota: '额度不足或受限',
  error: '测试失败',
}

export interface ModelAccessRecord {
  status: ModelAccessStatus
  message: string
  checkedAt: number | null
}

export const untestedAccess: ModelAccessRecord = {
  status: 'untested',
  message: '',
  checkedAt: null,
}

const STORAGE_KEY = 'relation.model-access.v1'

type AccessStore = Record<string, ModelAccessRecord>

function keyOf(userId: string, providerId: ProviderId, modelId: string): string {
  return `${userId}::${providerId}::${modelId}`
}

function readStore(): AccessStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const store: AccessStore = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const record = value as Record<string, unknown>
      const status = record.status
      if (
        status === 'ok' ||
        status === 'no_permission' ||
        status === 'quota' ||
        status === 'error'
      ) {
        store[key] = {
          status,
          message: typeof record.message === 'string' ? record.message : '',
          checkedAt: typeof record.checkedAt === 'number' ? record.checkedAt : null,
        }
      }
    }
    return store
  } catch {
    return {}
  }
}

function writeStore(store: AccessStore): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
  } catch {
    // 隐私模式下无法持久化检测结果；不影响本次会话使用。
  }
}

export function getModelAccess(
  userId: string,
  providerId: ProviderId,
  modelId: string,
): ModelAccessRecord {
  return readStore()[keyOf(userId, providerId, modelId)] ?? untestedAccess
}

export function listModelAccess(
  userId: string,
  providerId: ProviderId,
): Record<string, ModelAccessRecord> {
  const prefix = `${userId}::${providerId}::`
  const store = readStore()
  const result: Record<string, ModelAccessRecord> = {}
  for (const [key, value] of Object.entries(store)) {
    if (key.startsWith(prefix)) result[key.slice(prefix.length)] = value
  }
  return result
}

export function saveModelAccess(
  userId: string,
  providerId: ProviderId,
  modelId: string,
  record: ModelAccessRecord,
): void {
  const store = readStore()
  store[keyOf(userId, providerId, modelId)] = record
  writeStore(store)
}

/** API Key 变更或删除后，旧的账号检测结果不再有效。 */
export function clearProviderModelAccess(userId: string, providerId: ProviderId): void {
  const prefix = `${userId}::${providerId}::`
  const store = readStore()
  for (const key of Object.keys(store)) {
    if (key.startsWith(prefix)) delete store[key]
  }
  writeStore(store)
}

function classifyMessage(message: string): ModelAccessStatus {
  if (/额度|余额|quota|insufficient|billing|balance/i.test(message)) return 'quota'
  if (/model|模型|not exist|not found|no permission|无权|permission|access denied/i.test(message)) {
    return 'no_permission'
  }
  return 'error'
}

/** 用一次最小请求检测模型可用性；由用户主动触发，结果只对当前账号有效。 */
export async function checkModelAccess(
  config: ProviderConfig,
  model: string,
): Promise<ModelAccessRecord> {
  const checkedAt = Date.now()
  try {
    // 检测请求也用低档：思考预算必须小于输出上限，否则支持 thinking_budget 的供应商会直接 400。
    const probeTokens = Math.max(
      outputBudgetFor(config.providerId, model, 64, 0, 'low'),
      1024,
    )
    const completion = await requestChatCompletion({
      config,
      body: {
        model,
        messages: [{ role: 'user', content: '仅用于检测模型连接，请回复 ok。' }],
        max_tokens: probeTokens,
        stream: false,
      },
      thinkingLevel: 'low',
      timeoutMs: 30_000,
    })

    if (completion.ok) {
      return { status: 'ok', message: '模型调用成功。', checkedAt }
    }
    // HTTP 200 但正文为空/被截断，说明账号有权限，只是内容不可用。
    if (completion.diagnostics.status === 200) {
      return { status: 'ok', message: '接口可调用（本次未返回正文）。', checkedAt }
    }
    if (completion.kind === 'auth') {
      return { status: 'no_permission', message: completion.message, checkedAt }
    }
    if (completion.kind === 'rate_limit') {
      return { status: 'quota', message: completion.message, checkedAt }
    }
    if (completion.diagnostics.status === 402) {
      return { status: 'quota', message: completion.message, checkedAt }
    }
    if (completion.kind === 'http') {
      return {
        status: classifyMessage(completion.message),
        message: completion.message,
        checkedAt,
      }
    }
    return { status: 'error', message: completion.message, checkedAt }
  } catch (cause) {
    return {
      status: 'error',
      message: cause instanceof Error ? cause.message : '模型检测失败',
      checkedAt,
    }
  }
}
