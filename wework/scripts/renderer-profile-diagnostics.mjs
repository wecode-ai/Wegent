import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { availableParallelism, loadavg } from 'node:os'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'

export function sampleNativeProcess(pid, seconds, directory, name) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'Native sampling requires an owned PID')
  assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 30)
  assert.ok(['renderer-single', 'executor-pending'].includes(name))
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
        resolve()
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
    cancel: () => {
      if (!settled) child.kill('SIGTERM')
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
  const window = phase === 'idle' ? formatted.idleWindowUs : formatted.singleTaskWindowUs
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
  let requestId = null
  let foundRequestId = false
  let duplicateRequestId = false
  while (field.lastIndex < fields.length) {
    const match = field.exec(fields)
    if (!match) return { method: 'other', requestIdHash: null }
    const value = match[2]
    if (match[1] === 'method') {
      if (foundMethod) return { method: 'other', requestIdHash: null }
      foundMethod = true
      const name = value.startsWith('"') ? value.slice(1, -1) : value
      method = idleIpcMethods.has(name) ? name : 'other'
    } else if (match[1] === 'request_id') {
      duplicateRequestId ||= foundRequestId
      foundRequestId = true
      requestId = value.startsWith('"') ? value.slice(1, -1) : value
    }
  }
  return {
    method,
    requestIdHash:
      requestId && !duplicateRequestId
        ? createHash('sha256').update(requestId).digest('hex')
        : null,
  }
}

/** Count starts and finishes independently; a completion can belong to an earlier window. */
export function summarizeIdleIpcMethods(log, { startAtUnixMs, endAtUnixMs }, logTruncated = false) {
  const started = new Map()
  const finished = new Map()
  const pairedFormats = new Map()
  const coverage = {
    requestLines: 0,
    parseableRequestLines: 0,
    unparseableRequestLines: 0,
    wrappedRequestLines: 0,
    nativeRequestLines: 0,
    unpairableRequestLines: 0,
    deduplicatedFormatLines: 0,
    timestampResolutionMs: 1000,
    timezone: 'local',
  }
  for (const line of log.split('\n')) {
    const wrapper = /^(\S+) \[(?:stdout|stderr)\] (.*)$/.exec(line)
    const match = /^(\S+(?: \S+)?) app IPC request (started|finished)(?: (.*))?$/.exec(
      wrapper?.[2] ?? line
    )
    if (!match) continue
    coverage.requestLines++
    const atUnixMs = wrapper
      ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(wrapper[1])
        ? Date.parse(wrapper[1])
        : NaN
      : executorLocalTimestamp(match[1])
    if (atUnixMs === null || !Number.isFinite(atUnixMs)) {
      coverage.unparseableRequestLines++
      continue
    }
    coverage.parseableRequestLines++
    if (wrapper) coverage.wrappedRequestLines++
    else coverage.nativeRequestLines++
    const inWindow = atUnixMs >= startAtUnixMs && atUnixMs <= endAtUnixMs
    const { method, requestIdHash } = loggedIpcFields(match[3] ?? '')
    const phase = match[2]
    if (!requestIdHash || executorLocalTimestamp(match[1]) === null) {
      coverage.unpairableRequestLines++
      const counts = phase === 'started' ? started : finished
      if (inWindow) counts.set(method, (counts.get(method) ?? 0) + 1)
      continue
    }
    const key = `${phase}\0${match[1]}\0${method}\0${requestIdHash}`
    let group = pairedFormats.get(key)
    if (!group) {
      group = { phase, method, wrapped: 0, native: 0, wrappedInWindow: 0, nativeInWindow: 0 }
      pairedFormats.set(key, group)
    }
    if (wrapper) {
      group.wrapped++
      group.wrappedInWindow += Number(inWindow)
    } else {
      group.native++
      group.nativeInWindow += Number(inWindow)
    }
  }
  for (const group of pairedFormats.values()) {
    const duplicates = Math.min(group.native, group.wrapped)
    coverage.deduplicatedFormatLines += duplicates
    // Prefer precise wrapper timestamps while retaining repeated executions in either format.
    const count = group.wrappedInWindow + Math.max(0, group.nativeInWindow - duplicates)
    const counts = group.phase === 'started' ? started : finished
    if (count) counts.set(group.method, (counts.get(group.method) ?? 0) + count)
  }
  if (coverage.wrappedRequestLines) {
    coverage.timestampResolutionMs = coverage.nativeRequestLines ? 1000 : 1
    coverage.timezone = coverage.nativeRequestLines ? 'mixed' : 'UTC'
  }
  return {
    startAtUnixMs,
    endAtUnixMs,
    startedByMethod: Object.fromEntries(started),
    finishedByMethod: Object.fromEntries(finished),
    unknownMethodStarted: started.get('other') ?? 0,
    unknownMethodFinished: finished.get('other') ?? 0,
    logTruncated,
    parseableTimestampCoverage: coverage,
  }
}

export async function readIdleIpcMethods(path, window) {
  let file
  try {
    file = await open(path, 'r')
    const { size } = await file.stat()
    const bytes = Buffer.alloc(Math.min(size, maximumIdleIpcLogBytes))
    const offset = Math.max(0, size - bytes.length)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset)
    let log = bytes.subarray(0, bytesRead).toString('utf8')
    if (offset) {
      const firstNewline = log.indexOf('\n')
      log = firstNewline < 0 ? '' : log.slice(firstNewline + 1)
    }
    const partialLine = log.length > 0 && !log.endsWith('\n')
    if (partialLine) log = log.slice(0, log.lastIndexOf('\n') + 1)
    return summarizeIdleIpcMethods(
      log,
      window,
      offset > 0 || bytesRead < bytes.length || partialLine
    )
  } catch {
    return { ...summarizeIdleIpcMethods('', window), unavailable: true }
  } finally {
    await file?.close()
  }
}
