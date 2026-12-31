import type { ComponentPropsWithRef } from 'react'

import { cn } from '@/lib/cn'

export function ChoiceChip({
  pressed,
  className,
  ...rest
}: ComponentPropsWithRef<'button'> & { pressed: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      aria-pressed={pressed}
      className={cn('option-chip relative z-[1]', className)}
    />
  )
}
