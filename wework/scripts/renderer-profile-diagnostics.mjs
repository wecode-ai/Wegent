import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { availableParallelism, loadavg } from 'node:os'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'
import { peakTenSecondCpuWindow } from './profile-renderer-cpu.mjs'

/** Separate one warmup collection and its observation costs from measured phases. */
export async function measureRendererWarmupCleanup(command, sampleCpu, sampleHeap, result) {
  const started = performance.now()
  Object.assign(result, {
    preparationOnly: true,
    completed: false,
    stepTimeoutMs: 5000,
    startedAtUnixMs: Date.now(),
    commandStartedAtUnixMs: null,
    commandFinishedAtUnixMs: null,
  })
  try {
    result.stage = 'before'
    result.before = {
      cpu: await sampleCpu(),
      heap: await sampleHeap('warmup-cleanup-before'),
      dom: await command('Memory.getDOMCounters'),
    }
    result.stage = 'collect-garbage'
    result.commandStartedAtUnixMs = Date.now()
    const commandStarted = performance.now()
    await withTimeout(
      command('HeapProfiler.collectGarbage'),
      result.stepTimeoutMs,
      'The renderer warmup garbage collection did not finish within 5 seconds'
    )
    result.commandDurationMs = performance.now() - commandStarted
    result.commandFinishedAtUnixMs = Date.now()
    result.stage = 'after'
    result.after = {
      heap: await sampleHeap('warmup-cleanup-after'),
      dom: await command('Memory.getDOMCounters'),
      cpu: await sampleCpu(),
    }
    for (const [name, counter] of [
      ['rendererCpuMs', 'seconds'],
      ['executorCpuMs', 'executorSeconds'],
    ]) {
      assert.ok(result.after.cpu[counter] >= result.before.cpu[counter])
      result[name] = (result.after.cpu[counter] - result.before.cpu[counter]) * 1000
    }
    result.reclaimedHeapBytes = result.before.heap.usedSize - result.after.heap.usedSize
    result.reclaimedDomNodes = result.before.dom.nodes - result.after.dom.nodes
    result.completed = true
    result.stage = 'completed'
  } finally {
    result.durationMs = performance.now() - started
    result.finishedAtUnixMs = Date.now()
  }
}

