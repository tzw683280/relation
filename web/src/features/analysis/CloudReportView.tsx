import { Badge } from '@/components/ui/Badge'
import {
  cloudSectionTitles,
  judgementLabels,
  type CloudJudgement,
  type CloudReportContent,
} from './cloud-analysis'

const judgementTones: Record<CloudJudgement, 'success' | 'accent' | 'neutral'> = {
  fact: 'success',
  inference: 'accent',
  insufficient_evidence: 'neutral',
}

function isCloudReport(value: unknown): value is CloudReportContent {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<CloudReportContent>
  return (
    candidate.version === 2 &&
    typeof candidate.headline === 'string' &&
    typeof candidate.overview === 'string' &&
    Boolean(candidate.scope) &&
    typeof candidate.scope?.totalMessages === 'number' &&
    Boolean(candidate.model) &&
    typeof candidate.model?.model === 'string' &&
    Array.isArray(candidate.sections) &&
    candidate.sections.every(
      (section) => section && typeof section.title === 'string' && Array.isArray(section.claims),
    )
  )
}

function formatStamp(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '未知时间'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function CloudReportView({
  content,
  onViewEvidence,
}: {
  content: unknown
  /** 可选：按消息 ID 回查当前账号下的原始聊天记录（权限校验）。 */
  onViewEvidence?: (messageIds: string[]) => void
}) {
  if (!isCloudReport(content)) {
    return (
      <div className="rounded-lg border border-dashed border-line bg-surface-muted p-6 text-sm text-ink-muted">
        该报告的存储格式无法识别，无法展示内容。
      </div>
    )
  }

  const report = content
  const claims = report.sections.flatMap((section) => section.claims)
  // 不为填满栏目而展示空分区：只有证据不足占位结论的分区合并到末尾一行说明。
  const visibleSections = report.sections.filter((section) =>
    section.claims.some((claim) => claim.judgement !== 'insufficient_evidence'),
  )
  const insufficientSections = report.sections.filter(
    (section) => !section.claims.some((claim) => claim.judgement !== 'insufficient_evidence'),
  )

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-2">
        <h3 className="font-serif text-lg text-ink">{report.headline}</h3>
        <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink-soft">
          {report.overview}
        </p>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
          <Badge tone="neutral">{report.scope.totalMessages} 条消息</Badge>
          <Badge tone="neutral">
            {report.scope.firstAt ? formatStamp(report.scope.firstAt) : '时间未知'} ~{' '}
            {report.scope.lastAt ? formatStamp(report.scope.lastAt) : '时间未知'}
          </Badge>
          <Badge tone="neutral">{report.scope.conversationTitle}</Badge>
          <Badge tone="neutral">
            {report.model.providerName} · {report.model.model}
          </Badge>
          {report.integration ? (
            <Badge tone="accent">整合自 {report.integration.sourceTitles.length} 份批次报告</Badge>
          ) : null}
          <span>{formatStamp(report.model.generatedAt)} 生成</span>
        </div>
      </header>

      <div className="flex flex-col gap-4">
        {visibleSections.map((section) => (
          <section key={section.key} className="rounded-lg border border-line bg-surface p-4">
            <h4 className="text-sm font-medium text-ink">
              {section.title || cloudSectionTitles[section.key]}
            </h4>
            <ul className="mt-3 flex flex-col gap-3">
              {section.claims.map((claim) => (
                <li key={claim.id} className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-start gap-2">
                    <Badge tone={judgementTones[claim.judgement]}>
                      {judgementLabels[claim.judgement]}
                    </Badge>
                    <p className="flex-1 text-[13px] leading-relaxed text-ink text-pretty">
                      {claim.conclusion}
                    </p>
                  </div>
                  {claim.note ? <p className="text-[11px] text-ink-muted">{claim.note}</p> : null}
                  {claim.evidence.length > 0 ? (
                    <details className="rounded-md bg-surface-muted p-3 text-[11px] text-ink-muted">
                      <summary className="cursor-pointer select-none text-ink-soft">
                        查看 {claim.evidence.length} 条聊天证据
                      </summary>
                      <ul className="mt-2 flex flex-col gap-2">
                        {claim.evidence.map((item) => (
                          <li key={`${claim.id}-${item.messageId}`} className="flex flex-col gap-1">
                            <div className="flex flex-wrap gap-2 text-[10px] text-ink-muted">
                              <span>{item.sender}</span>
                              <span>{item.timeLabel}</span>
                              <span className="font-mono">#{item.messageId.slice(0, 8)}</span>
                              {item.externalId ? (
                                <span className="font-mono">原始ID {item.externalId}</span>
                              ) : null}
                            </div>
                            <p className="whitespace-pre-wrap break-words text-ink-soft">
                              {item.text || '（无文本内容）'}
                            </p>
                          </li>
                        ))}
                      </ul>
                      {onViewEvidence ? (
                        <button
                          type="button"
                          onClick={() =>
                            onViewEvidence(claim.evidence.map((item) => item.messageId))
                          }
                          className="mt-2 text-[11px] text-accent hover:underline"
                        >
                          在原始聊天记录中核对（权限校验）
                        </button>
                      ) : null}
                    </details>
                  ) : (
                    <p className="text-[11px] text-ink-muted">该结论没有可引用的聊天原文。</p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      {insufficientSections.length > 0 ? (
        <p className="rounded-md border border-dashed border-line bg-surface-muted/60 px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
          以下部分当前聊天记录不足以判断，因此没有展开：
          {insufficientSections
            .map((section) => section.title || cloudSectionTitles[section.key])
            .join('、')}
          。
        </p>
      ) : null}

      <footer className="flex flex-col gap-2 text-[11px] text-ink-muted">
        <p>
          报告共 {claims.length} 条结论，其中事实{' '}
          {claims.filter((item) => item.judgement === 'fact').length} 条、推测{' '}
          {claims.filter((item) => item.judgement === 'inference').length} 条、证据不足{' '}
          {claims.filter((item) => item.judgement === 'insufficient_evidence').length} 条。
          {report.droppedClaims > 0
            ? `另有 ${report.droppedClaims} 条无法核对证据的结论已被丢弃。`
            : ''}
        </p>
        {report.limitations.length > 0 ? (
          <ul className="list-disc space-y-1 pl-5">
            {report.limitations.map((item, index) => (
              <li key={`${index}-${item.slice(0, 12)}`}>{item}</li>
            ))}
          </ul>
        ) : null}
        {report.usage ? (
          <p>
            本次分析共发起 {report.usage.requests} 次请求，累计输入 {report.usage.promptTokens} / 输出{' '}
            {report.usage.completionTokens} tokens
            {typeof report.usage.reasoningTokens === 'number'
              ? `，其中思考 ${report.usage.reasoningTokens}`
              : ''}
            {typeof report.usage.cachedTokens === 'number'
              ? `；缓存命中 ${report.usage.cachedTokens}（${Math.round(
                  (report.usage.cachedTokens / Math.max(report.usage.promptTokens, 1)) * 100,
                )}%）`
              : ''}
            。实际费用以供应商账单为准；Relation 不提供未经核对的费用估算。
          </p>
        ) : null}
      </footer>
    </div>
  )
}
