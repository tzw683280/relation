import { useLayoutEffect, useRef } from 'react'

/**
 * Adapted from Liquid UI's renderLiquidLensMap (MIT), Vivek Sahu, 2026.
 * https://github.com/vwakesahu/liquid-components/blob/main/packages/liquid-ui/src/hooks/use-liquid-displacement.tsx
 * See public/licenses/liquid-ui.txt. Only encode the normal at the bezel.
 * A shared fixed-size map avoids sampling the page or redrawing during movement.
 */
function lensMap(width: number) {
  const height = 40
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const image = ctx.createImageData(width, height)
  const radius = height / 2
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - Math.max(radius, Math.min(width - radius, x + 0.5))
      const dy = y + 0.5 - radius
      const length = Math.hypot(dx, dy)
      const bend = Math.max(0, 1 - Math.abs(radius - length) / 6) ** 2
      const i = (y * width + x) * 4
      image.data[i] = 128 + (127 * dx * bend) / length
      image.data[i + 1] = 128 + (127 * dy * bend) / length
      image.data[i + 3] = 255
    }
  }
  ctx.putImageData(image, 0, 0)
  return canvas.toDataURL()
}

// Only the background plate samples the backdrop. The foreground is a sibling.
export function LensFilters() {
  const ref = useRef<SVGSVGElement>(null)
  useLayoutEffect(() => {
    const svg = ref.current
    if (
      !svg ||
      !window.CanvasRenderingContext2D ||
      !window.SVGFEDisplacementMapElement ||
      !window.CSS?.supports('backdrop-filter', 'url(#lens)')
    )
      return
    const strength =
      getComputedStyle(document.documentElement).getPropertyValue('--lens-strength').trim() || '8'
    for (const node of svg.querySelectorAll('feDisplacementMap'))
      node.setAttribute('scale', strength)
    const reduced = window.matchMedia(
      '(prefers-reduced-transparency: reduce), (forced-colors: active), (prefers-contrast: more)',
    )
    function update() {
      if (!svg) return
      delete document.documentElement.dataset.lens
      if (reduced.matches) return
      try {
        for (const image of svg.querySelectorAll('feImage')) {
          if (image.hasAttribute('href')) continue
          const href = lensMap(Number(image.getAttribute('data-width')))
          if (!href) return
          image.setAttribute('href', href)
        }
        document.documentElement.dataset.lens = 'ready'
      } catch {
        // A restricted webview can disallow canvas encoding. Keep the CSS rim.
      }
    }
    update()
    reduced.addEventListener('change', update)
    return () => {
      reduced.removeEventListener('change', update)
      delete document.documentElement.dataset.lens
    }
  }, [])
  return (
    <svg ref={ref} width="0" height="0" className="absolute pointer-events-none" aria-hidden="true">
      <defs>
        {[176, 84].map((width) => (
          <filter
            key={width}
            id={`relation-lens-${width}`}
            x="0%"
            y="0%"
            width="100%"
            height="100%"
            colorInterpolationFilters="sRGB"
          >
            <feImage
              data-width={width}
              x="0%"
              y="0%"
              width="100%"
              height="100%"
              preserveAspectRatio="none"
              result="bezel"
            />
            <feDisplacementMap
              in="SourceGraphic"
              in2="bezel"
              xChannelSelector="R"
              yChannelSelector="G"
              scale="8"
            />
          </filter>
        ))}
      </defs>
    </svg>
  )
}

const OPTION_SELECTOR =
  'a, button, label, [role="option"], [role="tab"], .option-chip, .option-card, .option-row, .session-row, .contact-row'

function isDisabledOption(option: HTMLElement) {
  return (
    option.matches(':disabled, [aria-disabled="true"]') ||
    !!option.querySelector(':scope > :disabled, :scope > [aria-disabled="true"]')
  )
}