/** One owned CDP profile; a lost start response still requires stop/disable cleanup. */
export function createSingleTaskCpuProfiling(command) {
  let enabled = false
  let attempted = false
  let stopping
  let profile
  const stamp = () => ({ time: performance.now(), atUnixMs: Date.now() })
  const result = {
    enabled: true,
    instrumented: true,
    complete: false,
    closed: true,
    samplingIntervalUs: 2000,
    stepTimeoutMs: 5000,
    budgetValidation: 'Requires a final run without CPU profiling',
    alignment: 'Preserve short observation edges; parent and CDP clocks are separate',
  }
  const failed = (stage, error) => {
    result.complete = false
    result.failure = { stage, errorName: error.name }
  }
  const send = (method, params) =>
    withTimeout(command(method, params), result.stepTimeoutMs, `CPU profiling timed out: ${method}`)
  const stop = complete => {
    if (!attempted) return Promise.resolve()
    stopping ??= (async () => {
      result.stopRequested = stamp()
      try {
        const stopped = (await send('Profiler.stop')).profile
        assert.ok(
          Array.isArray(stopped?.nodes) &&
            Array.isArray(stopped.samples) &&
            Array.isArray(stopped.timeDeltas) &&
            stopped.samples.length === stopped.timeDeltas.length &&
            Number.isFinite(stopped.startTime) &&
            Number.isFinite(stopped.endTime) &&
            stopped.endTime > stopped.startTime,
          'The single-task CPU profiler returned an invalid profile'
        )
        profile = stopped
        result.stopAcknowledged = stamp()
        result.complete = Boolean(complete && result.startAcknowledged)
      } catch (error) {
        failed('stop', error)
      }
    })()
    return stopping
  }
  return {
    async prepare() {
      assert.ok(!result.setupRequested, 'The single-task CPU profiler must prepare only once')
      result.setupRequested = stamp()
      enabled = true
      result.closed = false
      try {
        await send('Profiler.enable')
        await send('Profiler.setSamplingInterval', { interval: result.samplingIntervalUs })
        result.setupAcknowledged = stamp()
      } catch (error) {
        failed('prepare', error)
        throw error
      }
    },
    async start() {
      assert.ok(enabled && !attempted, 'The single-task CPU profiler must start only once')
      attempted = true
      result.startRequested = stamp()
      try {
        await send('Profiler.start')
        result.startAcknowledged = stamp()
      } catch (error) {
        failed('start', error)
        throw error
      }
    },
    stop: () => stop(true),
    get metadata() {
      return { ...result }
    },
    async cleanup() {
      await stop(false)
      if (!enabled) return result.closed
      result.disableRequested = stamp()
      try {
        await send('Profiler.disable')
        result.disableAcknowledged = stamp()
        enabled = false
        result.closed = true
      } catch (error) {
        failed('disable', error)
      }
      return result.closed
    },
    report(rendererOrigin, cpuWindow, traceWindowUs) {
      const hasTraceWindow =
        Number.isFinite(traceWindowUs?.start) && Number.isFinite(traceWindowUs?.end)
      const overlapUs =
        profile && hasTraceWindow
          ? Math.max(
              0,
              Math.min(profile.endTime, traceWindowUs.end) -
                Math.max(profile.startTime, traceWindowUs.start)
            )
          : null
      return {
        ...result,
        cpuWindow,
        traceWindowUs,
        traceOverlapUs: overlapUs,
        parentBoundsCoverCpuWindow: Boolean(
          result.startAcknowledged &&
          cpuWindow &&
          result.startAcknowledged.time <= cpuWindow.start.time &&
          result.stopRequested?.time >= cpuWindow.end.time
        ),
        parentClock: 'performance.now milliseconds and Unix milliseconds',
        profileClock: 'CDP monotonic microseconds; overlap is compared only with CDP trace markers',
        ...(profile && { profile: sanitizeRendererCpuProfile(profile, rendererOrigin) }),
      }
    },
  }
}

export function sampleNativeProcess(pid, seconds, directory, name, { intervalMs = 2 } = {}) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'Native sampling requires an owned PID')
  assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 30)
  assert.ok(Number.isSafeInteger(intervalMs) && intervalMs > 0)
  assert.ok(
    ['renderer-single', 'renderer-foreground', 'executor-pending', 'renderer-pending'].includes(
      name
    )
  )
  let markReady
  const ready = new Promise(resolve => (markReady = resolve))
  let child
  let settled = false
  const metadata = {
    pid,
    intervalMs,
    maxDurationMs: seconds * 1000,
    timeoutMs: (seconds + 5) * 1000,
    requestedAtUnixMs: Date.now(),
    startedAtUnixMs: null,
    readyAtUnixMs: null,
    samplingEndedAtUnixMs: null,
    stopRequestedAtUnixMs: null,
    completedAtUnixMs: null,
  }
  const completed = new Promise(resolve => {
    child = execFile(
      '/usr/bin/sample',
      [
        String(pid),
        String(seconds),
        String(intervalMs),
        '-file',
        join(directory, `${name}.sample.txt`),
      ],
      { timeout: metadata.timeoutMs, killSignal: 'SIGKILL' },
      error => {
        settled = true
        metadata.completedAtUnixMs = Date.now()
        metadata.failed = Boolean(error)
        metadata.killed = error?.killed ?? false
        metadata.signal = error?.signal ?? null
        markReady(false)
        if (error)
          console.warn('[renderer-profile] Native sample failed:', {
            sample: name,
            code: error.code,
            killed: error.killed,
            signal: error.signal,
          })
        resolve()
      }
    )
    child.once('spawn', () => (metadata.startedAtUnixMs = Date.now()))
    let output = ''
    child.stderr?.on('data', data => {
      output = (output + data.toString()).slice(-1024)
      if (metadata.readyAtUnixMs === null && output.includes('Sampling process ')) {
        metadata.readyAtUnixMs = Date.now()
        markReady(true)
      }
      if (metadata.samplingEndedAtUnixMs === null && output.includes('Sampling completed'))
        metadata.samplingEndedAtUnixMs = Date.now()
    })
  })
  return {
    ready,
    completed,
    metadata,
    stop: () => {
      metadata.stopRequestedAtUnixMs ??= Date.now()
      if (!settled) child.kill('SIGINT')
      return completed
    },
    cancel: () => {
      if (!settled) child.kill('SIGTERM')
    },
  }
}

