import { apiRequest } from '@/lib/api-client'
import { currentToken } from '@/features/auth/store'

/**
 * 非敏感用户设置（主题等）云端同步。
 * API Key 永远不会进入这里：服务端会拒绝包含凭据类字段的设置。
 */

export async function loadCloudSettings(): Promise<Record<string, unknown> | null> {
  const token = currentToken()
  if (!token) return null
  try {
    const data = await apiRequest<{ settings: Record<string, unknown> }>('/api/v1/settings', {
      token,
    })
    return data.settings ?? {}
  } catch {
    return null
  }
}

export async function saveCloudSettings(
  settings: Record<string, unknown>,
): Promise<boolean> {
  const token = currentToken()
  if (!token) return false
  try {
    await apiRequest('/api/v1/settings', { method: 'PUT', token, body: settings })
    return true
  } catch {
    return false
  }
}
