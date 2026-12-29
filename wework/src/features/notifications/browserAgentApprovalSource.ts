import {
  canUseEmbeddedBrowser,
  getEmbeddedBrowserAgentApprovalStates,
  listenEmbeddedBrowserAgentState,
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
  event: EmbeddedBrowserAgentStateEvent
}

const EMPTY_SNAPSHOT: BrowserAgentApprovalSnapshot = {
  activeNotice: null,
  pendingCount: 0,
}

export function createBrowserAgentApprovalSource() {
  const listeners = new Set<() => void>()
  const labelListeners = new Map<
    string,
    Set<(event: EmbeddedBrowserAgentStateEvent | null) => void>
  >()
  const visibleLabelCounts = new Map<string, number>()
  const pendingByLabel = new Map<string, PendingEntry>()
  const expiredByLabel = new Map<string, ExpiredEntry>()
  const pausedByLabel = new Map<string, EmbeddedBrowserAgentStateEvent>()
  let snapshot: BrowserAgentApprovalSnapshot = EMPTY_SNAPSHOT
  let listening = false
  let generation = 0
  let detachStops: Array<() => void> = []

  const isLabelVisible = (label: string) => (visibleLabelCounts.get(label) ?? 0) > 0

  const approvalState = (label: string) => {
    const pending = pendingByLabel.get(label)
    return pending && pending.approval.expiresAtUnixMs > Date.now()
      ? pending.event
      : (expiredByLabel.get(label)?.event ?? pausedByLabel.get(label) ?? null)
  }

  const publishLabel = (label: string, fallback: EmbeddedBrowserAgentStateEvent | null = null) => {
    const event = approvalState(label) ?? fallback
    for (const listener of labelListeners.get(label) ?? []) listener(event)
  }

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
    let hiddenPendingCount = 0
    let latestPending: PendingEntry | null = null
    for (const [label, entry] of pendingByLabel) {
      if (entry.approval.expiresAtUnixMs <= now) {
        clearPendingTimer(entry)
        pendingByLabel.delete(label)
        publishLabel(label)
        continue
      }
      if (isLabelVisible(label)) continue
      hiddenPendingCount++
      if (!latestPending || entry.event.createdAtUnixMs >= latestPending.event.createdAtUnixMs) {
        latestPending = entry
      }
    }

    let nextNotice: BrowserAgentApprovalNoticeItem | null = null
    if (latestPending) {
      const latest = latestPending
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

    const nextPendingCount = hiddenPendingCount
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

  const handleAgentState = (event: EmbeddedBrowserAgentStateEvent, publish = true) => {
    const label = event.label?.trim()
    if (!label) return
    if (event.status === 'closed') {
      handleClose(label, publish)
      return
    }
    if (event.status === 'paused') pausedByLabel.set(label, event)
    else pausedByLabel.delete(label)
    const expired = expiredByLabel.get(label)
    const retryStarted =
      event.startedOperation &&
      event.startedOperation.action === expired?.action &&
      event.startedOperation.target === expired?.event.target
    const clearedExpired =
      (retryStarted || event.status === 'paused') && expiredByLabel.delete(label)
    const approvalExpired = event.status === 'needs_user' && event.errorCode === 'approval_expired'
    if (approvalExpired) {
      // An expiration can be delivered with a different, still pending approval.
      expiredByLabel.set(label, {
        id: `expired:${label}:${event.createdAtUnixMs}`,
        label,
        action: event.action,
        createdAtUnixMs: event.createdAtUnixMs,
        event: { ...event, approval: null },
      })
    }
    if (
      event.status !== 'paused' &&
      event.approval &&
      event.approval.expiresAtUnixMs > Date.now()
    ) {
      removePending(label)
      const remainingMs = Math.max(1, event.approval.expiresAtUnixMs - Date.now() + 50)
      const approvalId = event.approval.approvalId
      const timer = setTimeout(() => {
        const current = pendingByLabel.get(label)
        if (current?.approval.approvalId !== approvalId) return
        removePending(label)
        publishLabel(label)
        recomputeSnapshot()
      }, remainingMs)
      pendingByLabel.set(label, { event, approval: event.approval, timer })
      publishLabel(label)
      if (publish) recomputeSnapshot()
      return
    }

    const hadPending = removePending(label)
    publishLabel(label, event)
    if (publish && (hadPending || approvalExpired || clearedExpired)) recomputeSnapshot()
  }

  const handleClose = (label: string, publish = true) => {
    const removedPending = removePending(label)
    const removedExpired = expiredByLabel.delete(label)
    pausedByLabel.delete(label)
    publishLabel(label)
    if (publish && (removedPending || removedExpired)) recomputeSnapshot()
    return removedPending || removedExpired
  }

  const startListening = () => {
    if (listening || !canUseEmbeddedBrowser()) return
    listening = true
    const currentGen = ++generation
    let observedLabels: Set<string> | null = new Set()
    const isCurrent = () => listening && generation === currentGen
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
    const agentEvents = listenEmbeddedBrowserAgentState(event => {
      if (!isCurrent()) return
      if ('labels' in event) {
        let changed = false
        for (const label of event.labels) {
          observedLabels?.add(label)
          if (handleClose(label, false)) changed = true
        }
        if (changed) recomputeSnapshot()
        return
      }
      observedLabels?.add(event.label)
      handleAgentState(event)
    })
    retain(agentEvents)
    if (agentEvents) {
      void agentEvents
        .then(() => (isCurrent() ? getEmbeddedBrowserAgentApprovalStates() : []))
        .then(events => {
          if (!isCurrent()) return
          for (const event of events) {
            // Live events always take precedence over the asynchronous startup snapshot.
            if (!observedLabels?.has(event.label)) handleAgentState(event, false)
          }
          recomputeSnapshot()
        })
        .catch(error =>
          console.error('[Wework] Failed to restore embedded browser approvals:', error)
        )
        .finally(() => {
          observedLabels = null
        })
    }
  }

  const stopWhenUnobserved = () => {
    if (listeners.size || labelListeners.size) return
    const closingGen = generation
    queueMicrotask(() => {
      if (!listeners.size && !labelListeners.size && generation === closingGen) stopListening()
    })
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
    pausedByLabel.clear()
    snapshot = EMPTY_SNAPSHOT
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      startListening()
      return () => {
        listeners.delete(listener)
        stopWhenUnobserved()
      }
    },
    subscribeAgentState(
      label: string,
      listener: (event: EmbeddedBrowserAgentStateEvent | null) => void
    ) {
      const normalized = label.trim()
      let observers = labelListeners.get(normalized)
      if (!observers) {
        observers = new Set()
        labelListeners.set(normalized, observers)
      }
      observers.add(listener)
      startListening()
      listener(approvalState(normalized))
      return () => {
        observers.delete(listener)
        if (!observers.size && labelListeners.get(normalized) === observers)
          labelListeners.delete(normalized)
        stopWhenUnobserved()
      }
    },
    registerVisibleBrowserLabel(label: string) {
      const normalized = label.trim()
      if (!normalized) return
      visibleLabelCounts.set(normalized, (visibleLabelCounts.get(normalized) ?? 0) + 1)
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
      if (expiredByLabel.delete(label)) {
        publishLabel(label)
        recomputeSnapshot()
      }
    },
    async resolveApproval(label: string, approvalId: string, approved: boolean) {
      try {
        await resolveEmbeddedBrowserAgentApproval(approvalId, approved, label)
        const current = pendingByLabel.get(label)
        if (current?.approval.approvalId === approvalId) {
          removePending(label)
          publishLabel(label)
          recomputeSnapshot()
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/expired|not found/i.test(message)) {
          const current = pendingByLabel.get(label)
          if (current?.approval.approvalId === approvalId) {
            removePending(label)
            publishLabel(label)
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
      labelListeners.clear()
      snapshot = EMPTY_SNAPSHOT
    },
  }
}

export const browserAgentApprovalSource = createBrowserAgentApprovalSource()
