import { z } from 'zod'

import { credentialKeys, getDeviceCredentialStore } from '@/lib/device-credentials'
import { decryptString, encryptString, openSecretDb } from '@/lib/local-secrets'
import { AppError, errorCodes } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { featureIds, providerIds, type FeatureId, type ProviderId } from '@/constants/providers'
import { filterSupportedModels, isDeprecatedModel } from '@/constants/deprecated-models'

/**
 * 供应商配置：一个供应商一份 API Key，可挂多个模型。
 *
 * API Key 保存在 Windows Credential Manager（经由本机读取引擎），
 * IndexedDB 只保存模型与功能默认模型，不再写入任何密钥。
 * 旧版本把 Key 加密存在 IndexedDB，读取时会先迁移到凭据管理器，
 * 迁移成功后才删除旧副本；失败则保留旧数据并在摘要里标记，绝不静默丢失。
 */

export const providerIdSchema = z.enum(['deepseek', 'zhipu', 'kimi', 'bailian'])
export { providerIds, featureIds }
export type { ProviderId, FeatureId }

const featureDefaultsSchema = z
  .object({
    analysis: z.string().trim().min(1).optional(),
    advisor: z.string().trim().min(1).optional(),
  })
  .optional()

export const providerConfigInputSchema = z
  .object({
    providerId: providerIdSchema,
    apiKey: z.string().trim().max(400, 'API Key 过长').optional().default(''),
    /** 仅更新模型配置，保留凭据管理器中已有的 Key（代理模式下无需把 Key 交给浏览器）。 */
    keepExistingKey: z.boolean().optional(),
    /** 供应商默认模型；与 models 至少提供一个。 */
    model: z.string().trim().max(120, '模型名称过长').optional(),
    models: z.array(z.string().trim().min(1).max(120)).max(60).optional(),
    featureDefaults: featureDefaultsSchema,
  })
  .refine((value) => value.keepExistingKey === true || value.apiKey.length >= 8, {
    message: 'API Key 至少 8 个字符',
    path: ['apiKey'],
  })
  .refine((value) => Boolean(value.model) || (value.models?.length ?? 0) > 0, {
    message: '请填写模型名称',
    path: ['model'],
  })

export type ProviderConfigInput = z.input<typeof providerConfigInputSchema>

const configPayloadSchema = z.object({
  /** 仅用于兼容旧记录；新记录不再写入该字段。 */
  apiKey: z.string().min(1).optional(),
  /** v1 字段：单一模型。 */
  model: z.string().min(1).optional(),
  /** v2 字段：同一 Key 下可切换的模型列表。 */
  models: z.array(z.string().min(1)).optional(),
  featureDefaults: featureDefaultsSchema,
})

export interface FeatureDefaults {
  analysis?: string
  advisor?: string
}

export interface ProviderConfig {
  providerId: ProviderId
  apiKey: string
  /** 当前默认模型。 */
  model: string
  /** 该 Key 下可切换的模型 ID 列表。 */
  models?: readonly string[]
  /** 各功能指定的默认模型。 */
  featureDefaults?: FeatureDefaults
  updatedAt: string
}

/** 密钥实际所在位置；legacy-indexeddb 表示迁移尚未完成。 */
export type KeyStorage = 'credential-manager' | 'legacy-indexeddb'

export interface ProviderConfigSummary {
  providerId: ProviderId
  model: string
  models: readonly string[]
  featureDefaults: FeatureDefaults
  updatedAt: string
  hasKey: true
  keyStorage: KeyStorage
}

interface StoredProviderRecord {
  providerId: ProviderId
  updatedAt: string
  iv: string
  cipher: string
}

const STORE = 'providerConfigs'

