/**
 * 测试用设备凭据存储：在内存里模拟 Windows Credential Manager。
 * 仅在测试文件里通过 `vi.mock('@/lib/device-credentials', ...)` 使用，
 * 不参与生产构建。
 */
export const mockSecrets = new Map<string, string>()

/** 模拟凭据管理器不可用（例如本地引擎未启动）。 */
export const mockStoreState = { failSet: false, failGet: false }

export function mockDeviceCredentialsModule() {
  return {
    credentialKeys: {
      providerApiKey: (providerId: string) => `Relation/provider/${providerId}`,
    },
    getDeviceCredentialStore: () => ({
      kind: 'windows-credential-manager' as const,
      isAvailable: () => Promise.resolve(!mockStoreState.failGet),
      has: (key: string) => {
        if (mockStoreState.failGet) return Promise.reject(new Error('engine down'))
        return Promise.resolve(mockSecrets.has(key))
      },
      get: (key: string) => {
        if (mockStoreState.failGet) return Promise.reject(new Error('engine down'))
        return Promise.resolve(mockSecrets.get(key) ?? null)
      },
      set: (key: string, value: string) => {
        if (mockStoreState.failSet) return Promise.reject(new Error('engine down'))
        mockSecrets.set(key, value)
        return Promise.resolve()
      },
      delete: (key: string) => {
        if (mockStoreState.failSet) return Promise.reject(new Error('engine down'))
        mockSecrets.delete(key)
        return Promise.resolve()
      },
    }),
  }
}
