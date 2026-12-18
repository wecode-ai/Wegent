import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { availableParallelism, freemem, loadavg } from 'node:os'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'

export function sampleNativeProcess(pid, seconds, directory, name) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'Native sampling requires an owned PID')
  assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 30)
  assert.ok(
    [
      'renderer-single',
      'renderer-foreground',
      'executor-pending',
      'renderer-pending',
      'renderer-idle-exceeded',
      'executor-idle-exceeded',
    ].includes(name)
  )
  let markReady
  const ready = new Promise(resolve => (markReady = resolve))
  let child
  let settled = false
  const completed = new Promise(resolve => {
    child = execFile(
      '/usr/bin/sample',
      [String(pid), String(seconds), '2', '-file', join(directory, `${name}.sample.txt`)],
      { timeout: 60_000 },
      error => {
        settled = true
        markReady(false)
        if (error)
          console.warn('[renderer-profile] Native sample failed:', {
            sample: name,
            code: error.code,
            killed: error.killed,
            signal: error.signal,
          })
        resolve(!error)
      }
    )
    let output = ''
    child.stderr?.on('data', data => {
      output = (output + data.toString()).slice(-1024)
      if (output.includes('Sampling process ')) markReady(true)
    })
  })
  return {
    ready,
    completed,
    stop: () => {
      if (!settled) child.kill('SIGINT')
      return completed
    },
    cancel: (signal = 'SIGTERM') => {
      if (!settled) child.kill(signal)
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
const phaseMarkerName =
  /^wework-profile:(?:(?:idle|single-task|concurrent-conversation|concurrent-pending)-(?:start|end)|turn-(?:started|settled))$/
export const rendererTaskEventNames = new Set([
  'RunTask',
  'ThreadControllerImpl::RunTask',
  'ThreadPool_RunTask',
])
export const rendererPhaseWindowKeys = Object.freeze({
  idle: 'idleWindowUs',
  'single-task': 'singleTaskWindowUs',
  'concurrent-conversation': 'concurrentConversationWindowUs',
  'concurrent-pending': 'concurrentPendingWindowUs',
})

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

export function threadCpuLowerBounds(events, window, possibleWindow = window) {
  if (!Number.isFinite(window?.start) || !Number.isFinite(window?.end))
    return { threads: [], omittedThreads: 0 }
  const threads = new Map()
  for (const event of events) {
    if (
      event.ph !== 'X' ||
      event.ts + event.dur < possibleWindow.start ||
      event.ts > possibleWindow.end
    )
      continue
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

function retainPhaseEvents(events, turns) {
  if (events.length <= maximumPhaseEvents) return events
  const tasks = turns.map(turn => turn.task).filter(Boolean)
  if (!tasks.length) return events.slice(-maximumPhaseEvents)
  const early = []
  // Each saved slice moves the tail boundary. Inspect displaced slices as well.
  for (
    let i = 0;
    i < events.length - maximumPhaseEvents + early.length && early.length < 256;
    i++
  ) {
    const event = events[i]
    if (
      tasks.some(
        task =>
          event.pid === task.pid &&
          event.tid === task.tid &&
          event.ts >= task.ts &&
          event.ts < task.ts + task.dur
      )
    )
      early.push(event)
  }
  return early.concat(events.slice(early.length - maximumPhaseEvents))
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
  const phases = Object.fromEntries(
    (phase === 'concurrent' ? ['concurrent-conversation', 'concurrent-pending'] : [phase]).map(
      name => {
        const window = formatted[rendererPhaseWindowKeys[name]]
        return [name, { window, threadCpu: threadCpuLowerBounds(events, window) }]
      }
    )
  )
  // First-turn work can precede the streaming window and fall out of the tail.
  const retained = retainPhaseEvents(timingEvents, turnTasks)
  return {
    ...formatted,
    traceEvents: [...metadata.slice(-128), ...markers.slice(-128), ...retained],
    retention: {
      maximumSlices: maximumPhaseEvents,
      discardedSlices: timingEvents.length - retained.length,
      discardedMetadata: Math.max(0, metadata.length - 128) + Math.max(0, markers.length - 128),
      policy:
        'Latest timing events include instant timers, reserving up to 256 earlier slices for turn delivery. Thread metadata and fixed phase markers each retain 128 entries separately; discardedMetadata counts their combined loss. Window and turn summaries use all sanitized events.',
    },
    ...(phase === 'concurrent' ? { phases } : { threadCpu: phases[phase].threadCpu }),
    turnTasks,
    cpuAccounting:
      'Per-thread CPU intervals are unioned within the reported marker window, which differs from process CPU sample boundaries. Clock spans and unions are lower bounds, not exclusive categories; missing clocks and boundary events are excluded.',
  }
}

export async function readRendererCpuDiagnostics(command) {
  const system = {
    availableParallelism: availableParallelism(),
    loadAverage: loadavg(),
    freeMemoryBytes: freemem(),
  }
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
  for (const frames of Object.values(report.concurrentLongFrames ?? {})) {
    for (const frame of frames) for (const script of frame.scripts ?? []) include(script.source)
  }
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

const rendererDomEventTypes = new Set([
  'selectionchange',
  'focus',
  'blur',
  'focusin',
  'focusout',
  'click',
  'dblclick',
  'contextmenu',
  'pointerdown',
  'pointerup',
  'pointermove',
  'pointerover',
  'pointerout',
  'pointerenter',
  'pointerleave',
  'pointercancel',
  'gotpointercapture',
  'lostpointercapture',
  'mousedown',
  'mouseup',
  'mousemove',
  'mouseover',
  'mouseout',
  'mouseenter',
  'mouseleave',
  'keydown',
  'keyup',
  'keypress',
  'beforeinput',
  'input',
  'change',
  'compositionstart',
  'compositionupdate',
  'compositionend',
  'animationstart',
  'animationiteration',
  'animationend',
  'animationcancel',
  'transitionrun',
  'transitionstart',
  'transitionend',
  'transitioncancel',
  'scroll',
  'scrollend',
  'wheel',
  'resize',
  'visibilitychange',
])

export function rendererDomEventType(type) {
  return rendererDomEventTypes.has(type) ? type : 'other'
}

// Serialized into the renderer. Keep every allowlist inside this read-only function.
export function readRendererAnimations() {
  const atUnixMs = Date.now()
  try {
    if (typeof document.getAnimations !== 'function') return { atUnixMs, unavailable: true }
    const tags = new Set([
      'div',
      'span',
      'button',
      'input',
      'textarea',
      'section',
      'aside',
      'main',
      'nav',
      'header',
      'footer',
      'article',
      'p',
      'ul',
      'li',
      'svg',
      'g',
      'path',
      'circle',
      'rect',
      'line',
      'polyline',
      'polygon',
      'ellipse',
      'text',
    ])
    const testIds = new Set([
      'right-workspace-panel-motion-host',
      'right-workspace-panel-shell',
      'right-workspace-panel-motion',
      'right-workspace-panel-spacer',
      'titlebar-right-panel',
      'titlebar-right-workspace-zone',
      'environment-info-panel-container',
      'desktop-workbench-conversation-layout',
      'chat-loading-state',
      'message-turn-navigation-loading',
      'composer-empty-caret',
    ])
    const properties = new Set([
      'opacity',
      'transform',
      'translate',
      'rotate',
      'scale',
      'width',
      'height',
      'min-width',
      'max-width',
      'min-height',
      'max-height',
      'background-color',
      'color',
      'border-color',
      'box-shadow',
      'filter',
      'clip-path',
      'visibility',
      '--right-panel-w',
      '--right-panel-p',
    ])
    const playStates = new Set(['idle', 'running', 'paused', 'finished'])
    const animations = document.getAnimations()
    const entries = animations.slice(0, 64).map(animation => {
      const target = animation.effect?.target
      const tag = target?.localName
      const testId = target?.getAttribute?.('data-testid')
      const property = animation.transitionProperty
      const duration = animation.effect?.getTiming?.().duration
      return {
        tag: tags.has(tag) ? tag : 'other',
        testId: testIds.has(testId) ? testId : null,
        properties: properties.has(property) ? [property] : [],
        propertiesAvailability: properties.has(property) ? 'collected' : 'not-collected',
        playState: playStates.has(animation.playState) ? animation.playState : 'unknown',
        duration:
          Number.isFinite(duration) && duration >= 0
            ? duration
            : duration === Infinity
              ? 'infinite'
              : duration === 'auto'
                ? 'auto'
                : 'unknown',
      }
    })
    return {
      atUnixMs,
      total: animations.length,
      captured: entries.length,
      truncated: animations.length > entries.length,
      entries,
    }
  } catch {
    return { atUnixMs, unavailable: true }
  }
}

// Exact registered methods only; never persist arbitrary method names from a log.
const idleIpcMethods = new Set([
  'executor.health',
  'executor.protocol.describe',
  'executor.backend.status',
  'executor.plugins.device_route',
  'executor.plugins.local_sync',
  'executor.plugins.initialize_bundled_marketplace',
  'executor.plugins.links.list',
  'executor.plugins.personal.list',
  'executor.plugins.store.list',
  'executor.plugins.manifest.read',
  'executor.plugins.image.read',
  'executor.codex_home.status',
  'executor.codex_home.config.read',
  'executor.harnesses.list',
  'runtime.tasks.list',
  'runtime.tasks.get',
  'runtime.tasks.running_count',
  'runtime.tasks.transcript',
  'runtime.tasks.inspect_live_diagnostics',
  'runtime.text.predict_reply',
  'runtime.composer.catalog.read',
  'runtime.connections.catalog',
  'runtime.connections.host',
  'runtime.connections.packages',
  'runtime.connections.readiness',
  'runtime.connections.resources',
  'runtime.coordination.contexts',
  'runtime.codex.plugin.sync_bundled',
  'runtime.codex.plugin.reconcile_bundled_marketplace',
  'runtime.worktrees.capabilities',
  'runtime.worktrees.preflight',
  'projects.list',
  'todos.list',
  'todos.bindings',
  'todos.bindings.batch',
  'runtime_tasks.context',
  'runtime_tasks.system_context',
  'runtime_tasks.user_context',
])
const maximumIdleIpcLogBytes = 16 * 1024 * 1024
const retainedIdleIpcLogFiles = 3

function executorLocalTimestamp(text) {
  const parts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text)
  if (!parts) return null
  const [year, month, day, hour, minute, second] = parts.slice(1).map(Number)
  const date = new Date(year, month - 1, day, hour, minute, second)
  return date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day &&
    date.getHours() === hour &&
    date.getMinutes() === minute &&
    date.getSeconds() === second
    ? date.getTime()
    : null
}

function loggedIpcFields(fields) {
  const field = /([a-z_]+)=("(?:\\.|[^"\\])*"|[^\s"]+)(?: |$)/y
  let method = 'other'
  let foundMethod = false
  while (field.lastIndex < fields.length) {
    const match = field.exec(fields)
    if (!match) return { method: 'other', complete: false }
    const value = match[2]
    if (match[1] === 'method') {
      if (foundMethod) return { method: 'other', complete: false }
      foundMethod = true
      const name = value.startsWith('"') ? value.slice(1, -1) : value
      method = idleIpcMethods.has(name) ? name : 'other'
    }
  }
  return { method, complete: foundMethod }
}

function supervisorLogChunk(line) {
  const match = /^(\S+) \[(stdout|stderr|supervisor)\] (.*)$/.exec(line)
  if (!match) return null
  const parsed = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(match[1])
    ? Date.parse(match[1])
    : NaN
  const atUnixMs =
    Number.isFinite(parsed) && new Date(parsed).toISOString() === match[1] ? parsed : NaN
  return { atUnixMs, source: match[2], content: match[3] }
}

function ipcLogRecord(line, directChunk, inheritedChunk) {
  const match = /^(\S+(?: \S+)?) app IPC request (started|finished)(?: (.*))?$/.exec(
    directChunk?.content ?? line
  )
  if (!match) return null
  const chunk = directChunk ?? inheritedChunk
  const atUnixMs = chunk ? chunk.atUnixMs : executorLocalTimestamp(match[1])
  return {
    ...loggedIpcFields(match[3] ?? ''),
    atUnixMs,
    resolutionMs: chunk ? 1 : 1000,
    phase: match[2],
    timestampSource: directChunk ? 'wrapped' : inheritedChunk ? 'inheritedChunk' : 'native',
  }
}

/** Count recognized records independently; chunk framing cannot prove that none were split. */
export function summarizeIdleIpcMethods(
  log,
  { startAtUnixMs, endAtUnixMs },
  logTruncated = false,
  { supervisorChunks = false } = {}
) {
  const started = new Map()
  const finished = new Map()
  const uncertainStarted = new Map()
  const uncertainFinished = new Map()
  const coverage = {
    requestLines: 0,
    parseableRequestLines: 0,
    unparseableRequestLines: 0,
    wrappedRequestLines: 0,
    inheritedChunkRequestLines: 0,
    nativeRequestLines: 0,
    incompleteRequestLines: 0,
    timestampResolutionMs: 1000,
    timezone: 'local',
  }
  let currentChunk = null
  for (const line of log.split('\n')) {
    const directChunk = supervisorLogChunk(line)
    if (directChunk) currentChunk = directChunk
    const inheritedChunk =
      supervisorChunks && currentChunk?.source !== 'supervisor' ? currentChunk : null
    const record = ipcLogRecord(
      line,
      directChunk,
      !directChunk && inheritedChunk ? inheritedChunk : null
    )
    if (!record) continue
    coverage.requestLines++
    const { atUnixMs, resolutionMs, phase, method } = record
    if (atUnixMs === null || !Number.isFinite(atUnixMs)) {
      coverage.unparseableRequestLines++
      continue
    }
    coverage.parseableRequestLines++
    coverage[`${record.timestampSource}RequestLines`]++
    if (!record.complete) {
      coverage.incompleteRequestLines++
      continue
    }
    const lastPossibleAtUnixMs = atUnixMs + resolutionMs - 1
    if (lastPossibleAtUnixMs < startAtUnixMs || atUnixMs > endAtUnixMs) continue
    const withinWindow = atUnixMs >= startAtUnixMs && lastPossibleAtUnixMs <= endAtUnixMs
    const counts = withinWindow
      ? phase === 'started'
        ? started
        : finished
      : phase === 'started'
        ? uncertainStarted
        : uncertainFinished
    counts.set(method, (counts.get(method) ?? 0) + 1)
  }
  if (coverage.wrappedRequestLines || coverage.inheritedChunkRequestLines) {
    coverage.timestampResolutionMs = coverage.nativeRequestLines ? 1000 : 1
    coverage.timezone = coverage.nativeRequestLines ? 'mixed' : 'UTC'
  }
  return {
    startAtUnixMs,
    endAtUnixMs,
    startedByMethod: Object.fromEntries(started),
    finishedByMethod: Object.fromEntries(finished),
    boundaryUncertainStartedByMethod: Object.fromEntries(uncertainStarted),
    boundaryUncertainFinishedByMethod: Object.fromEntries(uncertainFinished),
    unknownMethodStarted: started.get('other') ?? 0,
    unknownMethodFinished: finished.get('other') ?? 0,
    logTruncated,
    recordCoverage: {
      framing: supervisorChunks ? 'supervisor-chunks' : 'unverified-lines',
      framingGuaranteed: false,
      countsAreLowerBounds: true,
      wrapperTimestampMeaning: 'chunk-arrival',
    },
    parseableTimestampCoverage: coverage,
  }
}

function ipcLogTimeBounds(log) {
  let firstAtUnixMs = Infinity
  let lastAtUnixMs = -Infinity
  let firstNativeAtUnixMs = Infinity
  let lastNativeAtUnixMs = -Infinity
  let wrapped = false
  for (const line of log.split('\n')) {
    const chunk = supervisorLogChunk(line)
    if (chunk) {
      wrapped = true
      if (!Number.isFinite(chunk.atUnixMs)) continue
      firstAtUnixMs = Math.min(firstAtUnixMs, chunk.atUnixMs)
      lastAtUnixMs = Math.max(lastAtUnixMs, chunk.atUnixMs)
    } else {
      const atUnixMs = executorLocalTimestamp(line.slice(0, 19))
      if (atUnixMs === null) continue
      firstNativeAtUnixMs = Math.min(firstNativeAtUnixMs, atUnixMs + 999)
      lastNativeAtUnixMs = Math.max(lastNativeAtUnixMs, atUnixMs)
    }
  }
  return wrapped
    ? { firstAtUnixMs, lastAtUnixMs }
    : { firstAtUnixMs: firstNativeAtUnixMs, lastAtUnixMs: lastNativeAtUnixMs }
}

async function readIdleIpcLogSegment(path, byteBudget, seen) {
  let file
  try {
    file = await open(path, 'r')
    const before = await file.stat()
    const identity = `${before.dev}:${before.ino}`
    if (seen.has(identity)) return { duplicate: true }
    const { size } = before
    const bytes = Buffer.alloc(Math.min(size, byteBudget))
    const offset = Math.max(0, size - bytes.length)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset)
    let log = bytes.subarray(0, bytesRead).toString('utf8')
    if (offset) {
      const firstNewline = log.indexOf('\n')
      log = firstNewline < 0 ? '' : log.slice(firstNewline + 1)
    }
    const partialLine = log.length > 0 && !log.endsWith('\n')
    if (partialLine) log = log.slice(0, log.lastIndexOf('\n') + 1)
    const after = await lstat(path).catch(() => null)
    return {
      log,
      identity,
      size,
      bytesRead,
      truncated: offset > 0 || bytesRead < bytes.length || partialLine,
      changed: !after || before.ino !== after.ino || before.size !== after.size,
      bounds: ipcLogTimeBounds(log),
    }
  } finally {
    await file?.close()
  }
}