async function withStore<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openSecretDb()
  const transaction = db.transaction(STORE, mode)
  return new Promise((resolve, reject) => {
    const request = action(transaction.objectStore(STORE))
    request.onsuccess = () => {
      resolve(request.result)
    }
    request.onerror = () => {
      reject(
        new AppError({
          code: errorCodes.storageUnavailable,
          message: '本地配置文件读写失败',
          cause: request.error,
        }),
      )
    }
  })
}

function normalizeModels(model: string | undefined, models: readonly string[] | undefined): string[] {
  const unique = new Set<string>()
  for (const item of [...(models ?? []), model]) {
    const trimmed = item?.trim()
    if (trimmed) unique.add(trimmed)
  }
  return [...unique]
}

/**
 * 过滤已下线模型：旧配置可以继续保留在本地，但不会进入可选列表，
 * 也不会成为功能默认模型或最终请求使用的模型。
 */
function supportedModels(
  providerId: ProviderId,
  model: string | undefined,
  models: readonly string[] | undefined,
): { model: string; models: string[] } {
  const list = filterSupportedModels(providerId, normalizeModels(model, models))
  const preferred = model?.trim()
  const nextModel = preferred && list.includes(preferred) ? preferred : (list[0] ?? '')
  return { model: nextModel, models: list }
}

function sanitizeFeatureDefaults(
  providerId: ProviderId,
  defaults: Readonly<Partial<Record<FeatureId, string>>> | undefined,
): Partial<Record<FeatureId, string>> {
  const result: Partial<Record<FeatureId, string>> = {}
  for (const [feature, value] of Object.entries(defaults ?? {})) {
    const trimmed = value?.trim()
    if (!trimmed || isDeprecatedModel(providerId, trimmed)) continue
    result[feature as FeatureId] = trimmed
  }
  return result
}

const NOT_AVAILABLE =
  '无法访问 Windows 凭据管理器：请确认本机助手已运行并与当前账号配对'

function secretName(providerId: ProviderId): string {
  return credentialKeys.providerApiKey(providerId)
}

/** 写入并由引擎校验，确保确实落到 Credential Manager，而不是“看起来成功”。 */
async function writeSecret(providerId: ProviderId, apiKey: string): Promise<void> {
  try {
    await getDeviceCredentialStore().set(secretName(providerId), apiKey)
  } catch (error) {
    // 引擎给出的具体原因（未运行/令牌失效/校验失败）优先展示，避免只剩一句笼统提示。
    if (error instanceof AppError && error.message) throw error
    throw new AppError({
      code: errorCodes.storageUnavailable,
      message: NOT_AVAILABLE,
      cause: error,
    })
  }
}

async function readSecret(providerId: ProviderId): Promise<{ value: string | null; error: unknown }> {
  try {
    const value = await getDeviceCredentialStore().get(secretName(providerId))
    return { value: value && value.length > 0 ? value : null, error: null }
  } catch (error) {
    return { value: null, error }
  }
}

/** 只确认 Key 是否存在，不读取明文。 */
async function hasSecret(providerId: ProviderId): Promise<boolean> {
  return getDeviceCredentialStore().has(secretName(providerId))
}

/** 引擎支持代理时，浏览器不再需要明文 Key。 */
function proxyEnabled(): boolean {
  return getDeviceCredentialStore().capabilities?.proxyProviderRequests === true
}

/** 删除并确认已不存在；引擎不可用时抛错，避免“以为删了”。 */
async function removeSecret(providerId: ProviderId): Promise<void> {
  try {
    const store = getDeviceCredentialStore()
    await store.delete(secretName(providerId))
    if (await store.has(secretName(providerId))) throw new Error('凭据仍然存在')
  } catch (error) {
    if (error instanceof AppError && error.message) throw error
    throw new AppError({
      code: errorCodes.storageUnavailable,
      message: NOT_AVAILABLE,
      cause: error,
    })
  }
}

