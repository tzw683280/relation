import { create } from 'zustand'

export type HelpSectionId = 'usage' | 'privacy' | 'faq'

interface HelpState {
  open: boolean
  section: HelpSectionId
  openHelp: (section?: HelpSectionId) => void
  closeHelp: () => void
}

/** 全局帮助面板状态：右上角问号与页面内的「查看说明」共用同一个面板。 */
export const useHelpStore = create<HelpState>((set) => ({
  open: false,
  section: 'usage',
  openHelp: (section = 'usage') => set({ open: true, section }),
  closeHelp: () => set({ open: false }),
}))
