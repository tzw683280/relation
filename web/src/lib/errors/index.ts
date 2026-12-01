/**
 * 统一错误码。所有面向用户的失败都必须落到一个已登记的错误码上，
 * 便于 UI 给出稳定文案、日志保持脱敏、测试断言具体分支。
 */
export const errorCodes = {
  unknown: 'E_UNKNOWN',
  envInvalid: 'E_ENV_INVALID',
  validationFailed: 'E_VALIDATION_FAILED',
  storageUnavailable: 'E_STORAGE_UNAVAILABLE',
  vaultLocked: 'E_VAULT_LOCKED',
  vaultNotReady: 'E_VAULT_NOT_READY',
  vaultUnlockFailed: 'E_VAULT_UNLOCK_FAILED',
  cryptoFailed: 'E_CRYPTO_FAILED',
  databaseUnsupported: 'E_DATABASE_UNSUPPORTED',
  backupInvalid: 'E_BACKUP_INVALID',
  backupDecryptFailed: 'E_BACKUP_DECRYPT_FAILED',
  importFailed: 'E_IMPORT_FAILED',
  consentRequired: 'E_CONSENT_REQUIRED',
  providerUnavailable: 'E_PROVIDER_UNAVAILABLE',
  networkFailed: 'E_NETWORK_FAILED',
  rateLimited: 'E_RATE_LIMITED',
  notFound: 'E_NOT_FOUND',
  featureNotReady: 'E_FEATURE_NOT_READY',
  analysisFormatInvalid: 'E_ANALYSIS_FORMAT_INVALID',
  analysisInsufficientData: 'E_ANALYSIS_INSUFFICIENT_DATA',
  authRequired: 'E_AUTH_REQUIRED',
  authFailed: 'E_AUTH_FAILED',
  engineUnavailable: 'E_ENGINE_UNAVAILABLE',
  assistantUnavailable: 'E_ASSISTANT_UNAVAILABLE',
  assistantUnpaired: 'E_ASSISTANT_UNPAIRED',
  assistantAccountMismatch: 'E_ASSISTANT_ACCOUNT_MISMATCH',
  importInvalid: 'E_IMPORT_INVALID',
} as const

export type ErrorCode = (typeof errorCodes)[keyof typeof errorCodes]

/** 面向用户的中性文案：不包含堆栈、内部标识或敏感上下文。 */
export const userMessages: Record<ErrorCode, string> = {
  E_UNKNOWN: '发生了未预期的错误，请重试。若持续出现，请查看帮助页。',
  E_ENV_INVALID: '应用配置无效，请检查环境变量后重新启动。',
  E_VALIDATION_FAILED: '数据格式不符合预期，已阻止写入以保护现有数据。',
  E_STORAGE_UNAVAILABLE: '本地存储不可用，可能处于隐私模式或空间不足。',
  E_VAULT_LOCKED: '本地加密存储暂时不可用，请刷新页面重试。',
  E_VAULT_NOT_READY: '本地加密存储尚未就绪，请稍候再试。',
  E_VAULT_UNLOCK_FAILED: '本地加密存储初始化失败，请刷新页面重试。',
  E_CRYPTO_FAILED: '解密失败，数据可能已损坏或被篡改。',
  E_DATABASE_UNSUPPORTED: '本地数据库版本高于当前应用，请使用新版应用或从备份恢复。',
  E_BACKUP_INVALID: '备份文件不完整或格式无效，未写入任何数据。',
  E_BACKUP_DECRYPT_FAILED: '备份密码不正确，或备份内容已损坏。',
  E_IMPORT_FAILED: '导入未完成，可重试；已解析的内容不会丢失。',
  E_CONSENT_REQUIRED: '本次请求需要你的明确授权后才能发送。',
  E_PROVIDER_UNAVAILABLE: '所选模型供应商当前不可用。',
  E_NETWORK_FAILED: '网络请求失败，请检查网络或供应商是否允许浏览器直连。',
  E_RATE_LIMITED: '请求过于频繁，请稍后再试。',
  E_NOT_FOUND: '没有找到对应的内容。',
  E_FEATURE_NOT_READY: '该功能尚未在当前阶段开放。',
  E_ANALYSIS_FORMAT_INVALID: '模型返回的结果不符合约定结构或缺少可核对的证据，已阻止展示。',
  E_ANALYSIS_INSUFFICIENT_DATA: '可用于分析的聊天记录不足，未调用模型，也不会生成编造的结论。',
  E_AUTH_REQUIRED: '请先登录 Relation 账号后再继续。',
  E_AUTH_FAILED: '登录失败：邮箱或密码不正确，或会话已过期。',
  E_ENGINE_UNAVAILABLE: '本地微信读取引擎未就绪：请确认引擎已启动，且微信已登录。',
  E_ASSISTANT_UNAVAILABLE: '未检测到 Relation Windows 本地助手。请安装并启动助手后点击重新检测。',
  E_ASSISTANT_UNPAIRED: '本机助手尚未与当前账号配对，请先在页面中完成连接。',
  E_ASSISTANT_ACCOUNT_MISMATCH: '当前登录账号与本机助手绑定的账号不一致，请切换账号或重新配对。',
  E_IMPORT_INVALID: '文件内容无法识别为受支持的聊天记录格式。',
}

export interface AppErrorInit {
  code: ErrorCode
  /** 仅用于开发与日志的内部说明，不会直接展示给用户。 */
  message?: string
  cause?: unknown
  /** 白名单内的非敏感上下文，例如 requestId / store / operation。 */
  context?: Record<string, string | number | boolean>
  retryable?: boolean
}

export class AppError extends Error {
  readonly code: ErrorCode
  readonly context?: Record<string, string | number | boolean>
  readonly retryable: boolean

  constructor(init: AppErrorInit) {
    super(init.message ?? userMessages[init.code], { cause: init.cause })
    this.name = 'AppError'
    this.code = init.code
    this.context = init.context
    this.retryable = init.retryable ?? false
  }

  get userMessage(): string {
    return userMessages[this.code]
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError
}

export function toAppError(error: unknown, fallbackCode: ErrorCode = errorCodes.unknown): AppError {
  if (isAppError(error)) return error
  if (error instanceof Error) {
    return new AppError({ code: fallbackCode, message: error.message, cause: error })
  }
  return new AppError({ code: fallbackCode, cause: error })
}

export interface SafeErrorView {
  code: ErrorCode
  title: string
  message: string
  retryable: boolean
}

/** 生成可直接渲染的错误视图：丢弃 cause / stack，避免把内部细节带到界面。 */
export function sanitizeError(
  error: unknown,
  fallbackCode: ErrorCode = errorCodes.unknown,
): SafeErrorView {
  const appError = toAppError(error, fallbackCode)
  return {
    code: appError.code,
    title: '操作未完成',
    message: appError.userMessage,
    retryable: appError.retryable,
  }
}
