import type { HTMLAttributes, ReactNode } from 'react'

import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { cn } from '@/lib/cn'

export function OptionGroup({
  value,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { value: string; children: ReactNode }) {
  return (
    <div className={cn('option-group', className)} {...rest}>
      <LiquidIndicator value={value} />
      {children}
    </div>
  )
}
