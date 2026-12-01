import { z } from 'zod'

import { providerInfo, providerName, type ProviderId } from '@/constants/providers'
import { AppError, errorCodes } from '@/lib/errors'
import { invokeProvider } from '@/lib/device-credentials'
import { logger } from '@/lib/logging/logger'
import type { ProviderConfig } from '@/features/provider-settings/storage'

/** 连接测试只做一次最小请求：不携带任何聊天内容。 */
const TEST_ENDPOINT = '/models'
const TIMEOUT_MS = 15_000

export type ConnectionFailureKind = 'auth' | 'http' | 'cors' | 'timeout' | 'network'

export type ConnectionResult =
  | { ok: true; latencyMs: number; endpoint: string }
  | { ok: false; kind: ConnectionFailureKind; message: string; status?: number }

export { providerName }

export function providerBaseUrl(providerId: ProviderId): string {
  try {
    return providerInfo(providerId).baseUrl
  } catch {
    throw new AppError({
      code: errorCodes.providerUnavailable,
      message: '未知的模型供应商',
    })
  }
}

export function modelsEndpoint(providerId: ProviderId): string {
  return `${providerBaseUrl(providerId)}${TEST_ENDPOINT}`
}

/**
 * 浏览器直连供应商官方接口的连通性测试（MVP）。
 * - 成功：返回延迟；
 * - 401/403：Key 无效；
 * - 404/405：该供应商未提供 /models 探活接口；
 * - fetch 抛错：多为 CORS 或网络不可达，记录类别而不猜测细节。
 */
export async function testProviderConnection(config: ProviderConfig): Promise<ConnectionResult> {
  const url = `${providerBaseUrl(config.providerId)}${TEST_ENDPOINT}`
  const controller = new AbortController()
  const timer = window.setTimeout(() => {
    controller.abort()
  }, TIMEOUT_MS)
  const startedAt = performance.now()

  try {
    const response = config.apiKey
      ? await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${config.apiKey}` },
          signal: controller.signal,
        })
      : await invokeProvider({
          providerId: config.providerId,
          endpoint: 'models',
          signal: controller.signal,
        })
    const latencyMs = Math.round(performance.now() - startedAt)
    logger.info('provider_test_finished', {
      providerId: config.providerId,
      status: response.status,
      durationMs: latencyMs,
    })

    if (response.ok) return { ok: true, latencyMs, endpoint: TEST_ENDPOINT }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        kind: 'auth',
        status: response.status,
        message: '供应商拒绝了该 API Key，请确认填写完整、未过期且有可用额度。',
      }
    }
    if (response.status === 404 || response.status === 405) {
      return {
        ok: false,
        kind: 'http',
        status: response.status,
        message:
          '该供应商未开放 /models 探活接口。首版仅保证 DeepSeek 可测试，其余供应商待逐个实测接入。',
      }
    }
    return {
      ok: false,
      kind: 'http',
      status: response.status,
      message: `供应商返回 HTTP ${response.status}，请稍后重试或查看供应商状态页。`,
    }
  } catch (error) {
    if (controller.signal.aborted) {
      logger.warn('provider_test_timeout', { providerId: config.providerId })
      return {
        ok: false,
        kind: 'timeout',
        message: `请求超过 ${TIMEOUT_MS / 1000} 秒未完成，请检查网络。`,
      }
    }
    const kind: ConnectionFailureKind = error instanceof TypeError ? 'cors' : 'network'
    logger.warn('provider_test_failed', { providerId: config.providerId, status: 0 })
    if (error instanceof AppError) {
      return { ok: false, kind: 'network', message: error.message }
    }
    return {
      ok: false,
      kind,
      message:
        kind === 'cors'
          ? '浏览器无法直接访问该接口，可能被 CORS 拦截。不会自动引入代理服务；若确认无法直连，会在此记录原因再讨论方案。'
          : '网络请求失败，请检查网络连接后重试。',
    }
  } finally {
    window.clearTimeout(timer)
  }
}

export type ModelDiscoveryFailureKind = ConnectionFailureKind | 'unsupported'

export type ModelDiscoveryResult =
  | { ok: true; modelIds: string[]; latencyMs: number }
  | { ok: false; kind: ModelDiscoveryFailureKind; message: string; status?: number }

const discoveryResponseSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1) })).min(1),
})

/**
 * 读取供应商官方模型列表（GET /models）。
 * 失败时不猜测原因：返回明确类别，界面继续使用内置模型清单并显示状态。
 */
export async function fetchProviderModels(
  config: ProviderConfig,
): Promise<ModelDiscoveryResult> {
  const info = providerInfo(config.providerId)
  if (!info.supportsModelDiscovery) {
    return {
      ok: false,
      kind: 'unsupported',
      message: '该供应商未开放模型列表接口，使用内置模型清单。',
    }
  }

  const controller = new AbortController()
  const timer = window.setTimeout(() => {
    controller.abort()
  }, TIMEOUT_MS)
  const startedAt = performance.now()

  try {
    const response = config.apiKey
      ? await fetch(modelsEndpoint(config.providerId), {
          method: 'GET',
          headers: { Authorization: `Bearer ${config.apiKey}` },
          signal: controller.signal,
        })
      : await invokeProvider({
          providerId: config.providerId,
          endpoint: 'models',
          signal: controller.signal,
        })
    const latencyMs = Math.round(performance.now() - startedAt)
    logger.info('model_list_finished', {
      providerId: config.providerId,
      status: response.status,
      durationMs: latencyMs,
    })

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        kind: 'auth',
        status: response.status,
        message: '供应商拒绝了该 API Key，无法读取模型列表。',
      }
    }
    if (response.status === 404 || response.status === 405) {
      return {
        ok: false,
        kind: 'unsupported',
        status: response.status,
        message: '该供应商未开放 /models 接口，使用内置模型清单。',
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        kind: 'http',
        status: response.status,
        message: `模型列表接口返回 HTTP ${response.status}，已保留内置模型清单。`,
      }
    }

    let raw: unknown
    try {
      raw = await response.json()
    } catch {
      return {
        ok: false,
        kind: 'http',
        status: response.status,
        message: '模型列表不是合法 JSON，已保留内置模型清单。',
      }
    }
    const parsed = discoveryResponseSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'http',
        status: response.status,
        message: '模型列表结构不符合预期，已保留内置模型清单。',
      }
    }
    return {
      ok: true,
      modelIds: parsed.data.data.map((item) => item.id),
      latencyMs,
    }
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        kind: 'timeout',
        message: `模型列表请求超过 ${TIMEOUT_MS / 1000} 秒，已保留内置模型清单。`,
      }
    }
    if (error instanceof AppError) {
      return { ok: false, kind: 'network', message: error.message }
    }
    const kind: ModelDiscoveryFailureKind = error instanceof TypeError ? 'cors' : 'network'
    return {
      ok: false,
      kind,
      message:
        kind === 'cors'
          ? '浏览器直连被 CORS 拦截，无法读取模型列表，已保留内置模型清单。'
          : '网络请求失败，无法读取模型列表，已保留内置模型清单。',
    }
  } finally {
    window.clearTimeout(timer)
  }
}
