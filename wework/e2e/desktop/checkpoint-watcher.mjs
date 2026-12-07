import assert from 'node:assert/strict'

export const CHECKPOINT_PROGRESS_PREFIX = '[desktop-e2e] checkpoint progress:'
const CHECKPOINT_PROGRESS_SUFFIX_END = '\n'

export function consumeCheckpointProgress(tail, chunk, prefix = CHECKPOINT_PROGRESS_PREFIX) {
  let pending = tail + chunk
  let progress = false
  for (;;) {
    const startIndex = pending.indexOf(prefix)
    if (startIndex < 0) {
      pending = pending.slice(-prefix.length + 1)
      break
    }
    const endIndex = pending.indexOf(CHECKPOINT_PROGRESS_SUFFIX_END, startIndex + prefix.length)
    if (endIndex < 0) {
      pending = pending.slice(startIndex).slice(-4096)
      break
    }
    pending = pending.slice(endIndex + CHECKPOINT_PROGRESS_SUFFIX_END.length)
    progress = true
  }
  return { tail: pending, progress }
}

/** Values configured by the scheduler in milliseconds. */
export function validateCheckpointWatchdog({ totalTimeoutMs, outputSilenceTimeoutMs }) {
  assert.ok(
    Number.isSafeInteger(totalTimeoutMs) && totalTimeoutMs > 0,
    'WEWORK_E2E_CHECKPOINT_TIMEOUT_MS must be a positive integer'
  )
  assert.ok(
    Number.isSafeInteger(outputSilenceTimeoutMs) && outputSilenceTimeoutMs > 0,
    'WEWORK_E2E_OUTPUT_SILENCE_TIMEOUT_MS must be a positive integer'
  )
  assert.ok(
    outputSilenceTimeoutMs <= totalTimeoutMs,
    'WEWORK_E2E_OUTPUT_SILENCE_TIMEOUT_MS must not exceed the checkpoint timeout'
  )
  return { totalTimeoutMs, outputSilenceTimeoutMs }
}

export function createCheckpointWatchdog({
  label,
  startedAt = Date.now(),
  now = Date.now,
  totalTimeoutMs,
  outputSilenceTimeoutMs,
  onExpired,
  intervalMs = 250,
  installInterval = callback => setInterval(callback, intervalMs),
}) {
  validateCheckpointWatchdog({ totalTimeoutMs, outputSilenceTimeoutMs })
  assert.ok(intervalMs > 0, 'The watchdog interval must be positive')
  assert.equal(typeof onExpired, 'function', 'The watchdog requires an expiry callback')

  let lastOutputAt = startedAt
  let lastProgressAt = startedAt
  let stopped = false
  const tick = () => {
    if (stopped) return
    const observedAt = now()
    let reason = null
    if (observedAt - lastOutputAt >= outputSilenceTimeoutMs) {
      reason = {
        kind: 'output-silence',
        elapsedMs: observedAt - lastProgressAt,
        silentMs: observedAt - lastOutputAt,
      }
    } else if (observedAt - lastProgressAt >= totalTimeoutMs) {
      reason = {
        kind: 'total-timeout',
        elapsedMs: observedAt - lastProgressAt,
        silentMs: observedAt - lastOutputAt,
      }
    }
    if (!reason) return
    stopped = true
    clearInterval(timer)
    onExpired({ label, ...reason })
  }
  const timer = installInterval(tick)
  if (typeof timer.unref === 'function') timer.unref()

  return {
    /** Progress is externally observable work and earns a new total budget. */
    observeProgress(at = now()) {
      if (stopped) return
      lastProgressAt = at
      lastOutputAt = at
    },
    observeOutput(at = now()) {
      if (stopped) return
      lastOutputAt = at
    },
    stop() {
      if (stopped) return
      stopped = true
      clearInterval(timer)
    },
  }
}
