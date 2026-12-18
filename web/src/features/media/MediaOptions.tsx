import { Select } from '@/components/ui/Input'
import type { VisionModelOption } from './vision-model'

/**
 * 导入与分析共用的媒体选项。
 * 只暴露必要选择，不建立额外的设置页面；默认都是「纯文本」，不增加任何模型调用。
 */

export type ImportMediaMode = 'text' | 'media'
export type AnalysisMaterialMode = 'text' | 'media'

interface OptionProps<T extends string> {
  value: T
  onChange: (value: T) => void
  disabled?: boolean
}

function OptionCard({
  name,
  value,
  current,
  title,
  description,
  onChange,
  disabled,
}: {
  name: string
  value: string
  current: string
  title: string
  description: string
  onChange: () => void
  disabled?: boolean
}) {
  const selected = value === current
  return (
    <label
      aria-label={title}
      className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors ${
        selected
          ? 'border-accent/60 bg-accent-soft/40'
          : 'border-line bg-surface-plain hover:border-line-strong'
      } ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={selected}
        onChange={onChange}
        disabled={disabled}
        className="mt-0.5 size-4 accent-accent"
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[13px] font-medium text-ink">{title}</span>
        <span className="text-[11px] leading-relaxed text-ink-muted">{description}</span>
      </span>
    </label>
  )
}

export function ImportMediaModeSelect({ value, onChange, disabled }: OptionProps<ImportMediaMode>) {
  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <legend className="text-[12px] font-medium text-ink-soft">媒体提取</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        <OptionCard
          name="import-media-mode"
          value="text"
          current={value}
          title="仅文本提取（默认）"
          description="只保存文字消息；图片、表情保留占位符和原消息关联，不下载、不解密。速度最快。"
          onChange={() => onChange('text')}
          disabled={disabled}
        />
        <OptionCard
          name="import-media-mode"
          value="media"
          current={value}
          title="文本 + 图片 + 表情"
          description="同时提取图片、静态与动态表情和缩略图；原文件保存在本机，按内容去重。"
          onChange={() => onChange('media')}
          disabled={disabled}
        />
      </div>
    </fieldset>
  )
}

export function AnalysisMaterialSelect({
  value,
  onChange,
  imageCount,
  visionModels,
  visionModelKey,
  onVisionModelChange,
  disabled,
  busy,
  notice,
  progressText,
}: OptionProps<AnalysisMaterialMode> & {
  imageCount: number | null
  visionModels: VisionModelOption[]
  visionModelKey: string
  onVisionModelChange: (key: string) => void
  busy?: boolean
  notice?: string | null
  progressText?: string | null
}) {
  const noImages = imageCount === 0
  const missingVisionModel = visionModels.length === 0
  const visionBlocked = noImages || missingVisionModel
  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <legend className="text-[12px] font-medium text-ink-soft">分析素材</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        <OptionCard
          name="analysis-material"
          value="text"
          current={value}
          title="纯文本分析（默认）"
          description="沿用现有分析流程与思考预算，不调用视觉模型，不发送任何图片。"
          onChange={() => onChange('text')}
          disabled={disabled}
        />
        <OptionCard
          name="analysis-material"
          value="media"
          current={visionBlocked ? 'text' : value}
          title="文本 + 图片分析"
          description="先用视觉模型生成简洁图片描述，再交给关系分析模型综合判断。"
          onChange={() => {
            if (visionBlocked) return
            onChange('media')
          }}
          disabled={disabled || visionBlocked}
        />
      </div>

      {value === 'media' ? (
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface-plain px-3 py-2.5">
          {noImages ? (
            <p role="alert" className="text-[12px] leading-relaxed text-warn">
              该联系人还没有已提取的图片。请先在「导入」页选择「文本 + 图片 + 表情」完成媒体提取，
              再启用图片分析；不会自动切换成其他分析模式。
            </p>
          ) : missingVisionModel ? (
            <p role="alert" className="text-[12px] leading-relaxed text-warn">
              当前已保存的模型中未发现支持图片输入的视觉模型。请在模型管理中填写或启用 名称包含 VL /
              Vision 的视觉模型后再试。
            </p>
          ) : (
            <>
              <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
                <span>视觉模型（独立于关系分析模型）</span>
                <Select
                  value={visionModelKey}
                  onChange={(event) => onVisionModelChange(event.target.value)}
                  disabled={disabled || busy}
                  className="h-9 rounded-md border border-line bg-surface px-2 text-[13px] text-ink"
                >
                  <option value="">请选择视觉模型</option>
                  {visionModels.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.providerName} · {option.model}
                    </option>
                  ))}
                </Select>
              </label>
              <p className="text-[11px] leading-relaxed text-ink-muted">
                可分析图片 {imageCount ?? 0} 张。图片分析会额外产生 API 调用与 Token 消耗，
                并增加等待时间；单次最多分析 24 张，相同图片复用缓存不重复计费。 表情包与动态 GIF
                不进入视觉分析。
              </p>
            </>
          )}
        </div>
      ) : null}
      {progressText ? (
        <p role="status" className="text-[11px] text-ink-muted">
          {progressText}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-[11px] leading-relaxed text-ink-soft">
          {notice}
        </p>
      ) : null}
    </fieldset>
  )
}
