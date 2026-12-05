import assert from 'node:assert/strict'
import {
  collectProtocolEvents,
  readCompletedPerformanceTrace,
  waitForCompletedPerformanceTrace,
} from './ai-verify-devtools.mjs'

export function createRendererIdleGcTrace({ client, command, target, pids, formatTrace }) {
  let result
  let active
  // A lost protocol response does not prove that native tracing stopped.
  let cleanupNeeded = false
  let cleanupAfter = 0

  const cleanup = async () => {
    if (!cleanupNeeded) return
    let initial = { events: [], cursor: cleanupAfter, lost: 0 }
    try {
      initial = await collectProtocolEvents(client, target, cleanupAfter)
    } catch (error) {
      console.warn('[renderer-profile] Phase GC cleanup events unavailable:', error.name)
    }
    try {
      if (!initial.events.some(event => event.method === 'Tracing.tracingComplete'))
        await command('Tracing.end')
      cleanupNeeded = false
      const { stream } = await waitForCompletedPerformanceTrace(client, target, {
        events: initial.events,
        after: initial.cursor,
        lostEvents: initial.lost,
      })
      await command('IO.close', { handle: stream })
    } catch (error) {
      console.warn('[renderer-profile] Phase GC trace cleanup failed:', error.name)
    }
  }

  return {
    get result() {
      return result
    },
    cleanup,
    async start() {
      assert.equal(active, undefined, 'The preceding renderer GC phase must finish first')
      if (cleanupNeeded) {
        result = { unavailable: true, stage: 'preceding-trace-unfinished' }
        return
      }
      const startedAt = performance.now()
      try {
        const { cursor: after } = await collectProtocolEvents(client, target)
        cleanupAfter = after
        cleanupNeeded = true
        await command('Tracing.start', {
          categories: 'v8,blink.user_timing',
          transferMode: 'ReturnAsStream',
        })
        active = { after, setupMs: performance.now() - startedAt }
      } catch (error) {
        result = { unavailable: true, stage: 'start' }
        console.warn('[renderer-profile] Idle GC trace could not start:', error.name)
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
        cleanupNeeded = false
      } catch (error) {
        result = { unavailable: true, stage: 'finish' }
        console.warn('[renderer-profile] Idle GC trace could not finish:', error.name)
        return
      }
      try {
        const { trace, traceDataLoss, lost } = await readCompletedPerformanceTrace(
          client,
          command,
          target,
          { after }
        )
        result = {
          ...formatTrace(trace, pids),
          traceDataLoss,
          lostEvents: lost,
          setupMs,
          exportMs: performance.now() - startedAt,
        }
      } catch (error) {
        result = { unavailable: true, stage: 'export' }
        console.warn('[renderer-profile] Idle GC trace could not export:', error.name)
      }
    },
  }
}
