/**
 * AI 分析输入的文本标准化。
 *
 * 目标：非文本消息只保留最短标记（图片 / 语音 / 转账 / 撤回消息 等），
 * 不解释、不转写、不附带「本轮不上传媒体文件」之类的无效说明，把上下文留给真正的聊天文本。
 * 这里只影响发送给模型的内容，不改变数据库原始记录、导入与导出。
 */

/** 标准化规则版本：规则变化时递增，使基于旧规则的分析进度与缓存失效。 */
export const ANALYSIS_TEXT_VERSION = 1

export interface AnalysisTextSource {
  text: string
  /** 统一消息类型，例如 text / image / app / system；缺省按文本处理。 */
  kind?: string
  /** 来源侧原始类型名，例如微信的「转账」「拍一拍」，用于细分 app / system 消息。 */
  typeName?: string | null
}

const KIND_LABELS: Readonly<Record<string, string>> = {
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
  sticker: '表情包',
  app: '应用消息',
  system: '系统消息',
  other: '其他消息',
}

/** 先匹配更具体的类型：语音通话 / 视频通话 必须归为「通话」而不是语音、视频。 */
const TYPE_HINTS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /撤回/, label: '撤回消息' },
  { pattern: /拍一拍/, label: '拍一拍' },
  { pattern: /转账/, label: '转账' },
  { pattern: /红包/, label: '红包' },
  { pattern: /位置|定位|坐标|location/i, label: '位置' },
  { pattern: /通话|voip|\bcall\b/i, label: '通话' },
  { pattern: /动画表情|表情包|表情|sticker|emoji/i, label: '表情包' },
  { pattern: /图片|照片|image|photo|img/i, label: '图片' },
  { pattern: /语音|voice|audio/i, label: '语音' },
  { pattern: /视频|video/i, label: '视频' },
  { pattern: /文件|file|document/i, label: '文件' },
]

/** 系统生成、对分析无价值的说明性文字，统一删除。 */
const REDUNDANT_PHRASES =
  /[（(【[]?\s*(?:本轮不上传媒体文件|本周不上传媒体文件|未导入媒体内容|未保存媒体内容|媒体内容不参与分析|媒体内容未提取|媒体内容未保存|不支持文本分析|不上传媒体文件|媒体文件未上传)\s*[）)】\]]?/g

/** 文件导出里整行只有媒体占位符的情况，例如「[图片]」「[视频] 本轮不上传媒体文件」。 */
const PLACEHOLDER_LINE =
  /^\[(图片|照片|语音|视频|动画表情|表情包?|文件|转账|红包|位置|定位|语音通话|视频通话|通话|撤回消息?|拍一拍)(?:消息)?\](.*)$/

function hintFor(value: string | null | undefined): string | null {
  if (!value) return null
  for (const entry of TYPE_HINTS) {
    if (entry.pattern.test(value)) return entry.label
  }
  return null
}

export function stripRedundantAnalysisText(text: string): string {
  return text
    .replace(REDUNDANT_PHRASES, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[\s：:，,；;、]+|[\s：:，,；;、]+$/g, '')
    .trim()
}

export function normalizeAnalysisText(message: AnalysisTextSource): string {
  const kind = (message.kind ?? 'text').trim().toLowerCase()

  if (kind !== 'text') {
    // 具体类型（图片/语音等）直接使用定名；只有 app / system / other 需要用原始类型名细分。
    const hinted =
      kind === 'app' || kind === 'system' || kind === 'other'
        ? (hintFor(message.typeName) ?? hintFor(message.text))
        : hintFor(message.typeName)
    return hinted ?? KIND_LABELS[kind] ?? '其他消息'
  }

  const cleaned = stripRedundantAnalysisText(message.text)
  // 整条消息只有系统说明文字时不再发送任何正文，但消息行本身仍保留 ID 与时间。
  if (!cleaned) return ''

  const placeholder = cleaned.match(PLACEHOLDER_LINE)
  if (placeholder) {
    const rest = (placeholder[2] ?? '').trim()
    if (!rest) return hintFor(placeholder[1]) ?? '其他消息'
  }
  return cleaned
}
