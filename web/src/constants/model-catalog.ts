import { isDeprecatedModel } from '@/constants/deprecated-models'
import { providerIds, type ProviderId } from '@/constants/providers'

/**
 * 统一模型元数据。
 *
 * 诚实性约束：
 * - 模型清单由 Relation 统一维护，随产品代码发布，所有用户看到一致的模型 ID 与能力信息；
 * - 模型 ID 与上下文/能力来自官方资料，是否可调用取决于当前用户自己的 API Key 与账号权限；
 * - 模型清单不会因为某个用户测试失败而被全局删除或禁用。
 */

export type ModelSource = 'official' | 'bailian' | 'local'
export type ModelModality = 'text' | 'image'

export const sourceLabel: Record<ModelSource, string> = {
  official: '官方直连',
  bailian: '百炼渠道',
  local: '内置清单',
}

export interface ModelMeta {
  readonly provider: ProviderId
  /** 实际 API model ID。 */
  readonly modelId: string
  readonly displayName: string
  readonly description: string
  readonly contextWindow?: number
  /** 官方当前政策为免费调用；仅按官方价格页标记，不推测。 */
  readonly isFree?: boolean
  readonly inputModalities: readonly ModelModality[]
  readonly supportsThinking: boolean
  readonly supportsStructuredOutput: boolean
  readonly source: ModelSource
}

function textModel(
  provider: ProviderId,
  modelId: string,
  displayName: string,
  description: string,
  extra: Partial<
    Pick<
      ModelMeta,
      'contextWindow' | 'isFree' | 'supportsThinking' | 'supportsStructuredOutput' | 'source'
    >
  > = {},
): ModelMeta {
  return {
    provider,
    modelId,
    displayName,
    description,
    inputModalities: ['text'],
    supportsThinking: extra.supportsThinking ?? false,
    supportsStructuredOutput: extra.supportsStructuredOutput ?? true,
    source: extra.source ?? (provider === 'bailian' ? 'bailian' : 'local'),
    ...(extra.contextWindow === undefined ? {} : { contextWindow: extra.contextWindow }),
    ...(extra.isFree === true ? { isFree: true } : {}),
  }
}

/** 本地模型清单：按需求列出的候选 ID，必须经官方接口或实测后才能标记为已验证。 */
const localCatalog: readonly ModelMeta[] = [
  // DeepSeek
  textModel(
    'deepseek',
    'deepseek-flash',
    'DeepSeek Flash',
    'DeepSeek-V4.1-Flash，低延迟通用模型。',
    {
      contextWindow: 1_000_000,
    },
  ),
  textModel('deepseek', 'deepseek-v4-pro', 'DeepSeek V4 Pro', '旗舰推理与长文模型，成本更高。', {
    contextWindow: 1_000_000,
    supportsThinking: true,
  }),

  // 智谱 GLM（仅文本模型；视觉模型不进入文本列表）
  textModel('zhipu', 'glm-5.3', 'GLM-5.3', '智谱旗舰文本模型。', { contextWindow: 1_000_000 }),
  textModel('zhipu', 'glm-5.2', 'GLM-5.2', '上一代旗舰文本模型。', { contextWindow: 1_000_000 }),
  textModel('zhipu', 'glm-5.1', 'GLM-5.1', '通用文本模型。', { contextWindow: 200_000 }),
  textModel('zhipu', 'glm-4.7', 'GLM-4.7', '成熟稳定的通用文本模型。', { contextWindow: 200_000 }),
  textModel('zhipu', 'glm-4.7-flash', 'GLM-4.7-Flash', '官方免费调用的轻量混合思考模型。', {
    contextWindow: 200_000,
    supportsThinking: true,
    isFree: true,
  }),
  textModel('zhipu', 'glm-4.6', 'GLM-4.6', '通用文本模型。', { contextWindow: 200_000 }),

  // Kimi
  textModel('kimi', 'kimi-k3.1-pro', 'Kimi K3.1 Pro', '月之暗面旗舰模型，擅长长文档。', {
    contextWindow: 1_000_000,
    supportsThinking: true,
  }),
  textModel('kimi', 'kimi-k3', 'Kimi K3', '通用长上下文模型。', { contextWindow: 1_000_000 }),
  textModel('kimi', 'kimi-k2.6', 'Kimi K2.6', '长上下文通用模型。', { contextWindow: 256_000 }),
  textModel('kimi', 'kimi-k2.5', 'Kimi K2.5', '长上下文通用模型。', { contextWindow: 262_144 }),

  // 阿里云百炼（渠道模型 ID 与官方直连不同，统一标注为百炼渠道）
  textModel('bailian', 'qwen4-max', '通义千问 4 Max', '百炼渠道旗舰模型。', {
    contextWindow: 1_000_000,
  }),
  textModel('bailian', 'qwen3.7-plus', '通义千问 3.7 Plus', '百炼渠道通用模型。', {
    contextWindow: 1_000_000,
  }),
  textModel('bailian', 'qwen3.8-flash', '通义千问 3.8 Flash', '百炼渠道低延迟模型。', {
    contextWindow: 1_000_000,
  }),
  textModel(
    'bailian',
    'deepseek-v4-pro',
    'DeepSeek V4 Pro（百炼）',
    '百炼渠道提供的 DeepSeek 模型。',
    {
      contextWindow: 1_000_000,
      source: 'bailian',
    },
  ),
  textModel('bailian', 'glm-4.6', 'GLM-4.6（百炼）', '百炼渠道提供的 GLM 模型。', {
    contextWindow: 200_000,
    source: 'bailian',
  }),
  textModel('bailian', 'kimi-k2.5', 'Kimi K2.5（百炼）', '百炼渠道提供的 Kimi 模型。', {
    contextWindow: 262_144,
    source: 'bailian',
  }),
]

