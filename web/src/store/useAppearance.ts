import { create } from 'zustand'

// UI-only preferences. The system accessibility settings always take priority in CSS.
const key = 'relation.ui.appearance'
type Appearance = { reduced: boolean; glass: number }
function readAppearance(): Appearance {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (!saved || typeof saved !== 'object') return { reduced: false, glass: 80 }
    const glass = 'glass' in saved ? saved.glass : undefined
    return {
      reduced: 'reduced' in saved && saved.reduced === true,
      glass:
        typeof glass === 'number' && Number.isInteger(glass)
          ? Math.min(100, Math.max(0, glass))
          : 80,
    }
  } catch {
    return { reduced: false, glass: 80 }
  }
}

function apply({ reduced, glass }: Appearance) {
  const root = document.documentElement
  root.dataset.glass = reduced || !glass ? 'off' : 'on'
  root.style.setProperty('--glass-level', String(glass / 100))
}

const initial = readAppearance()
apply(initial)
export const useAppearance = create<Appearance & { change: (patch: Partial<Appearance>) => void }>(
  (set, get) => ({
    ...initial,
    change(patch) {
      const { reduced, glass } = { ...get(), ...patch }
      apply({ reduced, glass })
      set({ reduced, glass })
      try {
        localStorage.setItem(key, JSON.stringify({ reduced, glass }))
      } catch {
        /* Session only. */
      }
    },
  }),
)
