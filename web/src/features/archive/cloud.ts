import { retryLocal } from '@/lib/retry'
import { apiRequest } from '@/lib/api-client'
import type {
  ArchiveChangeResult,
  ArchiveOrphanReport,
  ArchiveRecord,
  ArchiveStageRecord,
  ArchiveState,
} from '@/features/archive/types'

export interface ArchiveLoadResult {
  item: ArchiveRecord | null
  stages: ArchiveStageRecord[]
  orphanReports: ArchiveOrphanReport[]
}

export async function loadArchive(token: string, contactId: string): Promise<ArchiveLoadResult> {
  const search = new URLSearchParams({ contactId })
  const data = await apiRequest<{
    item: ArchiveRecord | null
    stages: ArchiveStageRecord[]
    orphanReports?: ArchiveOrphanReport[]
  }>(`/api/v1/archives?${search.toString()}`, { token })
  return {
    item: data.item,
    stages: data.stages,
    orphanReports: data.orphanReports ?? [],
  }
}

/**
 * 人工关联历史孤儿报告：服务端会重新校验用户、联系人、阶段与全部证据消息。
 * 只有证据完全属于该阶段时才成功。
 */
export async function linkOrphanReport(
  token: string,
  contactId: string,
  reportId: string,
  stageId: string,
): Promise<ArchiveStageRecord> {
  const data = await apiRequest<{ item: ArchiveStageRecord }>(
    `/api/v1/archives/${encodeURIComponent(contactId)}/orphan-reports/${encodeURIComponent(reportId)}/link`,
    { method: 'POST', token, body: { stageId } },
  )
  return data.item
}

export async function saveBaseline(
  token: string,
  contactId: string,
  input: {
    contactName: string
    baseline: unknown
    baselineReportId: string | null
    baselineAt: string
  },
): Promise<ArchiveRecord> {
  const data = await apiRequest<{ item: ArchiveRecord }>(
    `/api/v1/archives/${encodeURIComponent(contactId)}`,
    { method: 'PUT', token, body: input },
  )
  return data.item
}

export async function loadCoverage(
  token: string,
  contactId: string,
): Promise<{ analyzed: string[]; uncertain: string[] }> {
  const data = await apiRequest<{ messageIds: string[]; uncertainIds: string[] }>(
    `/api/v1/archives/${encodeURIComponent(contactId)}/coverage`,
    { token },
  )
  return { analyzed: data.messageIds, uncertain: data.uncertainIds }
}

/**
 * 历史覆盖回填：只信分析会话记录的实际消息，
 * 旧报告的时间范围只标记为待确认，不伪造已分析状态。
 */
export async function backfillCoverage(
  token: string,
  contactId: string,
  legacyRanges: Array<{ firstAt: number | null; lastAt: number | null }>,
): Promise<{ analyzed: number; uncertain: number }> {
  return apiRequest<{ analyzed: number; uncertain: number }>(
    `/api/v1/archives/${encodeURIComponent(contactId)}/coverage/backfill`,
    { method: 'POST', token, body: { legacyRanges } },
  )
}

/** 同一批消息是否已经生成过阶段记录。 */
export async function lookupStage(
  token: string,
  contactId: string,
  messageIds: string[],
): Promise<ArchiveStageRecord | null> {
  const data = await apiRequest<{ item: ArchiveStageRecord | null }>(
    `/api/v1/archives/${encodeURIComponent(contactId)}/stages/lookup`,
    { method: 'POST', token, body: { messageIds } },
  )
  return data.item
}

export async function appendStage(
  token: string,
  contactId: string,
  input: {
    kind?: 'baseline' | 'incremental' | 'integrated'
    rangeStart: string | null
    rangeEnd: string | null
    messageIds: string[]
    changeLevel: ArchiveChangeResult['level']
    changeSummary: unknown
    currentState?: ArchiveState
    reportId: string | null
    provider: string | null
    model: string | null
    status?: 'pending' | 'completed' | 'failed'
  },
): Promise<{ item: ArchiveStageRecord; duplicate?: boolean; duplicateCount: number }> {
  return apiRequest<{ item: ArchiveStageRecord; duplicate?: boolean; duplicateCount: number }>(
    `/api/v1/archives/${encodeURIComponent(contactId)}/stages`,
    { method: 'POST', token, body: input },
  )
}

/**
 * 准备增量分析阶段：同一批消息重复提交会返回已有阶段。
 * 这一步不会调用模型，也不会把消息标记为已分析。
 */
export async function prepareStage(
  token: string,
  contactId: string,
  input: {
    messageIds: string[]
    kind?: 'baseline' | 'incremental' | 'integrated'
    rangeStart?: string | null
    rangeEnd?: string | null
    provider?: string | null
    model?: string | null
  },
): Promise<{ item: ArchiveStageRecord; created: boolean }> {
  return apiRequest<{ item: ArchiveStageRecord; created: boolean }>(
    `/api/v1/archives/${encodeURIComponent(contactId)}/stages/prepare`,
    { method: 'POST', token, body: input },
  )
}

/** 更新阶段：模型结果先落库，失败重试时可复用，避免重复调用模型。 */
export async function patchStage(
  token: string,
  contactId: string,
  stageId: string,
  input: {
    changeSummary?: unknown
    reportContent?: unknown
    status?: 'pending' | 'completed' | 'failed'
    lastError?: string | null
    currentState?: ArchiveState
  },
): Promise<ArchiveStageRecord> {
  const data = await retryLocal(() =>
    apiRequest<{ item: ArchiveStageRecord }>(
      `/api/v1/archives/${encodeURIComponent(contactId)}/stages/${encodeURIComponent(stageId)}`,
      { method: 'PATCH', token, body: input },
    ),
  )
  return data.item
}

/**
 * 完成阶段：报告、覆盖与档案状态在同一事务内提交。
 * 已完成的阶段重复调用会直接返回，不重复创建报告或覆盖记录。
 */
export async function completeStage(
  token: string,
  contactId: string,
  stageId: string,
  input: {
    reportTitle?: string | null
    reportContent?: unknown
    currentState?: ArchiveState
  },
): Promise<{ item: ArchiveStageRecord; duplicate: boolean; reportId: string | null }> {
  return retryLocal(() =>
    apiRequest<{ item: ArchiveStageRecord; duplicate: boolean; reportId: string | null }>(
      `/api/v1/archives/${encodeURIComponent(contactId)}/stages/${encodeURIComponent(stageId)}/complete`,
      { method: 'POST', token, body: input },
    ),
  )
}