/** 把旧记录里的明文 Key 去掉，只保留模型配置。 */
async function rewriteWithoutKey(
  providerId: ProviderId,
  record: StoredProviderRecord,
  payload: z.infer<typeof configPayloadSchema>,
): Promise<string> {
  const updatedAt = new Date().toISOString()
  const encrypted = await encryptString(
    JSON.stringify({
      model: payload.model,
      models: payload.models,
      featureDefaults: payload.featureDefaults ?? {},
    }),
  )
  await withStore('readwrite', (store) =>
    store.put({ ...record, providerId, updatedAt, iv: encrypted.iv, cipher: encrypted.data }),
  )
  logger.info('provider_key_migrated', { providerId })
  return updatedAt
}

/**
 * 读取已保存的模型配置载荷（不读取、不写回 API Key）。
 * 解密或解析失败时返回 null，由调用方决定是否继续，避免把读取失败误报成 Key 无效。
 */
async function readStoredPayload(
  providerId: ProviderId,
): Promise<z.infer<typeof configPayloadSchema> | null> {
  const record = await withStore<StoredProviderRecord | undefined>(
    'readonly',
    (store) => store.get(providerId) as IDBRequest<StoredProviderRecord | undefined>,
  )
  if (!record) return null
  try {
    const plain = await decryptString({ iv: record.iv, data: record.cipher })
    const parsed = configPayloadSchema.safeParse(JSON.parse(plain))
    return parsed.success ? parsed.data : null
  } catch {
    logger.warn('provider_config_payload_unreadable', { providerId })
    return null
  }
}

/**
 * 切换某功能的默认供应商后，清掉其它供应商上同名功能的旧默认。
 * 只重写本地模型配置载荷，不接触凭据管理器，也不改动模型列表。
 * 否则解析时会先命中旧供应商，导致切换看起来没有生效。
 */
async function clearFeatureDefaultFromOtherProviders(
  feature: FeatureId,
  keepProviderId: ProviderId,
): Promise<void> {
  for (const providerId of providerIds) {
    if (providerId === keepProviderId) continue
    try {
      const record = await withStore<StoredProviderRecord | undefined>(
        'readonly',
        (store) => store.get(providerId) as IDBRequest<StoredProviderRecord | undefined>,
      )
      if (!record) continue
      const payload = configPayloadSchema.safeParse(
        JSON.parse(await decryptString({ iv: record.iv, data: record.cipher })),
      )
      if (!payload.success) continue
      const current = payload.data.featureDefaults ?? {}
      if (!current[feature]) continue
      const next: Partial<Record<FeatureId, string>> = { ...current }
      delete next[feature]
      const { model, models } = supportedModels(
        providerId,
        payload.data.model,
        payload.data.models,
      )
      const encrypted = await encryptString(JSON.stringify({ model, models, featureDefaults: next }))
      const updatedAt = new Date().toISOString()
      await withStore('readwrite', (store) =>
        store.put({ ...record, providerId, updatedAt, iv: encrypted.iv, cipher: encrypted.data }),
      )
      logger.info('provider_feature_default_cleared', { providerId, feature })
    } catch {
      // 单个供应商清理失败不阻塞切换；解析仍会优先使用刚保存的目标供应商之外的显式配置。
      logger.warn('provider_feature_default_clear_failed', { providerId, feature })
    }
  }
}

