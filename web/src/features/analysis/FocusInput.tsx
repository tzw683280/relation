import { cn } from '@/lib/cn'
import { Textarea } from '@/components/ui/Input'
import {
  FOCUS_MAX_CHARS,
  FOCUS_PRESETS,
  type AnalysisFocusInput,
} from '@/features/analysis/focus'

export interface FocusInputProps {
  value: AnalysisFocusInput
  onChange: (value: AnalysisFocusInput) => void
  disabled?: boolean
}

/**
 * 本次重点分析：自由文本是核心，预设方向只是辅助。
 * 完全可以不填，直接使用默认分析框架。
 */
export function FocusInput({ value, onChange, disabled }: FocusInputProps) {
  const toggle = (key: string) => {
    onChange({
      ...value,
      presets: value.presets.includes(key)
        ? value.presets.filter((item) => item !== key)
        : [...value.presets, key],
    })
  }
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        label="本次重点分析"
        optional
        rows={3}
        maxLength={FOCUS_MAX_CHARS}
        value={value.text}
        disabled={disabled}
        placeholder="想重点弄清楚什么？可以一次提多个问题，例如：对方最近是不是在疏远我？原因是什么？"
        hint="选填。不填就直接使用默认分析框架；填写后优先分析你关心的问题。"
        onChange={(event) => onChange({ ...value, text: event.target.value })}
      />
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="预设分析方向">
        {FOCUS_PRESETS.map((preset) => {
          const active = value.presets.includes(preset.key)
          return (
            <button
              key={preset.key}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => toggle(preset.key)}
              className={cn(
                'rounded-full border px-2.5 py-1 text-[11px] transition-colors duration-150 ease-[var(--ease-soft)] disabled:opacity-60',
                active
                  ? 'border-accent-line bg-accent-soft text-accent'
                  : 'border-line text-ink-soft hover:border-line-strong hover:text-ink',
              )}
            >
              {preset.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}
