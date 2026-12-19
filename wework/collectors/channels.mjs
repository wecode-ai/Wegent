import { randomUUID } from 'node:crypto'
import { failure } from '../../packages/collaboration/src/project-integrations/report.ts'
import { requireValue } from '../../packages/collaboration/src/project-integrations/contract.ts'

function wireError(error) {
  if (!error) return
  const { code, source, current, proposed } = failure(error)
  return { code, source, current, proposed }
}

export class Channel {
  version = randomUUID()
  waiters = new Set()
  state = {}
  cancel = new AbortController()
  update({ phase, interval, lastRun, result, error, report, retryAt }) {
    this.version = randomUUID()
    const header = lastRun && {
      at: lastRun.at,
      mode: lastRun.mode,
      outcome: lastRun.outcome,
      pending: lastRun.pending,
      error: lastRun.error,
    }
    this.state = {
      phase,
      interval,
      lastRun: header,
      needsDecision: !!(result?.report?.waiting || result?.report?.pending),
      result,
      error: wireError(error),
      report,
      retryAt,
    }
    for (const wake of this.waiters) wake()
  }
  read(details = false) {
    const { phase, interval, error, lastRun, retryAt } = this.state
    if (details) return { ...this.state, version: this.version }
    return {
      phase,
      interval,
      lastRun,
      needsDecision: this.state.needsDecision,
      retryAt,
      version: this.version,
      error: error && { code: error.code, source: error.source },
    }
  }
  dispose() {
    this.cancel.abort()
    this.release?.()
    clearTimeout(this.expiry)
    for (const wake of this.waiters) wake()
  }
}

// Wake once per visible group, never with program data. Registration and version
// comparison are synchronous, so a change cannot fall between the two.
export function subscriptions(notify) {
  const leases = new Map()
  function release(subscription) {
    const entry = leases.get(subscription)
    if (!entry) return
    leases.delete(subscription)
    clearTimeout(entry.expiry)
    for (const channel of entry.targets) channel.waiters.delete(entry.wake)
  }
  function changes({ entries, subscription }, lookup) {
    requireValue(typeof subscription === 'string' && /^[a-f0-9-]{36}$/.test(subscription))
    requireValue(Array.isArray(entries) && entries.length <= 128, 'limit')
    release(subscription)
    if (!entries.length) return []
    const targets = new Set()
    const answers = []
    for (const [index, entry] of entries.entries()) {
      const channel = lookup(entry)
      if (!channel) answers.push({ index, missing: true })
      else {
        if (channel.version !== entry.version || (!channel.state.phase && !channel.state.interval))
          answers.push({ index, status: channel.read() })
        if (channel.state.phase || channel.state.interval) targets.add(channel)
      }
    }
    if (targets.size) {
      requireValue(leases.size < 128, 'busy')
      const wake = () => {
        release(subscription)
        notify(subscription)
      }
      const expiry = setTimeout(() => release(subscription), 45_000)
      expiry.unref()
      leases.set(subscription, { targets, wake, expiry })
      for (const channel of targets) channel.waiters.add(wake)
    }
    return answers
  }
  return {
    changes,
    close() {
      for (const id of leases.keys()) release(id)
    },
  }
}

// Register the intent synchronously. Stop may overtake authorization or even an
// earlier start packet in transit. A distinct, later user intent has a new ticket.
export function intents() {
  const pending = new Map()
  const cancelled = new Map()
  const suppressed = new Set()
  let recovering = true
  function cancel(key, ticket) {
    if (recovering) suppressed.add(key)
    const running = pending.get(key)
    if (running) {
      pending.delete(key)
      running.abort()
    }
    if (!ticket || cancelled.has(ticket)) return
    requireValue(typeof ticket === 'string' && /^[a-f0-9-]{36}$/.test(ticket), 'definition')
    if (cancelled.size >= 256) {
      const oldest = cancelled.keys().next().value
      clearTimeout(cancelled.get(oldest))
      cancelled.delete(oldest)
    }
    const expiry = setTimeout(() => cancelled.delete(ticket), 70_000)
    expiry.unref()
    cancelled.set(ticket, expiry)
  }
  async function start(key, ticket, restored, signal, operation) {
    if (restored && suppressed.has(key)) return
    if (recovering && !restored) suppressed.add(key)
    requireValue(!ticket || !cancelled.has(ticket), 'changed')
    requireValue(!pending.has(key), 'busy')
    const cancel = new AbortController()
    pending.set(key, cancel)
    try {
      return await operation(AbortSignal.any([signal, cancel.signal]))
    } finally {
      if (pending.get(key) === cancel) pending.delete(key)
    }
  }
  return {
    start,
    cancel,
    suppressed: key => suppressed.has(key),
    recovered() {
      recovering = false
      suppressed.clear()
    },
    active: () => pending.size > 0,
    close() {
      for (const controller of pending.values()) controller.abort()
      for (const timer of cancelled.values()) clearTimeout(timer)
      pending.clear()
      cancelled.clear()
    },
  }
}