export async function saveProviderConfig(
  input: ProviderConfigInput,
): Promise<ProviderConfigSummary> {
  const parsed = providerConfigInputSchema.safeParse(input)
  if (!parsed.success) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: parsed.error.issues[0]?.message ?? '供应商配置格式不正确',
    })
  }

  const { providerId, apiKey } = parsed.data
  const keepExistingKey = parsed.data.keepExistingKey === true
  const { model, models } = supportedModels(providerId, parsed.data.model, parsed.data.models)
  if (models.length === 0) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: '所选模型已下线，请选择当前受支持的模型',
    })
  }
  // 未显式传入功能默认模型时（例如只编辑供应商卡片），沿用已有配置，
  // 不能因为一次模型列表保存就清空关系分析 / 沟通顾问的默认模型。
  const featureDefaults =
    parsed.data.featureDefaults === undefined
      ? sanitizeFeatureDefaults(providerId, (await readStoredPayload(providerId))?.featureDefaults)
      : sanitizeFeatureDefaults(providerId, parsed.data.featureDefaults)

  const updatedAt = new Date().toISOString()
  logger.info('provider_config_save_started', { providerId, models: models.length })
  try {
    if (keepExistingKey) {
      // 只更新模型配置：确认本机确有 Key，但不读取、不重写明文。
      if (!(await hasSecret(providerId))) {
        throw new AppError({
          code: errorCodes.validationFailed,
          message: '本机没有可保留的 API Key，请重新填写',
        })
      }
    } else {
      // 先写凭据管理器并校验，成功后才写本地模型配置。
      await writeSecret(providerId, apiKey)
    }
    const payload = await encryptString(
      JSON.stringify({ model, models, featureDefaults }),
    )
    const record: StoredProviderRecord = {
      providerId,
      updatedAt,
      iv: payload.iv,
      cipher: payload.data,
    }
    await withStore('readwrite', (store) => store.put(record))

    // 回读确认已真正持久化，而不是只在内存里“看起来保存成功”。
    const saved = await withStore<StoredProviderRecord | undefined>(
      'readonly',
      (store) => store.get(providerId) as IDBRequest<StoredProviderRecord | undefined>,
    )
    if (!saved || saved.updatedAt !== updatedAt) {
      throw new AppError({
        code: errorCodes.storageUnavailable,
        message: '本地配置写入后回读失败，请重试',
      })
    }
    logger.info('provider_config_saved', { providerId, models: models.length })
  } catch (error) {
    logger.warn('provider_config_save_failed', { providerId })
    throw error
  }
  return {
    providerId,
    model,
    models,
    featureDefaults,
    updatedAt,
    hasKey: true,
    keyStorage: 'credential-manager',
  }
}

interface LoadedConfig {
  config: ProviderConfig
  keyStorage: KeyStorage
}

async function loadProviderConfigWithStorage(
  providerId: ProviderId,
): Promise<LoadedConfig | null> {
  const record = await withStore<StoredProviderRecord | undefined>(
    'readonly',
    (store) => store.get(providerId) as IDBRequest<StoredProviderRecord | undefined>,
  )
  if (!record) {
    // 没有模型配置时，即使凭据管理器里残留 Key 也视为未配置。
    return null
  }

  let plain: string
  try {
    plain = await decryptString({ iv: record.iv, data: record.cipher })
  } catch (error) {
    logger.warn('provider_config_decrypt_failed', { providerId })
    throw error
  }
  let raw: unknown
  try {
    raw = JSON.parse(plain)
  } catch (error) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: '本地供应商配置已损坏',
      cause: error,
    })
  }

  const parsed = configPayloadSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError({ code: errorCodes.validationFailed, message: '本地供应商配置已损坏' })
  }

  const legacyKey = parsed.data.apiKey ?? null
  let apiKey = ''
  let keyStorage: KeyStorage = 'credential-manager'
  let updatedAt = record.updatedAt
  let hasKey = false

  if (legacyKey) {
    // 迁移旧 Key：写入并校验成功后才删除旧副本；成功后就地清空内存副本，
    // 后续请求统一走本机助手代理，不再让浏览器持有明文。
    try {
      await writeSecret(providerId, legacyKey)
      updatedAt = await rewriteWithoutKey(providerId, record, parsed.data)
      apiKey = ''
    } catch {
      apiKey = legacyKey
      keyStorage = 'legacy-indexeddb'
      logger.warn('provider_key_migration_failed', { providerId })
    }
    hasKey = true
  } else if (proxyEnabled()) {
    // 本地引擎可代理请求：只确认 Key 是否存在，不读取明文。
    try {
      hasKey = await hasSecret(providerId)
    } catch (error) {
      logger.warn('provider_secret_unreadable', { providerId })
      throw new AppError({
        code: errorCodes.storageUnavailable,
        message:
          '无法读取本机凭据管理器中的 API Key：请确认本机助手已运行并与当前账号配对，然后点击重试。',
        cause: error,
        retryable: true,
      })
    }
  } else {
    const secret = await readSecret(providerId)
    if (!secret.value && secret.error) {
      // 凭据读取失败不能被当成“未配置”或“Key 无效”，否则用户会误以为需要重新录入。
      logger.warn('provider_secret_unreadable', { providerId })
      throw new AppError({
        code: errorCodes.storageUnavailable,
        message:
          '无法读取本机凭据管理器中的 API Key：请确认本机助手已运行并与当前账号配对，然后点击重试。',
        cause: secret.error,
        retryable: true,
      })
    }
    apiKey = secret.value ?? ''
    hasKey = Boolean(apiKey)
  }

  if (!hasKey) return null

  const { model, models } = supportedModels(providerId, parsed.data.model, parsed.data.models)
  logger.info('provider_config_loaded', { providerId, keyStorage })
  return {
    config: {
      providerId,
      apiKey,
      model,
      models,
      featureDefaults: sanitizeFeatureDefaults(providerId, parsed.data.featureDefaults),
      updatedAt,
    },
    keyStorage,
  }
}

