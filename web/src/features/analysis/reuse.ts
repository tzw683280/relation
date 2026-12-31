import { confirmAction } from '@/components/ui/confirmAction'
import { retryLocal } from '@/lib/retry'
import { apiRequest } from '@/lib/api-client'
import { sha256Hex } from '@/lib/vault/crypto'
import type { CompletionResult, CompletionSuccess } from './provider'

export interface Scope {
  token: string
  contactId?: string | null
  sessionId?: string
  context: unknown
  force?: boolean
}

export interface Tracking extends Scope {
  stage: string
  initialRequest?: { user: string; maxTokens: number }
  attempt?: number
  validate: (content: string) => boolean
  background?: boolean
}

type Claim = { id: string } | { content: string } | { uncertain: string }
const base = '/api/v1/analysis/sessions/calls'
// If the local API disappears after a valid reply, retain only that unsaved receipt
// in memory. Flush it before claiming the same work, never send it to another user.
const outstanding = new Map<string, { token: string; save: () => Promise<unknown> }>()
export function clearPendingReceipts() {
  outstanding.clear()
}
export const digest = (input: unknown) =>
  sha256Hex(
    new TextEncoder().encode(
      JSON.stringify(input, (_, value: unknown) => {
        // JSONB can reorder object properties. Preserve array order, including message order.
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value
        return Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      }),
    ),
  )

// Hash the effective wire body, never the credential or transport headers.
// Increment the revision for incompatible changes to parsing or evidence mapping.
export async function reuse(
  scope: Tracking,
  provider: string,
  model: string,
  body: unknown,
  wire: unknown,
  run: () => Promise<CompletionResult>,
  replay: (content: string) => CompletionSuccess,
): Promise<CompletionResult> {
  const { token, sessionId, contactId, stage, validate } = scope
  const wireHash = await digest(wire)
  const fingerprint = await digest([
    'analysis-parser-3',
    provider,
    model,
    stage,
    contactId,
    scope.context,
    body,
    scope.force ? sessionId : null,
  ])
  const claim = (confirm?: string) =>
    apiRequest<Claim>(base + '/claim', {
      method: 'POST',
      token,
      body: {
        contactId,
        sessionId,
        provider,
        model,
        stage,
        fingerprint,
        wireHash,
        attempt: scope.attempt ?? 1,
        confirm,
      },
    })
  const pending = outstanding.get(fingerprint)
  if (pending?.token === token) {
    await retryLocal(pending.save)
    outstanding.delete(fingerprint)
  }
  let ticket = await claim()
  if ('uncertain' in ticket) {
    if (
      scope.background ||
      !(await confirmAction(
        '确认再次请求模型',
        '上次相同请求的计费状态未知。继续发送可能再次计费。',
        '继续发送',
      ))
    ) {
      throw new Error('上次请求状态未知，已暂停重复发送。')
    }
    ticket = await claim(ticket.uncertain)
  }
  if ('uncertain' in ticket) throw new Error('任务状态已更新，请重新查看进度。')
  if ('content' in ticket) {
    if (!validate(ticket.content)) throw new Error('已保存的分析结果无法通过校验。')
    return replay(ticket.content)
  }
  const result = await run()
  const d = result.diagnostics
  let accepted = false
  if (result.ok && (!result.truncated || scope.initialRequest) && !d.thinkingParamsDropped) {
    try {
      accepted = validate(result.content)
    } catch {
      /* caller reports the parsing error */
    }
  }
  const status = result.ok
    ? accepted
      ? 'success'
      : 'invalid'
    : result.kind === 'timeout' || result.kind === 'aborted'
      ? result.kind
      : d.status >= 400 && d.status < 500 && d.status !== 408
        ? 'rejected'
        : d.status === 200
          ? 'invalid'
          : 'unknown'
  const receipt = {
    id: ticket.id,
    status,
    input: d.actualInput ?? null,
    output: d.actualOutput ?? null,
    reasoning: d.reasoningTokens,
    cached: d.cachedTokens,
    written: d.writeTokens ?? null,
    result: accepted && result.ok ? result.content : undefined,
  }
  // Retrying the local receipt is safe. Never replay a provider request here.
  const save = () => apiRequest(base + '/finish', { token, method: 'POST', body: receipt })
  try {
    await retryLocal(save)
  } catch (error) {
    if (accepted) {
      if (outstanding.size >= 8) outstanding.delete(outstanding.keys().next().value!)
      outstanding.set(fingerprint, { token, save })
    }
    throw error
  }
  return result
}
