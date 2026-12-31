import type { IconName } from '@/components/ui/Icon'

export const routes = {
  workbench: '/',
  import: '/import',
  export: '/export',
  contacts: '/contacts',
  contactDetail: (contactId: string) => `/contacts/${contactId}`,
  todos: '/todos',
  analysis: '/analysis',
  advisor: '/advisor',
  memory: '/memory',
  models: '/models',
  data: '/data',
  settings: '/settings',
} as const

export type NavGroupId = 'work' | 'understand' | 'settings'

export interface NavItem {
  readonly to: string
  readonly label: string
  readonly description: string
  readonly icon: IconName
  readonly group: NavGroupId
  /** 精确匹配（仅工作台需要使用）。 */
  readonly end?: boolean
  /** 是否出现在移动端底部导航。 */
  readonly mobilePrimary?: boolean
}

export const navGroups: ReadonlyArray<{ id: NavGroupId; label: string }> = [
  { id: 'work', label: '工作区' },
]

export const navItems: readonly NavItem[] = [
  {
    to: routes.workbench,
    label: '工作台',
    description: '概览',
    icon: 'home',
    group: 'work',
    end: true,
    mobilePrimary: true,
  },
  {
    to: routes.contacts,
    label: '联系人',
    description: '微信和 QQ',
    icon: 'users',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.import,
    label: '导入',
    description: '从本机或文件导入',
    icon: 'upload',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.export,
    label: '导出',
    description: '保存聊天记录与关系报告',
    icon: 'download',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.analysis,
    label: '关系档案',
    description: '报告与长期记忆',
    icon: 'persona',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.advisor,
    label: '沟通顾问',
    description: '沟通建议',
    icon: 'chat',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.settings,
    label: '设置',
    description: '连接、模型与数据',
    icon: 'models',
    group: 'work',
    mobilePrimary: true,
  },
]

export const mobilePrimaryNav = navItems.filter((item) => item.mobilePrimary)
export const mobileMoreNav = navItems.filter((item) => !item.mobilePrimary)

export interface RouteMeta {
  readonly title: string
  readonly subtitle: string
}

export const routeMeta: Record<string, RouteMeta> = {
  [routes.workbench]: { title: '工作台', subtitle: '本地优先的关系档案' },
  [routes.export]: { title: '导出', subtitle: '保存聊天记录与关系报告' },
  [routes.import]: { title: '导入', subtitle: '解析聊天记录' },
  [routes.contacts]: { title: '联系人', subtitle: '关系档案目录' },
  [routes.todos]: { title: '待办事项', subtitle: '聊天里的下一步' },
  [routes.analysis]: { title: '关系档案', subtitle: '报告与长期记忆' },
  [routes.advisor]: { title: '沟通顾问', subtitle: '有边界的沟通建议' },
  [routes.memory]: { title: '长期记忆', subtitle: '画像、关系与变化' },
  [routes.models]: { title: '模型管理', subtitle: '供应商与功能路由' },
  [routes.data]: { title: '数据管理', subtitle: '数据与备份' },
  [routes.settings]: { title: '设置', subtitle: '本机设置' },
}

export function primaryNavForPath(path: string): string {
  if (path === routes.memory) return routes.analysis
  if (path === routes.models || path === routes.data) return routes.settings
  if (path === routes.todos) return routes.contacts
  return path
}

export function contactAnalysisLink(
  contactId: string,
  scope: { conversationId?: string | null; start?: string; end?: string },
) {
  const params = new URLSearchParams({ analyze: '1' })
  if (scope.conversationId) params.set('conversation', scope.conversationId)
  if (scope.start) params.set('start', scope.start)
  if (scope.end) params.set('end', scope.end)
  return `${routes.contactDetail(contactId)}?${params}`
}

export function metaForPath(pathname: string): RouteMeta {
  if (pathname.startsWith('/contacts/') && pathname !== routes.contacts) {
    return { title: '联系人详情', subtitle: '关系档案' }
  }
  return routeMeta[pathname] ?? { title: '页面', subtitle: '' }
}
