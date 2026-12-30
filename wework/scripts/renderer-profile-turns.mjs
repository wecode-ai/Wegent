export function collectRendererHotspots(report) {
  const { singleTaskWindowUs: window, traceEvents } = report
  if (!window) return []
  const rendererThreads = new Set(
    traceEvents
      .filter(event => event.name === 'thread_name' && event.args.name === 'CrRendererMain')
      .map(event => `${event.pid}:${event.tid}`)
  )
  const locations = new Map()
  for (const event of traceEvents) {
    if (
      event.name !== 'FunctionCall' ||
      !event.bundle ||
      !event.tdur ||
      !rendererThreads.has(`${event.pid}:${event.tid}`) ||
      event.ts < window.start ||
      event.ts + event.dur > window.end
    )
      continue
    const key = JSON.stringify([event.bundle, event.line, event.column])
    const location = locations.get(key) ?? {
      bundle: event.bundle,
      line: event.line,
      column: event.column,
      cpuUs: 0,
      calls: 0,
    }
    location.cpuUs += event.tdur
    location.calls++
    locations.set(key, location)
  }
  return [...locations.values()].sort((a, b) => b.cpuUs - a.cpuUs).slice(0, 8)
}

export async function resolveRendererSingleTaskHotspots(report, getMap) {
  const hottest = report.hotspots ?? collectRendererHotspots(report)
  return Promise.all(
    hottest.map(async location => {
      const map = await getMap(location.bundle)
      const entry = map?.findEntry(location.line - 1, location.column - 1)
      return {
        ...location,
        originalSource: entry?.originalSource || undefined,
        originalLine: entry?.originalLine,
        originalColumn: entry?.originalColumn,
      }
    })
  )
}

// Compare clocks only within the native task containing the turn observer mark.
// Without a mark thread clock, the entire task CPU is an upper bound on CPU before the mark.
export function summarizeTurnTiming(task, mark) {
  const before = mark.ts - task.ts
  const after = task.dur - before
  const cpu = task.tdur
  const hasCpu = Number.isFinite(cpu) && cpu >= 0
  const beforeCpu = mark.tts - task.tts
  const split =
    hasCpu &&
    Number.isFinite(mark.tts) &&
    Number.isFinite(task.tts) &&
    beforeCpu >= 0 &&
    beforeCpu <= before &&
    cpu - beforeCpu >= 0 &&
    cpu - beforeCpu <= after
  return {
    wallMs: task.dur / 1000,
    threadCpuMs: hasCpu ? cpu / 1000 : null,
    beforeMarkMs: before / 1000,
    afterMarkMs: after / 1000,
    beforeMarkCpuMs: split ? beforeCpu / 1000 : null,
    afterMarkCpuMs: split ? (cpu - beforeCpu) / 1000 : null,
    minBeforeMarkOffCpuMs: hasCpu ? Math.max(0, before - (split ? beforeCpu : cpu)) / 1000 : null,
  }
}

// Count trace activity in fixed bins during the callback with the largest wall/CPU gap.
// A quiet bin means no observed starts, not proof that a process was suspended.
// Never export raw event names, arguments, URLs or identifiers from other processes.
export function summarizeTurnStalls(turns, sanitizedEvents, events) {
  const stalls = []
  const seen = new Set()
  for (const { task } of turns) {
    if (!task || !(task.dur >= 50_000)) continue
    const key = `${task.pid}:${task.tid}:${task.ts}`
    if (seen.has(key)) continue
    seen.add(key)
    let callback
    let gapUs = 0
    let longestBefore
    let longestAfter
    let longestGc
    for (const event of sanitizedEvents) {
      if (event.pid !== task.pid || event.tid !== task.tid || event.ph !== 'X') continue
      const end = event.ts + event.dur
      if (event.name === 'RunTask') {
        // Tiny housekeeping tasks can separate two long tasks. Keep the longest
        // task on either side whose nearest edge is within one turn duration.
        const before = task.ts - end
        const after = event.ts - (task.ts + task.dur)
        if (before >= 0 && before <= task.dur && event.dur > (longestBefore?.dur ?? 0))
          longestBefore = event
        if (after >= 0 && after <= task.dur && event.dur > (longestAfter?.dur ?? 0))
          longestAfter = event
      }
      // Only outer GC slices count. Nested V8 phases overlap their parent.
      if (
        (event.name === 'MajorGC' || event.name === 'MinorGC') &&
        event.ts >= task.ts &&
        end <= task.ts + task.dur &&
        event.dur > (longestGc?.dur ?? 0)
      )
        longestGc = event
      if (
        event.name === 'FunctionCall' &&
        event.ts >= task.ts &&
        event.ts + event.dur <= task.ts + task.dur &&
        event.tdur >= 0 &&
        event.dur - event.tdur > gapUs
      ) {
        callback = event
        gapUs = event.dur - event.tdur
      }
    }
    if (!callback) continue
    const bins = Array.from({ length: 10 }, () => ({
      main: 0,
      otherRendererThreads: 0,
      otherProcesses: 0,
    }))
    // Compare fully contained slices only. Summing nested slices double-counts waits.
    // A missing slice says nothing about whether a thread was runnable.
    const largestSliceGaps = { main: null, otherRendererThreads: null, otherProcesses: null }
    for (const event of events) {
      const offset = event.ts - callback.ts
      if (
        event.ph !== 'X' ||
        !(offset >= 0 && offset < callback.dur) ||
        (offset === 0 &&
          event.tid === task.tid &&
          event.pid === task.pid &&
          event.name === 'FunctionCall' &&
          event.dur === callback.dur)
      )
        continue
      const group =
        event.pid !== task.pid
          ? 'otherProcesses'
          : event.tid !== task.tid
            ? 'otherRendererThreads'
            : 'main'
      bins[Math.min(9, Math.floor((10 * offset) / callback.dur))][group]++
      if (
        !Number.isFinite(event.tdur) ||
        event.tdur < 0 ||
        !Number.isFinite(event.dur) ||
        offset + event.dur > callback.dur
      )
        continue
      const gap = event.dur - event.tdur
      if (gap > (largestSliceGaps[group]?.gapUs ?? 0)) {
        largestSliceGaps[group] = {
          offsetUs: offset,
          wallUs: event.dur,
          threadCpuUs: event.tdur,
          gapUs: gap,
        }
      }
    }
    // Preserve the adjacent tasks before the trace is truncated. Missing thread
    // clocks must stay distinct from a measured zero CPU duration.
    const sample = event =>
      event
        ? { offsetUs: event.ts - task.ts, wallUs: event.dur, threadCpuUs: event.tdur ?? null }
        : null
    stalls.push({
      taskStartUs: task.ts,
      longestBefore: sample(longestBefore),
      longestAfter: sample(longestAfter),
      longestGc: sample(longestGc),
      callbackStartUs: callback.ts,
      wallUs: callback.dur,
      threadCpuUs: callback.tdur,
      ...(callback.bundle && {
        bundle: callback.bundle,
        line: callback.line,
        column: callback.column,
      }),
      gapUs,
      sliceStartsByDecile: bins,
      largestSliceGaps,
    })
  }
  return stalls
}
