import {
  canUseEmbeddedBrowser,
  listenEmbeddedBrowserAgentState,
  listenEmbeddedBrowserCloseRequests,
  resolveEmbeddedBrowserAgentApproval,
  type EmbeddedBrowserAgentApproval,
  type EmbeddedBrowserAgentStateEvent,
} from '@/lib/embedded-browser'

export type BrowserAgentApprovalNoticeItem =
  | {
      kind: 'pending'
      id: string
      label: string
      event: EmbeddedBrowserAgentStateEvent
      approval: EmbeddedBrowserAgentApproval
    }
  | {
      kind: 'expired'
      id: string
      label: string
      action: string | null
      createdAtUnixMs: number
    }

export interface BrowserAgentApprovalSnapshot {
  activeNotice: BrowserAgentApprovalNoticeItem | null
  pendingCount: number
}

interface PendingEntry {
  event: EmbeddedBrowserAgentStateEvent
  approval: EmbeddedBrowserAgentApproval
  timer: ReturnType<typeof setTimeout> | null
}

interface ExpiredEntry {
  id: string
  label: string
  action: string | null
  createdAtUnixMs: number
}

const EMPTY_SNAPSHOT: BrowserAgentApprovalSnapshot = {
  activeNotice: null,
  pendingCount: 0,
}

