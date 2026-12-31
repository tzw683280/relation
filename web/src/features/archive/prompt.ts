import { z } from 'zod'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import type {
  ArchiveBaseline,
  ArchiveChangeResult,
  StageReportDraft,
} from '@/features/archive/types'

/**
 * 阶段变化检测：输入「已有基线 + 本次新增消息」，输出结构化变化结果。
 * 只有局部或显著变化才要求模型顺带产出阶段报告，避免额外调用。
 */

export const MAX_CHANGE_INPUT_CHARS = 120_000

export function buildChangeMessages(args: {
  baseline: ArchiveBaseline
  messages: AnalysisSourceMessage[]
  /** 当前联系人的长期记忆摘要；只用于理解背景，不作为变化证据。 */
  memoryContext?: string | null
}): Array<{ role: 'system' | 'user'; content: string }> {
  const baselineBrief = {
    contactName: args.baseline.contactName,
    interaction: args.baseline.interaction.slice(0, 12),
    initiative: args.baseline.initiative.slice(0, 10),
    style: args.baseline.style.slice(0, 10),
    emotion: args.baseline.emotion.slice(0, 10),
    needs: args.baseline.needs.slice(0, 10),
    mismatches: args.baseline.mismatches.slice(0, 10),
    events: args.baseline.events.slice(0, 10),
    currentState: args.baseline.currentState,
    limitations: args.baseline.limitations.slice(0, 6),
  }
  const transcript = args.messages
    .map((message) => `[${message.id}] ${message.timeLabel} ${message.sender}：${message.text}`)
    .join('\n')

  return [
    {
      role: 'system',
      content: [
        '你在结合已有关系基线和新增聊天，重新理解这段关系发生了什么变化。',
        '任务：判断关系有没有变化、为什么变化、变化意味着什么。新信息可以修正、补充甚至推翻旧判断。',
        '',
        '规则：',
        '1. 只依据新增聊天记录和基线做判断，不得编造聊天中没有的事件、想法或经历。',
        '2. 事实和推测分开写；推测用自然语言表达不确定性。引用尽量带真实消息 ID，找不到时仍可保留有上下文依据的判断，禁止编造引用。',
        '3. 几条关键消息如果完成了关系转折，例如确认恋爱，应当识别为重要变化，不受消息数量、样本占比或固定时间阈值限制。没有明显变化时如实说明。',
        '4. 变化等级：',
        '   - none：没有明显变化；',
        '   - minor：有细微变化，但关系格局基本未变；',
        '   - partial：出现局部但清楚的变化；',
        '   - significant：出现明确的重要转折，或关系状态明显改变。',
        '5. evidenceIds 只能使用本次新增消息的方括号 ID。',
        '6. level 为 none 时，stageReport 可以为 null。',
        '7. 出现值得保存的变化或重要转折时，输出 stageReport。',
        '8. events 记录关系事件，包括重要转折和有意义的互动变化。',
        '   事件类型：development、interaction、emotion、need、conflict、turning。',
        '9. 只输出一个 JSON 对象，不要 Markdown、不要解释。',
        '',
        'JSON 结构：',
        '{"level":"none|minor|partial|significant","summary":"一句话结论",',
        '"dimensions":[{"key":"initiative|frequency|emotion|care|conflict|needs|expression","label":"维度名","status":"stable|changed|insufficient","summary":"说明","evidenceIds":["消息ID"]}],',
        '"events":[{"title":"事件","type":"development|interaction|emotion|need|conflict|turning","impact":"positive|negative|neutral","at":null,"rangeEnd":null,"summary":"说明","evidenceIds":["消息ID"],"confidence":"high|medium|low","important":false}],',
        '"uncertainty":["暂时无法判断的部分"],',
        '"stageReport":null 或 {"headline":"标题","overview":"本阶段概况",',
        '"sections":[{"key":"interaction|communication|emotion|needs|conflicts|positives|turning_points|strengths|suggestions","title":"分区标题",',
        '"claims":[{"conclusion":"结论","judgement":"fact|inference|insufficient_evidence","note":"可选","evidenceIds":["消息ID"]}]}],',
        '"suggestions":["后续沟通建议"]}}',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        ...(args.memoryContext?.trim()
          ? [
              '【长期记忆摘要】（仅作背景参考，不能单独作为变化证据）',
              args.memoryContext.trim(),
              '',
            ]
          : []),
        '【已有关系基线】',
        JSON.stringify(baselineBrief),
        '',
        `【本次新增聊天记录】共 ${args.messages.length} 条：`,
        transcript,
      ].join('\n'),
    },
  ]
}