/** Start only after the first CPU sample; never wait for sampler readiness in that window. */
export function createExecutorPendingNativeSampling(pid, directory) {
  let sampler
  const intervalMs = 20
  const maxDurationMs = 18_000
  return {
    start() {
      assert.equal(sampler, undefined, 'The pending Executor sample must start only once')
      sampler = sampleNativeProcess(pid, maxDurationMs / 1000, directory, 'executor-pending', {
        intervalMs,
      })
    },
    stop: () => sampler?.stop(),
    get metadata() {
      return {
        enabled: true,
        instrumented: true,
        intervalMs,
        maxDurationMs,
        nominalMaximumSamples: maxDurationMs / intervalMs,
        started: Boolean(sampler),
        readyAtUnixMs: null,
        samplingEndedAtUnixMs: null,
        ...sampler?.metadata,
      }
    },
  }
}

/** Include exact Executor peak windows even when only Executor CPU exceeded its budget. */
export function executorCpuDiagnostics(concurrentSamples, nativeSampling) {
  const executorPeakCpuWindows = Object.fromEntries(
    Object.entries(concurrentSamples)
      .filter(([, samples]) => samples.at(-1)?.time - samples[0]?.time >= 10_000)
      .map(([phase, samples]) => [phase, peakTenSecondCpuWindow(samples, 'executorSeconds')])
  )
  const native = nativeSampling?.metadata ?? { enabled: false, instrumented: false }
  const samples = concurrentSamples.pending
  const peak = executorPeakCpuWindows.pending
  const coverage = native.enabled
    ? {
        pendingWindowMs: samples.at(-1)?.time - samples[0]?.time || null,
        readyDelayMs:
          native.readyAtUnixMs !== null && samples[0]
            ? native.readyAtUnixMs - samples[0].atUnixMs
            : null,
        peakWindowWithinObservedSamplingSpan:
          peak && native.readyAtUnixMs !== null && native.samplingEndedAtUnixMs !== null
            ? native.readyAtUnixMs <= peak.start.atUnixMs &&
              native.samplingEndedAtUnixMs >= peak.end.atUnixMs
            : null,
        durationLimitBeforeWindowEnd:
          native.readyAtUnixMs !== null && samples.at(-1)
            ? native.readyAtUnixMs + native.maxDurationMs < samples.at(-1).atUnixMs
            : null,
        clock:
          'Parent timestamps observing sample stderr; verify exact coverage in the sample file',
      }
    : undefined
  return {
    executorPeakCpuWindows,
    executorNativeSampling: {
      ...native,
      ...(coverage && { coverage }),
      ...(native.enabled && { budgetValidation: 'Requires a final run without native sampling' }),
    },
  }
}

