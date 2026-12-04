import { availableParallelism, loadavg } from 'node:os'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'
import { createDevtoolsClient, readProtocolStream } from './ai-verify-devtools.mjs'

const idleGcStart = 'wework-profile:idle-gc-start'
const idleGcEnd = 'wework-profile:idle-gc-end'
const maxIdleGcEvents = 256

export function formatIdleGcTrace(trace, rendererPids) {
  const events = trace.traceEvents.filter(event => rendererPids.includes(event.pid))
  const marker = name =>
    events.find(event => event.name === name && event.ph === 'I' && Number.isFinite(event.ts))
  const start = marker(idleGcStart)
  const end = marker(idleGcEnd)
  if (!start || !end || start.pid !== end.pid || start.ts >= end.ts) {
    return { status: 'missing-window' }
  }
  const gc = events.filter(
    ({ pid, name, ph, ts, tid, dur }) =>
      pid === start.pid &&
      ph === 'X' &&
      (/^V8\.GC[A-Z0-9_a-z]+$/.test(name) || name === 'MinorGC' || name === 'MajorGC') &&
      Number.isInteger(tid) &&
      Number.isFinite(ts) &&
      Number.isFinite(dur) &&
      dur >= 0 &&
      ts < end.ts &&
      ts + dur > start.ts
  )
  return {
    status: 'recorded',
    rendererPid: start.pid,
    windowUs: { start: start.ts, end: end.ts },
    eventsTruncated: gc.length > maxIdleGcEvents,
    events: gc.slice(0, maxIdleGcEvents).map(({ name, tid, ts, dur, tdur }) => ({
      name,
      tid,
      ts,
      dur,
      ...(Number.isFinite(tdur) && { tdur }),
    })),
  }
}

// Use a short diagnostic-only command timeout on the existing attached target.
export async function beginIdleGcTrace(directory, target, rendererPids) {
  let command
  let starting = false
  try {
    const client = await createDevtoolsClient(directory, 1500)
    command = (method, params) => client({ action: 'command', target, method, params })
    const initial = await client({ action: 'events', target, after: 0, limit: 1 })
    starting = true
    await command('Tracing.start', {
      transferMode: 'ReturnAsStream',
      traceConfig: {
        includedCategories: ['v8', 'blink.user_timing'],
        recordMode: 'recordUntilFull',
        traceBufferSizeInKb: 512,
      },
    })
    const mark = name =>
      command('Runtime.evaluate', { expression: `performance.mark(${JSON.stringify(name)})` })
    await mark(idleGcStart)
    return {
      markEnd: () => mark(idleGcEnd).catch(() => {}),
      async finish() {
        let ended = false
        try {
          await command('Tracing.end')
          ended = true
          const deadline = performance.now() + 1500
          let cursor = initial.latest
          do {
            const page = await client({ action: 'events', target, after: cursor, limit: 1000 })
            cursor = page.next
            const complete = page.events.find(event => event.method === 'Tracing.tracingComplete')
            if (complete?.params.stream) {
              const trace = JSON.parse(
                await readProtocolStream(command, complete.params.stream, {
                  maxBytes: 1024 * 1024,
                  maxReads: 4,
                })
              )
              const result = formatIdleGcTrace(trace, rendererPids)
              return { ...result, traceDataLoss: complete.params.dataLossOccurred ?? false }
            }
            if (!page.attached) break
            if (cursor >= page.latest) await new Promise(resolve => setTimeout(resolve, 50))
          } while (performance.now() < deadline)
        } catch {
          // The CPU gate does not depend on diagnostic capture or decoding.
        } finally {
          if (!ended) await command('Tracing.end').catch(() => {})
        }
        return { status: 'unavailable' }
      },
    }
  } catch {
    if (starting) await command('Tracing.end').catch(() => {})
    return undefined
  }
}

const nativeCpuFrameCategories = new Map([
  ['(root)', 'root'],
  ['(program)', 'program'],
  ['(idle)', 'idle'],
  ['(garbage collector)', 'gc'],
])

export async function readRendererCpuDiagnostics(command) {
  const startedAtUnixMs = Date.now()
  const system = { availableParallelism: availableParallelism(), loadAverage: loadavg() }
  try {
    const { metrics } = await withTimeout(
      command('Performance.getMetrics'),
      2000,
      'The renderer did not report CPU diagnostics'
    )
    if (metrics.length > 0) {
      return {
        system,
        startedAtUnixMs,
        finishedAtUnixMs: Date.now(),
        renderer: Object.fromEntries(metrics.map(({ name, value }) => [name, value])),
      }
    }
  } catch {
    // Missing diagnostics must not replace the process CPU result.
  }
  return { system, startedAtUnixMs, finishedAtUnixMs: Date.now(), rendererMetricsUnavailable: true }
}

function rendererCpuFrame(frame = {}, rendererOrigin) {
  let asset
  try {
    const url = new URL(frame?.url)
    if (['http:', 'https:'].includes(url.protocol) && url.origin === rendererOrigin)
      asset = /^\/wework\/app\/assets\/([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.js)$/.exec(
        url.pathname
      )?.[1]
  } catch {}
  if (!asset) {
    return { category: nativeCpuFrameCategories.get(frame?.functionName) ?? 'non-application' }
  }
  return {
    category: 'application',
    asset,
    lineNumber: Number.isInteger(frame.lineNumber) ? frame.lineNumber : -1,
    columnNumber: Number.isInteger(frame.columnNumber) ? frame.columnNumber : -1,
  }
}

export function sanitizeRendererCpuProfile(profile, rendererOrigin) {
  const numbers = values => (Array.isArray(values) ? values.filter(Number.isSafeInteger) : [])
  return {
    startTime: Number.isFinite(profile.startTime) ? profile.startTime : null,
    endTime: Number.isFinite(profile.endTime) ? profile.endTime : null,
    nodes: profile.nodes
      .filter(node => Number.isSafeInteger(node.id))
      .map(node => ({
        id: node.id,
        callFrame: rendererCpuFrame(node.callFrame, rendererOrigin),
        children: numbers(node.children),
        ...(Number.isSafeInteger(node.hitCount) && { hitCount: node.hitCount }),
      })),
    samples: numbers(profile.samples),
    timeDeltas: numbers(profile.timeDeltas),
  }
}

// This function is serialized into the renderer; keep the static E2E key self-contained.
export function readRendererCatalogActivity() {
  const counters = globalThis[Symbol.for('wework:e2e:plugin-activity')]?.total
  return {
    started: counters?.started ?? 0,
    completed: counters?.completed ?? 0,
    failed: counters?.failed ?? 0,
    pending: counters?.pending ?? 0,
  }
}