const sectionKeys = [
  'overview',
  'communication',
  'emotion',
  'interaction',
  'stages',
  'turning_points',
  'investment',
  'needs',
  'positives',
  'conflicts',
  'strengths',
  'suggestions',
] as const

const responseSchema = z.object({
  level: z.enum(['none', 'minor', 'partial', 'significant']),
  summary: z.string().trim().min(1).max(1000),
  dimensions: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(40),
        label: z.string().trim().min(1).max(40),
        status: z.enum(['stable', 'changed', 'insufficient']),
        summary: z.string().trim().max(1000),
        evidenceIds: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  events: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120),
        at: z.number().nullable().optional(),
        rangeEnd: z.number().nullable().optional(),
        summary: z.string().trim().max(1000),
        evidenceIds: z.array(z.string()).default([]),
        confidence: z.enum(['high', 'medium', 'low']).default('medium'),
        type: z
          .enum(['development', 'interaction', 'emotion', 'need', 'conflict', 'turning'])
          .optional(),
        impact: z.enum(['positive', 'negative', 'neutral']).optional(),
        important: z.boolean().optional(),
      }),
    )
    .default([]),
  uncertainty: z.array(z.string().trim().max(500)).default([]),
  stageReport: z
    .object({
      headline: z.string().trim().min(1).max(200),
      overview: z.string().trim().max(4000),
      sections: z
        .array(
          z.object({
            key: z.enum(sectionKeys),
            title: z.string().trim().min(1).max(60),
            claims: z
              .array(
                z.object({
                  conclusion: z.string().trim().min(1).max(2000),
                  judgement: z.enum(['fact', 'inference', 'insufficient_evidence']),
                  note: z.string().trim().max(1000).optional(),
                  evidenceIds: z.array(z.string()).default([]),
                }),
              )
              .default([]),
          }),
        )
        .default([]),
      suggestions: z.array(z.string().trim().max(500)).default([]),
    })
    .nullable()
    .optional(),
})

/** 从模型输出中提取 JSON：兼容代码围栏与前后多余文字。 */
export function extractJsonObject(raw: string): unknown {
  const text = raw.trim()
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced?.[1] ?? text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('模型没有返回可解析的 JSON 变化结果')
  return JSON.parse(candidate.slice(start, end + 1))
}

/**
 * 校验并清洗结果：丢弃不属于本次新增消息的证据 ID，避免证据造假。
 * 不改变模型给出的判断，只在缺失证据的事实结论上补充说明。
 */
export function parseChangeResponse(
  raw: string,
  validMessageIds: Set<string>,
): ArchiveChangeResult {
  const parsed = responseSchema.parse(extractJsonObject(raw))
  const keep = (ids: string[]) => ids.filter((id) => validMessageIds.has(id))

  const dimensions = parsed.dimensions.map((item) => ({
    ...item,
    evidenceIds: keep(item.evidenceIds),
  }))
  const events = parsed.events.map(
    (item) =>
      ({
        title: item.title,
        at: item.at ?? null,
        rangeEnd: item.rangeEnd ?? null,
        summary: item.summary,
        evidenceIds: keep(item.evidenceIds),
        confidence: item.confidence,
        type: item.type,
        impact: item.impact,
        important: item.important,
      }) satisfies ArchiveChangeResult['events'][number],
  )
  let stageReport: StageReportDraft | null = null
  if (parsed.stageReport) {
    stageReport = {
      headline: parsed.stageReport.headline,
      overview: parsed.stageReport.overview,
      suggestions: parsed.stageReport.suggestions,
      sections: parsed.stageReport.sections.map((section) => ({
        key: section.key,
        title: section.title,
        claims: section.claims.map((claim) => {
          const evidenceIds = keep(claim.evidenceIds)
          const note =
            claim.evidenceIds.length > 0 && evidenceIds.length === 0
              ? [claim.note, '部分引用未能对应到本次新增原文，综合判断仍予保留']
                  .filter(Boolean)
                  .join('；')
              : claim.note
          return {
            conclusion: claim.conclusion,
            judgement: claim.judgement,
            note: note || undefined,
            evidenceIds,
          }
        }),
      })),
    }
  }
  // none/minor 不保存完整报告，避免不必要的高成本输出。
  if (parsed.level === 'none') stageReport = null

  return {
    level: parsed.level,
    summary: parsed.summary,
    dimensions,
    events,
    uncertainty: parsed.uncertainty,
    stageReport,
  }
}
