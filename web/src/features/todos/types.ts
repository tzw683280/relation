/** 待办事项的共享类型与中文标签。 */

export type TodoStatus = 'pending' | 'completed' | 'shelved'

export const todoStatusLabels: Record<TodoStatus, string> = {
  pending: '待处理',
  completed: '已完成',
  shelved: '已搁置',
}

export type TodoCategory =
  | 'study'
  | 'work'
  | 'client'
  | 'meeting'
  | 'material'
  | 'reply'
  | 'life'
  | 'other'

export const todoCategoryLabels: Record<TodoCategory, string> = {
  study: '学习',
  work: '工作',
  client: '客户跟进',
  meeting: '会议',
  material: '材料准备',
  reply: '沟通回复',
  life: '生活事务',
  other: '其他',
}

export const todoCategoryOptions: ReadonlyArray<{ value: TodoCategory; label: string }> = (
  Object.keys(todoCategoryLabels) as TodoCategory[]
).map((value) => ({ value, label: todoCategoryLabels[value] }))

/** 识别类型：隐含任务必须明确标注为 AI 推测。 */
export type TaskKind = 'explicit' | 'promise' | 'reply' | 'followup' | 'inferred'

export const taskKindLabels: Record<TaskKind, string> = {
  explicit: '明确任务',
  promise: '用户承诺',
  reply: '待回复',
  followup: '后续跟进',
  inferred: 'AI 推测',
}

export type TodoConfidence = 'high' | 'medium' | 'low'

export const confidenceLabels: Record<TodoConfidence, string> = {
  high: '可信度较高',
  medium: '可信度中等',
  low: '可信度较低',
}

export type TodoAttribution = 'user' | 'uncertain' | 'manual'

export const attributionLabels: Record<TodoAttribution, string> = {
  user: '判断为用户任务',
  uncertain: '归属不确定',
  manual: '手动创建',
}

export interface Todo {
  id: string
  title: string
  description: string
  status: TodoStatus
  category: TodoCategory
  dueAt: string | null
  note: string | null
  sourceKind: 'manual' | 'group' | 'direct'
  contactId: string | null
  conversationId: string | null
  sourceName: string | null
  proposer: string | null
  evidenceMessageIds: string[]
  attribution: TodoAttribution
  attributionReason: string | null
  confidence: TodoConfidence | null
  origin: 'manual' | 'scan'
  scanId: string | null
  completedAt: string | null
  shelvedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface TodoCounts {
  pending: number
  shelved: number
  completed: number
  upcoming: number
  uncompleted: number
}

export type TodoFilter = 'all' | 'pending' | 'upcoming' | 'completed' | 'shelved'

export interface ScanTarget {
  conversationId: string
  contactId: string | null
  name: string
  kind: 'group' | 'direct'
  messageCount: number
  firstAt: string | null
  lastAt: string | null
  /** 该会话中用户自己的昵称（来自真实导入消息的 sender_name）。 */
  selfAliases: string[]
  participants: string[]
}

export type ScanRange = { mode: 'all' } | { mode: 'custom'; start: string; end: string }

export interface ScanEstimateItem {
  conversationId: string
  contactId: string | null
  name: string
  kind: 'group' | 'direct'
  messageCount: number
  firstAt: string | null
  lastAt: string | null
}

export interface ScanBatchTarget {
  conversationId: string
  contactId: string | null
  name: string
  kind: 'group' | 'direct'
  messageCount: number
}

export type ScanBatchStatus = 'running' | 'paused' | 'stopped' | 'completed' | 'failed' | 'cancelled'

export const scanBatchStatusLabels: Record<ScanBatchStatus, string> = {
  running: '扫描中',
  paused: '已暂停',
  stopped: '已停止',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

export interface ScanCheckpoint {
  targetIndex?: number
  chunkIndex?: number
  processed?: number
}

export interface ScanBatch {
  id: string
  status: ScanBatchStatus
  provider: string | null
  model: string | null
  targets: ScanBatchTarget[]
  range: ScanRange
  messageCount: number
  candidateCount: number
  checkpoint: ScanCheckpoint
  error: string | null
  createdAt: string
  completedAt: string | null
}

export interface ScanEstimate {
  items: ScanEstimateItem[]
  total: number
  history: ScanBatch[]
}

export interface ScanCandidate {
  id: string
  scanId: string
  status: 'pending' | 'added' | 'ignored'
  title: string
  description: string
  category: TodoCategory
  dueAt: string | null
  dueHint: string | null
  sourceKind: 'group' | 'direct'
  contactId: string | null
  conversationId: string | null
  sourceName: string | null
  proposer: string | null
  taskKind: TaskKind
  attribution: 'user' | 'uncertain'
  attributionReason: string | null
  confidence: TodoConfidence | null
  evidenceMessageIds: string[]
  dedupeKey: string
  todoId: string | null
  createdAt: string
  updatedAt: string
}

export interface ScanCandidateInput {
  title: string
  description: string
  category: TodoCategory
  dueAt: string | null
  dueHint: string | null
  sourceKind: 'group' | 'direct'
  contactId: string | null
  conversationId: string
  sourceName: string | null
  proposer: string | null
  taskKind: TaskKind
  attribution: 'user' | 'uncertain'
  attributionReason: string | null
  confidence: TodoConfidence | null
  evidenceMessageIds: string[]
}