function optionHosts(group: HTMLElement, plate: HTMLElement) {
  const direct = [...group.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child !== plate,
  )
  const list = direct[0]
  if (
    direct.length === 1 &&
    list &&
    (list.tagName === 'UL' || list.tagName === 'OL' || list.getAttribute('role') === 'list')
  ) {
    return [...list.children].filter((child): child is HTMLElement => child instanceof HTMLElement)
  }
  return direct
}

function optionFromTarget(group: HTMLElement, plate: HTMLElement, target: EventTarget | null) {
  if (!(target instanceof Node)) return null
  for (const child of optionHosts(group, plate)) {
    if (!child.contains(target)) continue
    const option = child.matches(OPTION_SELECTOR)
      ? child
      : child.querySelector<HTMLElement>(`:scope > :is(${OPTION_SELECTOR})`)
    if (!option || isDisabledOption(option) || isDisabledOption(child)) return null
    return child
  }
  return null
}

function selectedOption(group: HTMLElement, plate: HTMLElement) {
  const hosts = optionHosts(group, plate)
  return (
    hosts.find((child) => child.matches('[data-active="true"]')) ??
    hosts.find((child) =>
      child.matches(
        '[aria-current="page"],[aria-selected="true"],[aria-pressed="true"],[aria-checked="true"],[data-selected="true"]',
      ),
    ) ??
    hosts.find((child) =>
      child.matches(':is(.session-row, .option-card, li):has(> input:checked)'),
    ) ??
    hosts.find(
      (child) =>
        !!child.querySelector(
          ':scope > :is([aria-current="page"],[aria-selected="true"],[aria-pressed="true"],[data-selected="true"])',
        ),
    ) ??
    null
  )
}

/** Follow the hovered or selected control, including variable labels, counts and zoom. */
export function LiquidIndicator({ value }: { value: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const plate = ref.current
    const group = plate?.parentElement
    if (!plate || !group) return
    let preview: HTMLElement | null = null
    const measure = () => {
      const active = preview && group.contains(preview) ? preview : selectedOption(group, plate)
      plate.hidden = !active
      if (!active) return
      plate.style.width = active.offsetWidth + 'px'
      plate.style.height = active.offsetHeight + 'px'
      plate.style.borderRadius = getComputedStyle(active).borderRadius
      plate.style.transform = `translate(${active.offsetLeft}px,${active.offsetTop}px)`
    }
    const previewFrom = (target: EventTarget | null) => {
      const option = optionFromTarget(group, plate, target)
      if (!option || option === preview) return
      preview = option
      measure()
    }
    const clearPreview = (related: EventTarget | null) => {
      if (related instanceof Node && group.contains(related)) return
      if (!preview) return
      preview = null
      measure()
    }
    const onPointerOver = (event: PointerEvent) => previewFrom(event.target)
    const onPointerLeave = (event: PointerEvent) => clearPreview(event.relatedTarget)
    const onFocusIn = (event: FocusEvent) => previewFrom(event.target)
    const onFocusOut = (event: FocusEvent) => clearPreview(event.relatedTarget)
    measure()
    group.addEventListener('pointerover', onPointerOver)
    group.addEventListener('pointerleave', onPointerLeave)
    group.addEventListener('focusin', onFocusIn)
    group.addEventListener('focusout', onFocusOut)
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        group.removeEventListener('pointerover', onPointerOver)
        group.removeEventListener('pointerleave', onPointerLeave)
        group.removeEventListener('focusin', onFocusIn)
        group.removeEventListener('focusout', onFocusOut)
      }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(group)
    for (const child of optionHosts(group, plate)) observer.observe(child)
    return () => {
      observer.disconnect()
      group.removeEventListener('pointerover', onPointerOver)
      group.removeEventListener('pointerleave', onPointerLeave)
      group.removeEventListener('focusin', onFocusIn)
      group.removeEventListener('focusout', onFocusOut)
    }
  }, [value])
  return <span ref={ref} aria-hidden="true" className="liquid-indicator" />
}
