import { useState } from 'react'

import { helpSections } from '@/content/help'
import type { HelpSectionId } from '@/store/useHelpStore'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { cn } from '@/lib/cn'

/**
 * 右上角问号入口：把使用帮助、隐私说明与常见问题集中在同一个面板里。
 * 只展示信息，不读写任何用户数据。
 */
export function HelpDialog({
  section: initialSection,
  onClose,
}: {
  section: HelpSectionId
  onClose: () => void
}) {
  const [active, setActive] = useState<HelpSectionId>(initialSection)

  const section = helpSections.find((item) => item.id === active) ?? helpSections[0]

  return (
    <Dialog
      open
      onClose={onClose}
      title="帮助与隐私"
      description="使用说明、数据与密钥的实际处理方式。"
      size="lg"
    >
      <div className="flex flex-col gap-4">
        <div role="tablist" aria-label="帮助分类" className="flex flex-wrap gap-2">
          {helpSections.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active === item.id}
              onClick={() => setActive(item.id)}
              className={cn(
                'rounded-full border px-3 py-1.5 text-[12px] transition-colors',
                active === item.id
                  ? 'border-accent/40 bg-accent-soft text-accent'
                  : 'border-line bg-surface text-ink-muted hover:text-ink-soft',
              )}
            >
              {item.title}
            </button>
          ))}
        </div>

        {section ? (
          <div
            role="tabpanel"
            aria-label={section.title}
            className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto pr-1"
          >
            <p className="text-[12px] text-ink-muted">{section.intro}</p>
            {section.groups.map((group) => (
              <section key={group.heading} className="flex flex-col gap-1.5">
                <h3 className="text-[13px] font-medium text-ink">{group.heading}</h3>
                <ul className="flex flex-col gap-1.5">
                  {group.items.map((item) => (
                    <li key={item} className="flex items-start gap-2 text-[12px] leading-relaxed text-ink-soft">
                      <Icon name="check" size={12} className="mt-1 shrink-0 text-success" />
                      <span className="text-pretty">{item}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ) : null}
      </div>
    </Dialog>
  )
}
