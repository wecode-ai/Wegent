import { randomUUID } from 'node:crypto'
import { BROWSER_OPERATION_DEADLINE } from './browser-operation-timeout.js'

export const BROWSER_APPROVAL_TIMEOUT_MS = 60_000

export interface BrowserAgentApproval {
  approvalId: string
  risk: string
  actionKind: string
  reason: string
  target: unknown
  pageUrl: string | null
  pageTitle: string | null
  expiresAtUnixMs: number
}

export interface BrowserAgentApprovalPageContext {
  pageUrl?: string | null
  pageTitle?: string | null
}

function sanitizeApprovalPageUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`
    }
    if (parsed.protocol === 'file:') {
      return `file://${parsed.pathname.slice(0, 240)}`
    }
    return null
  } catch {
    return null
  }
}

function sanitizeApprovalPageTitle(rawTitle: unknown): string | null {
  if (typeof rawTitle !== 'string') return null
  const trimmed = rawTitle.trim()
  return trimmed ? trimmed.slice(0, 120) : null
}

export type BrowserApprovalDecision = 'approved' | 'rejected' | 'expired' | 'cancelled'

interface PendingApproval {
  previous?: PendingApproval
  next?: PendingApproval
  label: string
  payload: BrowserAgentApproval
  createdAtUnixMs: number
  decision: Promise<BrowserApprovalDecision>
  finish: (decision: BrowserApprovalDecision, notify?: boolean) => void
}

export class BrowserAgentApprovals {
  private readonly pending = new Map<string, PendingApproval>()
  private readonly newest = new Map<string, PendingApproval>()

  constructor(private readonly onChange: (label: string) => void) {}

  register(
    label: string,
    action: string,
    result: Record<string, unknown>,
    pageContext?: BrowserAgentApprovalPageContext,
    operationDeadline?: number
  ): BrowserAgentApproval | null {
    const error = result.error as { code?: unknown } | undefined
    if (error?.code !== 'approval_required') return null
    const remaining =
      operationDeadline === undefined
        ? BROWSER_APPROVAL_TIMEOUT_MS
        : Math.min(BROWSER_APPROVAL_TIMEOUT_MS, operationDeadline - performance.now())
    if (remaining <= 0) throw new Error('Browser operation deadline elapsed before approval')
    const timeoutMs = Math.max(1, Math.floor(remaining))
    const createdAtUnixMs = Date.now()
    const source = (result.approval ?? {}) as Record<string, unknown>
    const payload: BrowserAgentApproval = {
      approvalId: `browser-approval-${randomUUID()}`,
      risk: typeof source.risk === 'string' ? source.risk : 'high',
      actionKind: typeof source.actionKind === 'string' ? source.actionKind : action,
      reason:
        typeof source.reason === 'string'
          ? source.reason
          : 'This browser action may change data on the page.',
      target: source.target ?? null,
      pageUrl: sanitizeApprovalPageUrl(pageContext?.pageUrl ?? source.pageUrl),
      pageTitle: sanitizeApprovalPageTitle(pageContext?.pageTitle ?? source.pageTitle),
      expiresAtUnixMs: createdAtUnixMs + timeoutMs,
    }
    let resolve!: (decision: BrowserApprovalDecision) => void
    const decision = new Promise<BrowserApprovalDecision>(complete => {
      resolve = complete
    })
    const timer = setTimeout(() => entry.finish('expired'), timeoutMs)
    timer.unref()
    const entry: PendingApproval = {
      label,
      previous: this.newest.get(label),
      payload,
      createdAtUnixMs,
      decision,
      finish: (outcome, notify = true) => {
        if (!this.pending.delete(payload.approvalId)) return
        clearTimeout(timer)
        if (entry.previous) entry.previous.next = entry.next
        if (entry.next) entry.next.previous = entry.previous
        else if (entry.previous) this.newest.set(label, entry.previous)
        else this.newest.delete(label)
        entry.previous = entry.next = undefined
        resolve(outcome)
        if (notify) this.onChange(entry.label)
      },
    }
    if (entry.previous) entry.previous.next = entry
    this.newest.set(label, entry)
    this.pending.set(payload.approvalId, entry)
    result.approval = payload
    return payload
  }

  latest(label: string): BrowserAgentApproval | null {
    return this.latestPending(label, Date.now())?.payload ?? null
  }

  private latestPending(label: string, now: number) {
    let entry = this.newest.get(label)
    while (entry && entry.payload.expiresAtUnixMs <= now) entry = entry.previous
    return entry
  }

  activeByLabel(): Map<string, { approval: BrowserAgentApproval; createdAtUnixMs: number }> {
    const result = new Map<string, { approval: BrowserAgentApproval; createdAtUnixMs: number }>()
    const now = Date.now()
    for (const label of this.newest.keys()) {
      const entry = this.latestPending(label, now)
      if (entry) {
        result.set(entry.label, { approval: entry.payload, createdAtUnixMs: entry.createdAtUnixMs })
      }
    }
    return result
  }

  async wait(
    label: string,
    approvalId: string,
    signal: AbortSignal
  ): Promise<BrowserApprovalDecision> {
    const entry = this.required(label, approvalId)
    const cancel = () =>
      entry.finish(signal.reason === BROWSER_OPERATION_DEADLINE ? 'expired' : 'cancelled')
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    try {
      return await entry.decision
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  resolve(label: string, approvalId: string, approved: boolean): void {
    const entry = this.required(label, approvalId)
    if (entry.payload.expiresAtUnixMs <= Date.now()) {
      entry.finish('expired')
      throw new Error('Browser approval request expired')
    }
    entry.finish(approved ? 'approved' : 'rejected')
  }

  cancelLabel(label: string, options?: { closing: boolean }): void {
    let entry = this.newest.get(label)
    while (entry) {
      const previous = entry.previous
      // Closing a tab publishes its final closed state after every decision has settled.
      entry.finish('cancelled', !options?.closing)
      entry = previous
    }
  }

  private required(label: string, approvalId: string): PendingApproval {
    const entry = this.pending.get(approvalId)
    if (!entry) throw new Error('Browser approval request not found')
    if (entry.label !== label)
      throw new Error('Browser approval request belongs to a different label')
    return entry
  }
}