const nativeCpuFrameCategories = new Map([
  ['(root)', 'root'],
  ['(program)', 'program'],
  ['(idle)', 'idle'],
  ['(garbage collector)', 'gc'],
])
const rendererAssetPath = /^\/wework\/app\/assets\/([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.js)$/

const maximumPhaseEvents = 20_000
export const rendererPhaseWindows = {
  idle: 'idleWindowUs',
  'single-task': 'singleTaskWindowUs',
  'concurrent-pending': 'concurrentPendingWindowUs',
}
const phaseMarkerName =
  /^wework-profile:(?:(?:idle|single-task|concurrent-conversation|concurrent-pending)-(?:start|end)|turn-(?:started|settled))$/
export const rendererTaskEventNames = new Set([
  'RunTask',
  'ThreadControllerImpl::RunTask',
  'ThreadPool_RunTask',
])

function intervalUnion(intervals) {
  intervals.sort((left, right) => left[0] - right[0])
  let total = 0
  let end = -Infinity
  for (const [start, nextEnd] of intervals) {
    total += Math.max(0, nextEnd - Math.max(start, end))
    end = Math.max(end, nextEnd)
  }
  return total
}

function threadCpuLowerBounds(events, window) {
  if (!Number.isFinite(window?.start) || !Number.isFinite(window?.end))
    return { threads: [], omittedThreads: 0 }
  const threads = new Map()
  for (const event of events) {
    if (event.ph !== 'X' || event.ts + event.dur < window.start || event.ts > window.end) continue
    const key = `${event.pid}:${event.tid}`
    let thread = threads.get(key)
    if (!thread) {
      thread = { pid: event.pid, tid: event.tid, complete: [], boundaryEvents: 0 }
      threads.set(key, thread)
    }
    // CPU cannot be prorated from wall time for an event crossing a window boundary.
    if (event.ts < window.start || event.ts + event.dur > window.end) thread.boundaryEvents++
    else thread.complete.push(event)
  }
  const summarized = [...threads.values()]
    .slice(0, 128)
    .map(({ pid, tid, complete, boundaryEvents }) => {
      const clocked = complete.filter(
        event => Number.isFinite(event.tts) && Number.isFinite(event.tdur) && event.tdur >= 0
      )
      const intervals = predicate =>
        clocked.filter(predicate).map(event => [event.tts, event.tts + event.tdur])
      const all = intervals(() => true)
      let clockEnd = 0
      for (const [, end] of all) clockEnd = Math.max(clockEnd, end)
      const observedCpuUnionUs = intervalUnion(all)
      return {
        pid,
        tid,
        completeEvents: complete.length,
        boundaryEvents,
        missingThreadClocks: complete.length - clocked.length,
        observedCpuUnionUs,
        threadClockSpanLowerBoundUs: all.length ? clockEnd - all[0][0] : null,
        taskCpuUnionUs: intervalUnion(intervals(event => rendererTaskEventNames.has(event.name))),
        microtaskCpuUnionUs: intervalUnion(intervals(event => event.name === 'RunMicrotasks')),
        gcCpuUnionUs: intervalUnion(
          intervals(event => /^(?:MajorGC|MinorGC|V8\.GC)/.test(event.name))
        ),
      }
    })
  return { threads: summarized, omittedThreads: Math.max(0, threads.size - summarized.length) }
}

/** Summarize sanitized phase events only after measurement, without summing nested CPU slices. */
export function summarizeRendererPhaseTrace(formatted, phase) {
  const events = formatted.traceEvents
  const metadata = []
  const markers = []
  const timingEvents = []
  for (const event of events) {
    if (event.ph === 'M' && event.name === 'thread_name') metadata.push(event)
    else if (event.ph === 'I' && phaseMarkerName.test(event.name)) markers.push(event)
    else timingEvents.push(event)
  }
  const marks = markers.filter(event =>
    /^wework-profile:turn-(?:started|settled)$/.test(event.name)
  )
  const turnTasks = marks.slice(-8).map(mark => {
    let task
    for (const event of events) {
      if (
        rendererTaskEventNames.has(event.name) &&
        event.ph === 'X' &&
        event.pid === mark.pid &&
        event.tid === mark.tid &&
        event.ts <= mark.ts &&
        event.ts + event.dur >= mark.ts &&
        (!task || event.dur > task.dur)
      )
        task = event
    }
    return {
      status: mark.name.endsWith('settled') ? 'settled' : 'started',
      atUs: mark.ts,
      task: task ?? null,
      ...(task && {
        threadCpu: threadCpuLowerBounds(events, { start: task.ts, end: task.ts + task.dur }),
      }),
    }
  })
  const window = formatted[rendererPhaseWindows[phase]]
  const retained = timingEvents.slice(-maximumPhaseEvents)
  return {
    ...formatted,
    traceEvents: [...metadata.slice(-128), ...markers.slice(-128), ...retained],
    retention: {
      maximumSlices: maximumPhaseEvents,
      discardedSlices: timingEvents.length - retained.length,
      discardedMetadata: Math.max(0, metadata.length - 128) + Math.max(0, markers.length - 128),
      policy:
        'Latest timing events include instant timers. Thread metadata and fixed phase markers each retain 128 entries separately; discardedMetadata counts their combined loss. Window and turn summaries use all sanitized events.',
    },
    threadCpu: threadCpuLowerBounds(events, window),
    ...(phase === 'concurrent-pending' && {
      foregroundThreadCpu: threadCpuLowerBounds(events, formatted.concurrentConversationWindowUs),
    }),
    turnTasks,
    cpuAccounting:
      'Per-thread CPU intervals are unioned within the reported marker window, which differs from process CPU sample boundaries. Clock spans and unions are lower bounds, not exclusive categories; missing clocks and boundary events are excluded.',
  }
}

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

export function rendererCpuFrame(frame = {}, rendererOrigin) {
  let asset
  try {
    const url = new URL(frame?.url)
    if (['http:', 'https:'].includes(url.protocol) && url.origin === rendererOrigin)
      asset = rendererAssetPath.exec(url.pathname)?.[1]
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

function assertInside(root, path) {
  const child = relative(root, path)
  assert.ok(
    child &&
      child !== '..' &&
      !child.startsWith('../') &&
      !child.startsWith('..\\') &&
      !isAbsolute(child)
  )
}

async function packagedRendererAssets(appBinary, userDataDirectory) {
  const resources = resolve(dirname(appBinary), '../Resources')
  const { components } = JSON.parse(await readFile(join(resources, 'components.json'), 'utf8'))
  const digest = components.weworkCorePlugins.archive.sha256
  assert.match(digest, /^[a-f0-9]{64}$/)
  // Startup already verified and materialized this exact delivered component.
  const parent = await realpath(
    join(userDataDirectory, 'managed-components/packaged/weworkCorePlugins')
  )
  const component = await realpath(join(parent, digest))
  assertInside(parent, component)
  const assets = await realpath(join(component, 'wework-app/web/assets'))
  assertInside(component, assets)
  return assets
}

/** Archive only sampled, packaged assets after recording, never Runtime script sources. */
export async function archiveRendererAssets(report, { appBinary, userDataDirectory, directory }) {
  const started = performance.now()
  const assets = await packagedRendererAssets(appBinary, userDataDirectory)
  const names = new Set()
  const include = name => {
    if (
      typeof name === 'string' &&
      rendererAssetPath.exec(`/wework/app/assets/${name}`)?.[1] === name
    )
      names.add(name)
  }
  for (const node of report.cpuProfile?.nodes ?? []) include(node.callFrame?.asset)
  for (const node of report.allocations?.nodes ?? []) include(node.callFrame?.asset)
  for (const event of report.traceEvents ?? []) include(event.bundle)
  const destination = join(directory, 'renderer-assets')
  await mkdir(join(destination, 'assets'), { recursive: true, mode: 0o700 })
  const files = []
  const unavailable = []
  let totalBytes = 0
  for (const name of names) {
    for (const suffix of ['', '.map']) {
      const filename = name + suffix
      const source = join(assets, filename)
      const metadata = await lstat(source).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!metadata && suffix) continue
      const entry = { name: `assets/${filename}` }
      if (!metadata?.isFile()) {
        unavailable.push({ ...entry, reason: metadata ? 'not_regular_file' : 'not_found' })
        break
      }
      const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW)
      let bytes
      try {
        bytes = await file.readFile()
      } finally {
        await file.close()
      }
      await writeFile(join(destination, entry.name), bytes, { mode: 0o600 })
      totalBytes += bytes.length
      files.push({
        ...entry,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    }
  }
  const manifest = { schemaVersion: 1, complete: unavailable.length === 0, files, unavailable }
  await writeFile(join(destination, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  })
  return {
    complete: manifest.complete,
    files: files.length,
    bytes: totalBytes,
    elapsedMs: Math.round(performance.now() - started),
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

/** Resolve frame scripts against the exact assets served by the isolated renderer. */
export async function resolveRendererLongFrames(log, origin, samples) {
  const frames = []
  const prefix = '[Wework] Runtime task create diagnostic '
  for (const line of log.split('\n')) {
    const index = line.indexOf(prefix)
    if (index < 0 || !line.includes('"stage":"browser-long-frame"')) continue
    try {
      const frame = JSON.parse(line.slice(index + prefix.length))
      const start = frame.startedAtUnixMs
      if (
        Number.isFinite(start) &&
        Number.isFinite(frame.duration) &&
        start <= samples.at(-1).atUnixMs &&
        start + frame.duration >= samples[0].atUnixMs
      )
        frames.push(frame)
    } catch {
      // A truncated log line must not discard the other samples.
    }
  }
  const asset = rendererAssets(origin)
  const longest = frames.sort((a, b) => b.duration - a.duration).slice(0, 8)
  return Promise.all(
    longest.map(async frame => ({
      ...frame,
      scripts: await Promise.all(
        frame.scripts.map(async script => {
          if (!Number.isSafeInteger(script.position) || script.position < 0) return script
          const files = await asset(script.source)
          if (!files || script.position >= files.bundle.length) return script
          const lines = files.bundle.slice(0, script.position).split('\n')
          const entry = files.map.findEntry(lines.length - 1, lines.at(-1).length)
          return {
            ...script,
            originalSource: entry.originalSource,
            originalLine: entry.originalLine,
            originalColumn: entry.originalColumn,
          }
        })
      ),
    }))
  )
}

function rendererAssets(origin) {
  const assets = new Map()
  return async source => {
    if (!/^[\w.-]+\.js$/.test(source)) return null
    const read = async suffix => {
      const url = new URL('/wework/app/assets/' + source + suffix, origin)
      const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2000) })
      if (!result.ok) throw new Error('Renderer asset unavailable')
      return result.text()
    }
    if (!assets.has(source))
      assets.set(
        source,
        Promise.all([read(''), read('.map')])
          .then(([bundle, map]) => ({ bundle, map: new SourceMap(JSON.parse(map)) }))
          .catch(() => null)
      )
    return assets.get(source)
  }
}

export function resolveRendererSingleTaskHotspots(report, bundleMaps) {
  const { singleTaskWindowUs: window, traceEvents } = report
  if (!window) return []
  const rendererThreads = new Set(
    traceEvents
      .filter(event => event.name === 'thread_name' && event.args.name === 'CrRendererMain')
      .map(event => event.tid)
  )
  const locations = new Map()
  for (const event of traceEvents) {
    if (
      event.name !== 'FunctionCall' ||
      !event.bundle ||
      !event.tdur ||
      !rendererThreads.has(event.tid) ||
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
  return [...locations.values()]
    .sort((a, b) => b.cpuUs - a.cpuUs)
    .slice(0, 8)
    .map(location => {
      const entry = bundleMaps
        .get(location.bundle)
        ?.findEntry(location.line - 1, location.column - 1)
      return {
        ...location,
        originalSource: entry?.originalSource || undefined,
        originalLine: entry?.originalLine,
        originalColumn: entry?.originalColumn,
      }
    })
}