export async function loadProviderConfig(providerId: ProviderId): Promise<ProviderConfig | null> {
  const loaded = await loadProviderConfigWithStorage(providerId)
  return loaded?.config ?? null
}

export interface ProviderConfigReadResult {
  summaries: Partial<Record<ProviderId, ProviderConfigSummary>>
  /** 本地记录存在但因凭据服务/解密失败而无法读取的供应商。 */
  unreadable: ProviderId[]
  /**
   * 本机凭据里仍有 Key，但当前页面地址下没有对应配置。
   * 典型原因是开发地址从 localhost 变成 127.0.0.1（浏览器本地存储按 origin 隔离）。
   */
  orphaned: ProviderId[]
}

export async function readProviderConfigs(): Promise<ProviderConfigReadResult> {
  const summaries: Partial<Record<ProviderId, ProviderConfigSummary>> = {}
  const unreadable: ProviderId[] = []
  const orphaned: ProviderId[] = []
  for (const providerId of providerIdSchema.options) {
    try {
      const loaded = await loadProviderConfigWithStorage(providerId)
      if (!loaded) {
        // 没有本地配置时，再确认凭据管理器是否仍有 Key；用于识别 origin 变化而非密钥损坏。
        // 凭据服务本身不可用时不在这里推断，避免把“未配置”误报成异常。
        try {
          if (await hasSecret(providerId)) orphaned.push(providerId)
        } catch {
          // 忽略：已配置供应商的读取失败会在下面的加载分支记录为 unreadable。
        }
        continue
      }
      summaries[providerId] = {
        providerId,
        model: loaded.config.model,
        models: loaded.config.models ?? [],
        featureDefaults: loaded.config.featureDefaults ?? {},
        updatedAt: loaded.config.updatedAt,
        hasKey: true,
        keyStorage: loaded.keyStorage,
      }
    } catch {
      // 单条配置损坏不应阻塞其它供应商；日志只记录 providerId 与错误码。
      unreadable.push(providerId)
      logger.warn('provider_config_unreadable', { providerId })
    }
  }
  return { summaries, unreadable, orphaned }
}

export async function listProviderConfigSummaries(): Promise<
  Partial<Record<ProviderId, ProviderConfigSummary>>
> {
  return (await readProviderConfigs()).summaries
}



