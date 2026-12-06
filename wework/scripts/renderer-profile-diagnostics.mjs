import { availableParallelism, loadavg } from 'node:os'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'

const nativeCpuFrameCategories = new Map([
  ['(root)', 'root'],
  ['(program)', 'program'],
  ['(idle)', 'idle'],
  ['(garbage collector)', 'gc'],
])

export async function readRendererCpuDiagnostics(command) {
  const system = { availableParallelism: availableParallelism(), loadAverage: loadavg() }
  try {
    const { metrics } = await withTimeout(
      command('Performance.getMetrics'),
      2000,
      'The renderer did not report CPU diagnostics'
    )
    return {
      system,
      renderer: Object.fromEntries(metrics.map(({ name, value }) => [name, value])),
    }
  } catch {
    return { system, rendererMetricsUnavailable: true }
  }
}

export function summarizeRendererGc(trace, peak, startUnixMs, endUnixMs, traceWindow) {
  if (
    !Number.isFinite(startUnixMs) ||
    !Number.isFinite(endUnixMs) ||
    !Number.isFinite(traceWindow.start) ||
    !Number.isFinite(traceWindow.end)
  ) {
    return null
  }
  const toTraceTime = unixMs => traceWindow.start + (unixMs - startUnixMs) * 1000
  const start = toTraceTime(peak.start.atUnixMs)
  const end = toTraceTime(peak.end.atUnixMs)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null

  // Nested trace spans share thread CPU time. Count their union per thread, and
  // omit spans crossing either sample boundary rather than estimating their CPU.
  const intervalsByThread = new Map()
  let boundaryEvents = 0
  let eventsWithoutThreadTime = 0
  for (const event of trace.traceEvents) {
    if (event.ph !== 'X' || event.ts + event.dur <= start || event.ts >= end) continue
    if (event.ts < start || event.ts + event.dur > end) {
      boundaryEvents++
      continue
    }
    if (!Number.isFinite(event.tts) || !Number.isFinite(event.tdur) || event.tdur < 0) {
      eventsWithoutThreadTime++
      continue
    }
    const key = `${event.pid}:${event.tid}`
    const intervals = intervalsByThread.get(key) ?? []
    intervals.push([event.tts, event.tts + event.tdur])
    intervalsByThread.set(key, intervals)
  }
  let gcCpuUs = 0
  for (const intervals of intervalsByThread.values()) {
    let countedThrough = -Infinity
    for (const [from, to] of intervals.sort(([left], [right]) => left - right)) {
      gcCpuUs += Math.max(0, to - Math.max(from, countedThrough))
      countedThrough = Math.max(countedThrough, to)
    }
  }
  return {
    fullyContainedGcCpuMs: gcCpuUs / 1000,
    boundaryEvents,
    eventsWithoutThreadTime,
    traceCoversWindow: start >= traceWindow.start && end <= traceWindow.end,
    clockDeltaMs: (traceWindow.end - toTraceTime(endUnixMs)) / 1000,
    traceDataLoss: trace.traceDataLoss,
    lostEvents: trace.lostEvents,
  }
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
