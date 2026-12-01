import { currentToken } from '@/features/auth/store'
import { AppError, errorCodes } from '@/lib/errors'
import {
  getAssistantStatus,
  invokeLocalProvider,
  localRequest,
} from '@/lib/local-assistant/client'

/**
 * 设备级凭据存储。
 *
 * 真正的密钥保存在 Windows Credential Manager，由本机助手读写；
 * 浏览器只持有短期本机会话，API Key 不经过 Relation 云端，也不写入 localStorage。
 * 助手不可用或未配对时所有操作直接失败，绝不回退到明文或浏览器存储。
 */
export interface DeviceCredentialStore {
  /** 存储后端标识，便于界面如实展示当前能力。 */
  readonly kind: 'windows-credential-manager' | 'unavailable'
  /**
   * 是否支持由本机助手代理模型请求。
   * 支持时前端不再读取明文 Key，供应商请求统一走本机代理。
   */
  readonly capabilities?: { proxyProviderRequests: boolean }
  isAvailable(): Promise<boolean>
  /** 只判断是否存在，不把明文 Key 返回给调用方。 */
  has(key: string): Promise<boolean>
  get(key: string): Promise<string | null>
  set(key: string, secret: string): Promise<void>
  delete(key: string): Promise<void>
}

/** 凭据键名集中定义，与助手侧 `Relation/*` 命名空间保持一致。 */
export const credentialKeys = {
  providerApiKey: (providerId: string) => `Relation/provider/${providerId}`,
} as const

function authToken(): string {
  const token = currentToken()
  if (!token) {
    throw new AppError({ code: errorCodes.authRequired })
  }
  return token
}

async function call<T>(
  key: string,
  init: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    value?: string
    suffix?: '/presence' | '/verify'
  },
): Promise<T> {
  const path = `/secrets/${encodeURIComponent(key)}${init.suffix ?? ''}`
  return localRequest<T>(path, {
    method: init.method,
    body: init.value === undefined ? undefined : { value: init.value },
    token: authToken(),
  })
}

export const deviceCredentialStore: DeviceCredentialStore = {
  kind: 'windows-credential-manager',
  capabilities: { proxyProviderRequests: true },
  async isAvailable() {
    const status = await getAssistantStatus()
    return (
      status.reachable &&
      status.paired &&
      status.credentialStore === 'available'
    )
  },
  async has(key) {
    const data = await call<{ present: boolean }>(key, { method: 'GET', suffix: '/presence' })
    return data.present === true
  },
  get() {
    // 助手不向页面返回明文 Key；存在性用 has()，调用走 invokeProvider()。
    return Promise.reject(
      new AppError({
        code: errorCodes.storageUnavailable,
        message: '浏览器不能读取明文 API Key，请通过本机助手使用凭据',
      }),
    )
  },
  async set(key, secret) {
    await call(key, { method: 'PUT', value: secret })
    // 由助手在进程内比对，确认确实写入 Credential Manager，而不是“看起来成功”。
    const result = await call<{ matches: boolean }>(key, {
      method: 'POST',
      value: secret,
      suffix: '/verify',
    })
    if (!result.matches) {
      throw new AppError({
        code: errorCodes.assistantUnavailable,
        message: '凭据写入后校验失败，请重新保存',
      })
    }
  },
  async delete(key) {
    await call(key, { method: 'DELETE' })
  },
}

/** 获取当前设备的凭据存储实现。 */
export function getDeviceCredentialStore(): DeviceCredentialStore {
  return deviceCredentialStore
}

export interface ProviderInvokeInput {
  providerId: string
  endpoint: 'chat' | 'models'
  payload?: unknown
  signal?: AbortSignal
}

/**
 * 通过本机助手代理模型请求：Key 只在助手内读取，浏览器最多只拿到供应商响应。
 * 只允许固定供应商与固定端点，助手不会接受任意 URL。
 */
export async function invokeProvider(input: ProviderInvokeInput): Promise<Response> {
  return invokeLocalProvider(input, authToken())
}