export async function deleteProviderConfig(providerId: ProviderId): Promise<void> {
  logger.info('provider_config_delete_started', { providerId })
  try {
    await removeSecret(providerId)
    await withStore('readwrite', (store) => store.delete(providerId))
    // 回读确认记录已不存在，避免把失败当成删除成功。
    const remaining = await withStore<StoredProviderRecord | undefined>(
      'readonly',
      (store) => store.get(providerId) as IDBRequest<StoredProviderRecord | undefined>,
    )
    if (remaining) {
      throw new AppError({
        code: errorCodes.storageUnavailable,
        message: '本地配置删除后仍然存在，请刷新页面后重试',
      })
    }
    logger.info('provider_config_deleted', { providerId })
  } catch (error) {
    logger.warn('provider_config_delete_failed', { providerId })
    throw error
  }
}

export interface FeatureSelection {
  providerId: ProviderId
  model: string
}

/**
 * 解析某功能的默认模型：
 * 1. 显式配置了该功能的供应商优先；
 * 2. 否则回退到第一个已配置供应商的默认模型；
 * 3. 完全没有配置时返回 null。
 */
export async function resolveFeatureSelection(feature: FeatureId): Promise<FeatureSelection | null> {
  let fallback: FeatureSelection | null = null
  for (const providerId of providerIds) {
    try {
      const config = await loadProviderConfig(providerId)
      if (!config) continue
      const explicit = config.featureDefaults?.[feature]?.trim()
      // 显式指定的模型若已下线则忽略，不静默回退到旧模型。
      if (explicit && !isDeprecatedModel(providerId, explicit)) {
        return { providerId, model: explicit }
      }
      if (config.model && !isDeprecatedModel(providerId, config.model)) {
        fallback ??= { providerId, model: config.model }
      }
    } catch {
      logger.warn('feature_selection_unreadable', { providerId })
    }
  }
  return fallback
}

/** 针对某功能设置默认模型；写入对应供应商的加密配置。 */
export async function setFeatureDefault(
  feature: FeatureId,
  selection: FeatureSelection,
): Promise<ProviderConfigSummary> {
  const config = await loadProviderConfig(selection.providerId)
  if (!config) {
    throw new AppError({
      code: errorCodes.providerUnavailable,
      message: '该供应商尚未配置 API Key',
    })
  }
  const model = selection.model.trim()
  if (!model) {
    throw new AppError({ code: errorCodes.validationFailed, message: '请选择模型' })
  }
  if (isDeprecatedModel(selection.providerId, model)) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: '该模型已下线，请选择当前受支持的模型',
    })
  }
  if (config.models && config.models.length > 0 && !config.models.includes(model)) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: '该模型不在当前供应商的可用模型列表中',
    })
  }

  const summary = await saveProviderConfig({
    providerId: selection.providerId,
    // 代理模式下 loadProviderConfig 不返回明文 Key，此时只保留凭据管理器中已有的 Key，
    // 不能把空字符串当成“重新填写 Key”，否则会触发 Key 长度校验失败。
    apiKey: config.apiKey || undefined,
    keepExistingKey: config.apiKey.length === 0,
    model: config.model,
    models: config.models ? [...config.models] : undefined,
    featureDefaults: { ...config.featureDefaults, [feature]: model },
  })
  // 同一功能只能有一个显式默认；清掉其它供应商上的旧值，避免按供应商顺序解析时命中旧配置。
  await clearFeatureDefaultFromOtherProviders(feature, selection.providerId)
  return summary
}

/** 读取三个功能当前解析到的默认模型，用于界面展示。 */
export async function loadFeatureSelections(): Promise<
  Partial<Record<FeatureId, FeatureSelection>>
> {
  const result: Partial<Record<FeatureId, FeatureSelection>> = {}
  for (const feature of featureIds) {
    const selection = await resolveFeatureSelection(feature)
    if (selection) result[feature] = selection
  }
  return result
}

/** 仅测试使用：清空本地敏感配置（保留设备密钥）。 */
export async function clearProviderConfigsForTests(): Promise<void> {
  await withStore('readwrite', (store) => store.clear())
}