export function createBrowserAgentApprovalSource() {
  const listeners = new Set<() => void>()
  const visibleLabelCounts = new Map<string, number>()
  const pendingByLabel = new Map<string, PendingEntry>()
  const expiredByLabel = new Map<string, ExpiredEntry>()
  let snapshot: BrowserAgentApprovalSnapshot = EMPTY_SNAPSHOT
  let listening = false
  let generation = 0
  let detachStops: Array<() => void> = []

  const isLabelVisible = (label: string) => (visibleLabelCounts.get(label) ?? 0) > 0

  const clearPendingTimer = (entry: PendingEntry | undefined) => {
    if (entry?.timer) clearTimeout(entry.timer)
  }

  const removePending = (label: string): boolean => {
    const existing = pendingByLabel.get(label)
    if (!existing) return false
    clearPendingTimer(existing)
    pendingByLabel.delete(label)
    return true
  }

  const recomputeSnapshot = () => {
    const now = Date.now()
    let hiddenPending: PendingEntry[] = []
    for (const [label, entry] of pendingByLabel) {
      if (entry.approval.expiresAtUnixMs <= now) {
        clearPendingTimer(entry)
        pendingByLabel.delete(label)
        continue
      }
      if (!isLabelVisible(label)) hiddenPending.push(entry)
    }

    let nextNotice: BrowserAgentApprovalNoticeItem | null = null
    if (hiddenPending.length > 0) {
      hiddenPending = hiddenPending.sort(
        (a, b) => b.event.createdAtUnixMs - a.event.createdAtUnixMs
      )
      const latest = hiddenPending[0]
      nextNotice = {
        kind: 'pending',
        id: latest.approval.approvalId,
        label: latest.event.label,
        event: latest.event,
        approval: latest.approval,
      }
    } else {
      let latestExpired: ExpiredEntry | null = null
      for (const [label, entry] of expiredByLabel) {
        if (isLabelVisible(label)) continue
        if (!latestExpired || entry.createdAtUnixMs > latestExpired.createdAtUnixMs) {
          latestExpired = entry
        }
      }
      if (latestExpired) {
        nextNotice = {
          kind: 'expired',
          id: latestExpired.id,
          label: latestExpired.label,
          action: latestExpired.action,
          createdAtUnixMs: latestExpired.createdAtUnixMs,
        }
      }
    }

    const nextPendingCount = hiddenPending.length
    const prev = snapshot
    if (
      prev.pendingCount === nextPendingCount &&
      prev.activeNotice?.kind === nextNotice?.kind &&
      prev.activeNotice?.id === nextNotice?.id &&
      prev.activeNotice?.label === nextNotice?.label
    ) {
      return
    }
    snapshot =
      nextNotice === null && nextPendingCount === 0
        ? EMPTY_SNAPSHOT
        : { activeNotice: nextNotice, pendingCount: nextPendingCount }
    for (const listener of listeners) listener()
  }

  const handleAgentState = (event: EmbeddedBrowserAgentStateEvent) => {
    const label = event.label?.trim()
    if (!label) return
    if (
      event.status === 'needs_user' &&
      event.approval &&
      event.approval.expiresAtUnixMs > Date.now()
    ) {
      removePending(label)
      expiredByLabel.delete(label)
      const remainingMs = Math.max(1, event.approval.expiresAtUnixMs - Date.now() + 50)
      const approvalId = event.approval.approvalId
      const timer = setTimeout(() => {
        const current = pendingByLabel.get(label)
        if (current?.approval.approvalId !== approvalId) return
        removePending(label)
        recomputeSnapshot()
      }, remainingMs)
      pendingByLabel.set(label, { event, approval: event.approval, timer })
      recomputeSnapshot()
      return
    }

    const hadPending = removePending(label)
    if (event.status === 'needs_user' && event.errorCode === 'approval_expired') {
      if (!isLabelVisible(label)) {
        expiredByLabel.set(label, {
          id: `expired:${label}:${event.createdAtUnixMs}`,
          label,
          action: event.action,
          createdAtUnixMs: event.createdAtUnixMs,
        })
      }
      recomputeSnapshot()
      return
    }

    const clearedExpired =
      (event.status === 'running' ||
        event.status === 'idle' ||
        event.status === 'paused' ||
        event.errorCode === 'approval_rejected' ||
        event.errorCode === 'approval_cancelled') &&
      expiredByLabel.delete(label)
    if (hadPending || clearedExpired) recomputeSnapshot()
  }

  const handleClose = (label: string) => {
    const removedPending = removePending(label)
    const removedExpired = expiredByLabel.delete(label)
    if (removedPending || removedExpired) recomputeSnapshot()
  }

  const startListening = () => {
    if (listening || !canUseEmbeddedBrowser()) return
    listening = true
    const currentGen = ++generation
    const retain = (pending: Promise<() => void> | null | undefined) => {
      if (!pending) return
      void pending
        .then(stop => {
          if (listening && generation === currentGen) detachStops.push(stop)
          else stop()
        })
        .catch(error =>
          console.error('[Wework] Failed to listen to embedded browser approval events:', error)
        )
    }
    retain(listenEmbeddedBrowserAgentState(handleAgentState))
    retain(listenEmbeddedBrowserCloseRequests(event => handleClose(event.label)))
  }

  const stopListening = () => {
    if (!listening) return
    listening = false
    generation += 1
    const stops = detachStops
    detachStops = []
    for (const stop of stops) stop()
    for (const entry of pendingByLabel.values()) clearPendingTimer(entry)
    pendingByLabel.clear()
    expiredByLabel.clear()
    snapshot = EMPTY_SNAPSHOT
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      startListening()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          const closingGen = generation
          queueMicrotask(() => {
            if (listeners.size === 0 && generation === closingGen) stopListening()
          })
        }
      }
    },
    registerVisibleBrowserLabel(label: string) {
      const normalized = label.trim()
      if (!normalized) return
      visibleLabelCounts.set(normalized, (visibleLabelCounts.get(normalized) ?? 0) + 1)
      expiredByLabel.delete(normalized)
      recomputeSnapshot()
    },
    unregisterVisibleBrowserLabel(label: string) {
      const normalized = label.trim()
      if (!normalized) return
      const next = (visibleLabelCounts.get(normalized) ?? 0) - 1
      if (next <= 0) visibleLabelCounts.delete(normalized)
      else visibleLabelCounts.set(normalized, next)
      recomputeSnapshot()
    },
    dismissExpired(label: string) {
      if (expiredByLabel.delete(label)) recomputeSnapshot()
    },
    async resolveApproval(label: string, approvalId: string, approved: boolean) {
      try {
        await resolveEmbeddedBrowserAgentApproval(approvalId, approved, label)
        const current = pendingByLabel.get(label)
        if (current?.approval.approvalId === approvalId) {
          removePending(label)
          recomputeSnapshot()
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/expired|not found/i.test(message)) {
          const current = pendingByLabel.get(label)
          if (current?.approval.approvalId === approvalId) {
            removePending(label)
            recomputeSnapshot()
          }
          return
        }
        throw error
      }
    },
    handleAgentState,
    handleClose,
    resetForTests() {
      stopListening()
      visibleLabelCounts.clear()
      snapshot = EMPTY_SNAPSHOT
    },
  }
}

export const browserAgentApprovalSource = createBrowserAgentApprovalSource()
