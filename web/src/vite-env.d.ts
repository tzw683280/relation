/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DEMO_MODE?: string
  readonly VITE_DEV_LOCAL_TOKEN?: string
  readonly VITE_APP_NAME?: string
  readonly VITE_API_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

interface Window {
  /** 部署后可由 dist/runtime-config.js 覆盖 API 地址。 */
  __RELATION_CONFIG__?: {
    apiBaseUrl?: string
  }
  /** Launcher 注入的本机微信助手地址（端口协商后可能不是默认端口）。 */
  __RELATION_ENGINE_URL__?: string
}
