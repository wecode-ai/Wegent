import { peakTenSecondCpuWindow } from './profile-renderer-cpu.mjs'
import { threadCpuLowerBounds } from './renderer-profile-diagnostics.mjs'

const concurrentPhases = Object.freeze({
  foreground: 'concurrent-conversation',
  pending: 'concurrent-pending',
})
const markerNames = Object.values(concurrentPhases).flatMap(phase => [
  `${phase}-start`,
  `${phase}-end`,
])

/** Bound the existing marker request without sending another renderer command. */
export function createConcurrentMarkerClock(mark, now = () => performance.now()) {
  const bounds = new Map()
  return {
    get bounds() {
      return Object.fromEntries(bounds)
    },
    async mark(phase) {
      if (!markerNames.includes(phase)) return mark(phase)
      const beforeMs = now()
      let result
      try {
        result = await mark(phase)
      } catch (error) {
        bounds.set(phase, { unavailable: true, reason: 'marker-request-failed' })
        console.warn('[renderer-profile] Concurrent marker unavailable:', error.name)
        return false
      }
      const afterMs = now()
      bounds.set(
        phase,
        bounds.has(phase) ? { unavailable: true, reason: 'repeated-marker' } : { beforeMs, afterMs }
      )
      return result
    },
  }
}

function alignMarkerClocks(trace, bounds) {
  let lowerUs = -Infinity
  let upperUs = Infinity
  const markers = []
  for (const phase of markerNames) {
    const node = bounds[phase]
    const events = trace.traceEvents.filter(
      event => event.ph === 'I' && event.name === `wework-profile:${phase}`
    )
    if (
      !Number.isFinite(node?.beforeMs) ||
      !Number.isFinite(node?.afterMs) ||
      node.afterMs < node.beforeMs ||
      events.length !== 1 ||
      !Number.isFinite(events[0].ts)
    )
      return { unavailable: true, reason: 'missing-or-ambiguous-marker', markerBounds: bounds }
    const traceAtUs = events[0].ts
    lowerUs = Math.max(lowerUs, traceAtUs - node.afterMs * 1000)
    upperUs = Math.min(upperUs, traceAtUs - node.beforeMs * 1000)
    markers.push({ phase, ...node, traceAtUs })
  }
  if (lowerUs > upperUs) return { unavailable: true, reason: 'incompatible-clock-bounds', markers }
  return {
    offsetUs: { lower: lowerUs, upper: upperUs, uncertainty: upperUs - lowerUs },
    markers,
    assumption:
      'Node and renderer trace use common-rate monotonic clocks; each existing marker request bounds their offset. Incompatible bounds are unavailable.',
  }
}

function summarizePeak(trace, bounds, alignment, phase, selected) {
  if (selected.unavailable) return selected
  const { start, end } = selected
  const phaseStart = bounds[`${phase}-start`]
  const phaseEnd = bounds[`${phase}-end`]
  if (
    !Number.isFinite(start.time) ||
    !Number.isFinite(end.time) ||
    start.time < phaseStart.afterMs ||
    end.time > phaseEnd.beforeMs
  )
    return { ...selected, unavailable: true, reason: 'samples-outside-phase-markers' }
  const { lower, upper } = alignment.offsetUs
  const certainTraceWindowUs = {
    start: start.time * 1000 + upper,
    end: end.time * 1000 + lower,
  }
  const possibleTraceWindowUs = {
    start: start.time * 1000 + lower,
    end: end.time * 1000 + upper,
  }
  if (certainTraceWindowUs.end <= certainTraceWindowUs.start)
    return { ...selected, unavailable: true, reason: 'no-certain-peak-window' }
  return {
    ...selected,
    certainTraceWindowUs,
    possibleTraceWindowUs,
    traceComplete: trace.complete,
    threadCpu: threadCpuLowerBounds(trace.traceEvents, certainTraceWindowUs, possibleTraceWindowUs),
    cpuAccounting:
      'Only complete clocked slices inside every possible aligned peak window contribute CPU. Ambiguous boundary slices are counted and excluded; wall time is never prorated into CPU.',
  }
}

/** Use the one retained sanitized trace; never duplicate its events in a peak summary. */
export function summarizeConcurrentCpuTrace(trace, bounds, samples) {
  try {
    const selected = Object.fromEntries(
      Object.keys(concurrentPhases).map(name => [name, peakTenSecondCpuWindow(samples[name])])
    )
    if (!trace || trace.unavailable)
      return {
        unavailable: true,
        reason: 'native-trace-unavailable',
        markerBounds: bounds,
        selectedPeaks: selected,
      }
    const alignment = alignMarkerClocks(trace, bounds)
    if (alignment.unavailable) return { unavailable: true, alignment, selectedPeaks: selected }
    const peaks = Object.fromEntries(
      Object.entries(concurrentPhases).map(([name, phase]) => [
        name,
        summarizePeak(trace, bounds, alignment, phase, selected[name]),
      ])
    )
    return { alignment, peaks }
  } catch {
    return { unavailable: true, reason: 'invalid-trace-or-samples', markerBounds: bounds }
  }
}
