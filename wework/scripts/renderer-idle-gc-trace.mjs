import assert from 'node:assert/strict'
import { summarizeTurnStalls } from './renderer-profile-turns.mjs'
import {
  collectProtocolEvents,
  readCompletedPerformanceTrace,
  waitForCompletedPerformanceTrace,
} from './ai-verify-devtools.mjs'
import {
  rendererPhaseWindowKeys,
  summarizeRendererPhaseTrace,
} from './renderer-profile-diagnostics.mjs'

const maximumTraceBytes = 32 * 1024 * 1024
const traceBufferSizeInKb = 8 * 1024

function heapBytes(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Export only bounded native GC metadata, never arbitrary trace arguments. */
export function summarizeRendererGcMetadata(trace, rendererPids, window) {
  const pids = new Set(rendererPids)
  const reasons = new Set([
    'allocation failure',
    'allocation limit',
    'context disposal',
    'idle task',
    'memory pressure',
    'memory reducer',
    'memoryreducer',
    'testing',
    'finalize incremental marking via task',
    'finalize incremental marking via stack guard',
  ])
  const result = {
    events: 0,
    cycles: [],
    omittedCycles: 0,
    reasons: {},
    flags: {},
    forcedEvents: 0,
    maximumHeapBeforeBytes: 0,
    maximumHeapAfterBytes: 0,
  }
  for (const event of trace.traceEvents) {
    if (
      !pids.has(event.pid) ||
      (window && (event.ts + (event.dur ?? 0) < window.start || event.ts > window.end)) ||
      !/^(?:MajorGC|MinorGC|V8\.GC)/.test(event.name) ||
      typeof event.cat !== 'string' ||
      !event.cat
        .split(',')
        .some(category =>
          ['v8', 'disabled-by-default-v8.gc', 'devtools.timeline'].includes(category)
        )
    )
      continue
    const args = event.args?.data ?? event.args
    if (!args || typeof args !== 'object') continue
    result.events++
    const reason =
      typeof args.reason === 'string' && reasons.has(args.reason.toLowerCase())
        ? args.reason.toLowerCase()
        : Number.isInteger(args.reason) && args.reason >= 0 && args.reason <= 255
          ? `code:${args.reason}`
          : 'other'
    result.reasons[reason] = (result.reasons[reason] ?? 0) + 1
    if (Number.isInteger(args.flags) && args.flags >= 0 && args.flags <= 255)
      result.flags[args.flags] = (result.flags[args.flags] ?? 0) + 1
    // Only top-level cycles have meaningful heap deltas. Nested V8 slices overlap.
    if (
      (event.name === 'MajorGC' || event.name === 'MinorGC') &&
      event.ph === 'X' &&
      Number.isFinite(window?.start) &&
      Number.isFinite(event.ts) &&
      Number.isFinite(event.dur) &&
      event.dur >= 0
    ) {
      if (result.cycles.length >= 32) result.omittedCycles++
      else
        result.cycles.push({
          type: event.name,
          offsetUs: event.ts - window.start,
          durationUs: event.dur,
          reason,
          beforeBytes: heapBytes(args.usedHeapSizeBefore),
          afterBytes: heapBytes(args.usedHeapSizeAfter),
        })
    }
    if (args.forced === true) result.forcedEvents++
    for (const [field, key] of [
      ['usedHeapSizeBefore', 'maximumHeapBeforeBytes'],
      ['usedHeapSizeAfter', 'maximumHeapAfterBytes'],
    ])
      if (Number.isSafeInteger(args[field]) && args[field] >= 0)
        result[key] = Math.max(result[key], args[field])
  }
  return result
}

export function createRendererPhaseTrace({
  client,
  command,
  target,
  pids,
  formatTrace,
  phase,
  rendererOrigin,
}) {
  assert.ok(phase === 'concurrent' || Object.hasOwn(rendererPhaseWindowKeys, phase))
  const categories = [
    'toplevel',
    'v8',
    'blink.user_timing',
    ...(phase === 'single-task'
      ? ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8.execute']
      : []),
  ]
  let result
  let active
  // A lost protocol response does not prove that native tracing stopped.
  let cleanupNeeded = false
  let cleanupAfter = 0
  let tracingEnded = false

  const cleanup = async () => {
    if (!cleanupNeeded) return
    let initial = { events: [], cursor: cleanupAfter, lost: 0 }
    try {
      initial = await collectProtocolEvents(client, target, cleanupAfter)
    } catch (error) {
      console.warn('[renderer-profile] Phase trace cleanup events unavailable:', error.name)
    }
    try {
      if (
        !tracingEnded &&
        !initial.events.some(event => event.method === 'Tracing.tracingComplete')
      )
        await command('Tracing.end')
      tracingEnded = true
      const { stream } = await waitForCompletedPerformanceTrace(client, target, {
        events: initial.events,
        after: initial.cursor,
        lostEvents: initial.lost,
      })
      await command('IO.close', { handle: stream })
      cleanupNeeded = false
    } catch (error) {
      console.warn('[renderer-profile] Phase trace cleanup failed:', error.name)
    }
  }

  return {
    get result() {
      return result
    },
    cleanup,
    async start() {
      assert.equal(active, undefined, 'The preceding renderer trace phase must finish first')
      result = undefined
      if (cleanupNeeded) {
        result = { unavailable: true, stage: 'preceding-trace-unfinished' }
        return
      }
      const startedAt = performance.now()
      try {
        const { cursor: after } = await collectProtocolEvents(client, target)
        cleanupAfter = after
        cleanupNeeded = true
        tracingEnded = false
        await command('Tracing.start', {
          traceConfig: {
            includedCategories: categories,
            recordMode: 'recordContinuously',
            traceBufferSizeInKb,
          },
          transferMode: 'ReturnAsStream',
        })
        active = { after, setupMs: performance.now() - startedAt }
      } catch (error) {
        result = { unavailable: true, stage: 'start' }
        console.warn('[renderer-profile] Phase trace could not start:', error.name)
        await cleanup()
      }
    },
    async stop() {
      if (!active) return
      const { after, setupMs } = active
      active = undefined
      const startedAt = performance.now()
      try {
        await command('Tracing.end')
        tracingEnded = true
      } catch (error) {
        result = { unavailable: true, stage: 'finish' }
        console.warn('[renderer-profile] Phase trace could not finish:', error.name)
        return
      }
      try {
        const { trace, traceDataLoss, lost } = await readCompletedPerformanceTrace(
          client,
          async (method, params) => {
            const response = await command(method, params)
            if (method === 'IO.close') cleanupNeeded = false
            return response
          },
          target,
          { after },
          { maxBytes: maximumTraceBytes }
        )
        const formatted = formatTrace(trace, pids, undefined, rendererOrigin)
        const summary = summarizeRendererPhaseTrace(formatted, phase)
        const windows =
          phase === 'concurrent'
            ? Object.values(summary.phases)
            : [{ window: summary[rendererPhaseWindowKeys[phase]], threadCpu: summary.threadCpu }]
        result = {
          ...summary,
          ...(phase === 'single-task' && {
            turnStalls: summarizeTurnStalls(
              summary.turnTasks,
              formatted.traceEvents,
              trace.traceEvents
            ),
          }),
          gcMetadata: summarizeRendererGcMetadata(
            trace,
            pids,
            summary[rendererPhaseWindowKeys[phase]]
          ),
          complete:
            windows.every(
              ({ window, threadCpu }) =>
                Number.isFinite(window?.start) &&
                Number.isFinite(window?.end) &&
                window.end > window.start &&
                threadCpu.omittedThreads === 0
            ) &&
            !traceDataLoss &&
            lost === 0 &&
            summary.retention.discardedSlices === 0 &&
            summary.retention.discardedMetadata === 0,
          categories,
          maximumTraceBytes,
          traceBufferSizeInKb,
          recordMode: 'recordContinuously',
          observer: 'Native trace recording has nonzero overhead; no CPU or heap sampling.',
          traceDataLoss,
          lostEvents: lost,
          setupMs,
          exportMs: performance.now() - startedAt,
        }
      } catch (error) {
        result = {
          unavailable: true,
          stage: 'export',
          ...(error.code === 'PROTOCOL_STREAM_MAX_BYTES' && { reason: 'trace-byte-limit' }),
        }
        console.warn('[renderer-profile] Phase trace could not export:', error.name)
      }
    },
  }
}