export async function readIdleIpcMethods(path, window) {
  const segments = []
  const selected = []
  const seen = new Set()
  const changed = new Set()
  const coverage = {
    complete: false,
    windowStartCovered: false,
    windowEndCovered: false,
    segmentsRead: 0,
    missingSegments: [],
    changedSegments: [],
    bytesRead: 0,
    byteBudget: maximumIdleIpcLogBytes,
  }
  let truncated = false
  for (let index = 0; index <= retainedIdleIpcLogFiles; index++) {
    const remaining = maximumIdleIpcLogBytes - coverage.bytesRead
    if (!remaining) break
    const segmentPath = index ? `${path}.${index}` : path
    const segment = await readIdleIpcLogSegment(segmentPath, remaining, seen).catch(() => null)
    if (!segment) {
      coverage.missingSegments.push(index)
      continue
    }
    if (segment.duplicate) {
      changed.add(index)
      continue
    }
    seen.add(segment.identity)
    selected.push({ path: segmentPath, index, identity: segment.identity, size: segment.size })
    segments.unshift(segment.log)
    coverage.segmentsRead++
    coverage.bytesRead += segment.bytesRead
    truncated ||= segment.truncated
    if (segment.changed) changed.add(index)
    coverage.windowStartCovered ||= segment.bounds.firstAtUnixMs <= window.startAtUnixMs
    coverage.windowEndCovered ||= segment.bounds.lastAtUnixMs >= window.endAtUnixMs
    if (coverage.windowStartCovered && coverage.windowEndCovered) break
  }
  const finalStats = await Promise.all(
    selected.map(segment => lstat(segment.path).catch(() => null))
  )
  for (let index = 0; index < selected.length; index++) {
    const before = selected[index]
    const after = finalStats[index]
    if (!after || before.identity !== `${after.dev}:${after.ino}` || before.size !== after.size)
      changed.add(before.index)
  }
  coverage.changedSegments = [...changed].sort((left, right) => left - right)
  coverage.complete =
    coverage.windowStartCovered &&
    coverage.windowEndCovered &&
    !truncated &&
    !coverage.missingSegments.length &&
    !coverage.changedSegments.length
  return {
    ...summarizeIdleIpcMethods(segments.join('\n'), window, truncated, { supervisorChunks: true }),
    logCoverage: coverage,
    ...(coverage.segmentsRead ? {} : { unavailable: true }),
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

function rendererAssets(origin, { mapOnly = false } = {}) {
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
        Promise.all([mapOnly ? undefined : read(''), read('.map')])
          .then(([bundle, map]) => ({ bundle, map: new SourceMap(JSON.parse(map)) }))
          .catch(() => null)
      )
    return assets.get(source)
  }
}

export async function resolveRendererSingleTaskHotspots(report, getMap) {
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
  const hottest = [...locations.values()].sort((a, b) => b.cpuUs - a.cpuUs).slice(0, 8)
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

export function resolveSingleTaskTraceSources(trace, origin) {
  const asset = rendererAssets(origin, { mapOnly: true })
  return resolveRendererSingleTaskHotspots(trace, async bundle => (await asset(bundle))?.map)
}
