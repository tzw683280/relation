import type { IconName } from '@/components/ui/Icon'

export const routes = {
  workbench: '/',
  import: '/import',
  contacts: '/contacts',
  contactDetail: (contactId: string) => `/contacts/${contactId}`,
  todos: '/todos',
  analysis: '/analysis',
  advisor: '/advisor',
  models: '/models',
  data: '/data',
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
  { id: 'understand', label: '理解' },
  { id: 'settings', label: '设置' },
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
    description: '关系档案',
    icon: 'users',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.todos,
    label: '待办事项',
    description: '聊天里的事',
    icon: 'todo',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.import,
    label: '导入',
    description: '聊天记录',
    icon: 'upload',
    group: 'work',
    mobilePrimary: true,
  },
  {
    to: routes.analysis,
    label: '关系分析',
    description: '证据化报告',
    icon: 'analysis',
    group: 'understand',
    mobilePrimary: true,
  },
  {
    to: routes.advisor,
    label: '沟通顾问',
    description: '沟通建议',
    icon: 'chat',
    group: 'understand',
  },
  {
    to: routes.models,
    label: '模型管理',
    description: '供应商与模型',
    icon: 'models',
    group: 'settings',
  },
  {
    to: routes.data,
    label: '数据管理',
    description: '数据与备份',
    icon: 'database',
    group: 'settings',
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
  [routes.import]: { title: '导入', subtitle: '解析聊天记录' },
  [routes.contacts]: { title: '联系人', subtitle: '关系档案目录' },
  [routes.todos]: { title: '待办事项', subtitle: '聊天里的下一步' },
  [routes.analysis]: { title: '关系分析', subtitle: '证据化报告' },
  [routes.advisor]: { title: '沟通顾问', subtitle: '有边界的沟通建议' },
  [routes.models]: { title: '模型管理', subtitle: '供应商与功能路由' },
  [routes.data]: { title: '数据管理', subtitle: '数据与备份' },
}

export function metaForPath(pathname: string): RouteMeta {
  if (pathname.startsWith('/contacts/') && pathname !== routes.contacts) {
    return { title: '联系人详情', subtitle: '关系档案' }
  }
  return routeMeta[pathname] ?? { title: '页面', subtitle: '' }
}