const visionPattern = /(?:^|[-_.])(?:vl?|vision)(?:$|[-_.])|[0-9]v(?:$|[-_.])|vision/i

export function looksLikeVisionModel(modelId: string): boolean {
  return visionPattern.test(modelId)
}

function visionMeta(provider: ProviderId, modelId: string): ModelMeta {
  return {
    provider,
    modelId,
    displayName: modelId,
    description: '视觉模型，首版不参与文本分析。',
    inputModalities: ['text', 'image'],
    supportsThinking: false,
    supportsStructuredOutput: false,
    source: provider === 'bailian' ? 'bailian' : 'official',
  }
}

/** 某个供应商的本地候选清单。 */
export function localModels(providerId: ProviderId): ModelMeta[] {
  return localCatalog
    .filter((model) => model.provider === providerId)
    .map((model) => ({ ...model }))
}

export function findLocalModel(providerId: ProviderId, modelId: string): ModelMeta | undefined {
  const found = localCatalog.find(
    (model) => model.provider === providerId && model.modelId === modelId,
  )
  return found ? { ...found } : undefined
}

export function allLocalModels(): ModelMeta[] {
  return providerIds.flatMap((providerId) => localModels(providerId))
}

/**
 * 合并官方返回的模型 ID。
 *
 * 官方列表只是补充：未出现在当前账号列表里的内置模型仍然保留，
 * 因为是否可调用取决于该用户的 API Key 与账号权限，而不是某个账号的返回结果。
 */
export function mergeDiscoveredModels(
  providerId: ProviderId,
  modelIds: readonly string[],
): ModelMeta[] {
  const seen = new Set<string>()
  const merged: ModelMeta[] = []
  for (const rawId of modelIds) {
    const modelId = rawId.trim()
    // 即使供应商列表仍返回已下线模型，也不进入可选列表。
    if (!modelId || seen.has(modelId) || isDeprecatedModel(providerId, modelId)) continue
    seen.add(modelId)
    const local = findLocalModel(providerId, modelId)
    if (local) {
      merged.push(local)
      continue
    }
    merged.push(
      looksLikeVisionModel(modelId)
        ? visionMeta(providerId, modelId)
        : {
            provider: providerId,
            modelId,
            displayName: modelId,
            description: '来自供应商官方模型列表。',
            inputModalities: ['text'],
            supportsThinking: false,
            supportsStructuredOutput: false,
            source: providerId === 'bailian' ? 'bailian' : 'official',
          },
    )
  }
  // 官方列表未返回的内置模型继续保留，不能用单个账号的权限结果做全局禁用。
  for (const local of localModels(providerId)) {
    if (seen.has(local.modelId)) continue
    merged.push(local)
  }
  return merged
}

/** 把用户自定义模型 ID 合并进清单（未验证）。 */
export function mergeConfiguredModels(
  providerId: ProviderId,
  models: readonly ModelMeta[],
  configuredIds: readonly string[],
): ModelMeta[] {
  const known = new Set(models.map((model) => model.modelId))
  const extra = configuredIds
    .map((id) => id.trim())
    // 历史配置里可能残留已下线模型；读取时过滤，不再出现在任何选择列表。
    .filter((id) => id.length > 0 && !known.has(id) && !isDeprecatedModel(providerId, id))
    .map<ModelMeta>((modelId) => ({
      provider: providerId,
      modelId,
      displayName: modelId,
      description: '本地手动填写的模型 ID。',
      inputModalities: ['text'],
      supportsThinking: false,
      supportsStructuredOutput: false,
      source: 'local',
    }))
  return extra.length > 0 ? [...models, ...extra] : [...models]
}

export function splitByModality(models: readonly ModelMeta[]): {
  text: ModelMeta[]
  vision: ModelMeta[]
} {
  const text: ModelMeta[] = []
  const vision: ModelMeta[] = []
  for (const model of models) {
    if (model.inputModalities.includes('image')) vision.push(model)
    else text.push(model)
  }
  return { text, vision }
}
