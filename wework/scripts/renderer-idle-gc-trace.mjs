import assert from 'node:assert/strict'
import {
  collectProtocolEvents,
  readCompletedPerformanceTrace,
  waitForCompletedPerformanceTrace,
} from './ai-verify-devtools.mjs'
import {
  rendererPhaseWindowKeys,
  summarizeRendererGcMetadata,
  summarizeRendererPhaseTrace,
} from './renderer-profile-diagnostics.mjs'

const maximumTraceBytes = 32 * 1024 * 1024
const traceBufferSizeInKb = 8 * 1024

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
        const summary = summarizeRendererPhaseTrace(
          formatTrace(trace, pids, undefined, rendererOrigin),
          phase
        )
        const windows =
          phase === 'concurrent'
            ? Object.values(summary.phases)
            : [{ window: summary[rendererPhaseWindowKeys[phase]], threadCpu: summary.threadCpu }]
        const gcWindow =
          phase === 'idle'
            ? summary.idleWindowUs
            : phase === 'concurrent'
              ? Number.isFinite(summary.concurrentConversationWindowUs?.start)
                ? {
                    start: summary.concurrentConversationWindowUs.start,
                    end: Number.isFinite(summary.concurrentPendingWindowUs?.end)
                      ? summary.concurrentPendingWindowUs.end
                      : Infinity,
                  }
                : { start: Infinity, end: -Infinity }
              : undefined
        result = {
          ...summary,
          gcMetadata: summarizeRendererGcMetadata(trace, pids, gcWindow),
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
