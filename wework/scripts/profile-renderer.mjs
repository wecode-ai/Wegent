import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { availableParallelism, freemem, loadavg } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  handleModelMaintenanceRequest,
  readRawRequestBody,
} from '../e2e/desktop/modules/response-protocol.mjs'
import { shellCommandResponse } from '../e2e/desktop/modules/shell-command-response.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR as pane,
  COMPOSER_SELECTOR as composer,
  assistantMessage,
  reasoningEvents,
  responseCompleted,
  responseCreated,
  sse,
  streamingEvents,
  textDeltaEvents,
  waitForBottom,
} from '../e2e/desktop/modules/streaming-text-fixture.mjs'
import { waitForWorkbenchDebugState } from '../e2e/desktop/modules/workspace-flows.mjs'
import { currentExecutorPid } from '../e2e/desktop/modules/executor-restart-readiness.mjs'
import { requestExecutor } from '../e2e/desktop/modules/executor-rpc.mjs'
import { waitForValue } from '../e2e/desktop/modules/workspace-agent-setup.mjs'
import {
  waitForClosedStartupSplash,
  waitForWindowState,
} from '../e2e/desktop/modules/native-window-state.mjs'
import { waitForLogPattern, withTimeout } from '../e2e/desktop/modules/shared.mjs'
import {
  createDevtoolsClient,
  readLocalSourceMap,
  readProtocolStream,
  startPerformanceRecording,
  stopPerformanceRecording,
  writeDiagnosticFile,
} from './ai-verify-devtools.mjs'
import {
  archiveRendererAssets,
  readIdleIpcMethods,
  readRendererAnimations,
  readRendererCatalogActivity,
  readRendererCpuDiagnostics,
  resolveRendererLongFrames,
  resolveSingleTaskTraceSources,
  sanitizeRendererCpuProfile,
  rendererCpuFrame,
  rendererDomEventType,
  rendererTaskEventNames,
  sampleNativeProcess,
} from './renderer-profile-diagnostics.mjs'

import { resolveRendererSingleTaskHotspots } from './renderer-profile-turns.mjs'
import { measureBoundRefresh, seedIssueHistory } from './profile-renderer-bound-refresh.mjs'
import {
  concurrentPercent,
  buildCpuSampler,
  cpuPercent,
  cpuSnapshot,
  peakTenSecondCpuWindow,
  sampleInputThread,
  summarizeInputScheduling,
  waitForInputCpuHeadroom,
} from './profile-renderer-cpu.mjs'
import { createRendererPhaseTrace } from './renderer-idle-gc-trace.mjs'
import {
  createConcurrentMarkerClock,
  summarizeConcurrentCpuTrace,
} from './renderer-profile-concurrent-trace.mjs'
import { createRendererAllocationSampling } from './renderer-allocation-sampling.mjs'
import {
  executorHistoryHandle,
  measureDeferredPluginSync,
  measureLargeTaskLists,
  pluginHistoryTaskCount,
  pluginSyncExecutorCpuBudgetMs,
  taskListExecutorCpuBudgetMs,
} from './profile-renderer-executor-load.mjs'

const prompt = 'WEWORK_CPU_BENCHMARK_SINGLE_TASK'
const prefix = 'RENDERER_CPU_BENCHMARK_STREAM_STARTED'
const suffix = 'RENDERER_CPU_BENCHMARK_STREAM_FINISHED'
const warmupPrompt = 'WEWORK_CPU_BENCHMARK_WARMUP'
const warmupText = 'RENDERER_CPU_BENCHMARK_WARMUP_COMPLETE'
const idleSamples = 7
const sampleIntervalMs = 1000
const streamPieces = 120
const streamIntervalMs = 100
const historyPrompt = 'WEWORK_RENDERER_BENCHMARK_HISTORY_'
const historyTaskCount = 16
const concurrentTaskCount = 10
const concurrentPrompt = 'WEWORK_CPU_BENCHMARK_CONCURRENT_'
const concurrentStreamPieces = 390
const projectIssueCount = 480
// The sampled App had 267 unarchived local task records, including running work.
const persistedTaskCount = 257
// Use a populated tool history within the range observed near the recorded window.
const foregroundToolCalls = 180
const foregroundToolBatch = 24
const foregroundCpuSamplePieces = [25, 50, 75, 100, 125, 150, 175, 200]
const pendingGoalUpdatePieces = [255, 295, 335]
const pendingScrollPieces = [245, 265, 285, 305, 325, 345]
const measuredToolPieces = [35, 70, 105, 140, 175]
const measuredToolTasks = new Set(['01', '02', '03', '04'])
const measuredToolBatch = 2
const concurrentClockTask = '05'
const measuredReasoningTasks = new Set(['01', '02', '03'])
const measuredReasoningPieces = 25
const localProfileUserId = 0
const limits = {
  idleCpuPercent: 3,
  singleTaskCpuPercent: 10,
  tenTaskCpuPercent: 20,
  executorIdleCpuPercent: 1.5,
  executorSingleTaskCpuPercent: 5,
  executorTenTaskCpuPercent: 10,
  boundRefreshTaskStoreSqliteStatements: 6,
  // The original refresh executes 52,844 VM steps on the 480-Issue board fixture.
  boundRefreshTaskStoreSqliteVmSteps: 10_568,
  maxTurnUpdateLongTaskMs: 100,
  peakObservedJsHeapBytes: 200_000_000,
}

const rendererTimingEvents = new Set([
  ...rendererTaskEventNames,
  'RunMicrotasks',
  'ProcessTask',
  'FunctionCall',
  'EvaluateScript',
  'V8.Execute',
  'Layout',
  'UpdateLayoutTree',
  'Paint',
  'Commit',
  'RasterTask',
  'MajorGC',
  'MinorGC',
])
const rendererTimingMarkers = new Set([
  'wework-profile:idle-start',
  'wework-profile:idle-end',
  'wework-profile:single-task-input',
  'wework-profile:single-task-start',
  'wework-profile:single-task-end',
  'wework-profile:turn-started',
  'wework-profile:turn-settled',
  'wework-profile:concurrent-conversation-start',
  'wework-profile:concurrent-conversation-end',
  'wework-profile:concurrent-pending-start',
  'wework-profile:concurrent-pending-end',
])
const rendererThreadName =
  /^(?:CrRendererMain|Compositor|CompositorTileWorker\d*|ThreadPool(?:Foreground|Background)Worker|V8Worker|DedicatedWorker thread|ServiceWorkerThread|Chrome_ChildIOThread)$/
const MAX_TIMER_FRAME_CONTEXTS = 64

export function isForegroundPresentation(state) {
  return (
    state.activity === 'foreground' &&
    state.visibility === 'visible' &&
    state.focused === true &&
    state.native?.visible === true &&
    state.native.focused === true &&
    state.native.minimized === false
  )
}

function rendererTimerKey({ pid, tid, args }) {
  const data = args?.data
  if (!Number.isSafeInteger(data?.timerId) || data.timerId < 0) return null
  return `${pid}:${tid}:${typeof data.frame === 'string' ? data.frame : ''}:${data.timerId}`
}

function rendererInitiatorLocation(args, rendererOrigin) {
  const stack = args?.beginData?.stackTrace ?? args?.data?.stackTrace
  if (!Array.isArray(stack)) return {}
  for (const frame of stack.slice(0, 8)) {
    const location = rendererCpuFrame(frame, rendererOrigin)
    if (location.asset && location.lineNumber > 0 && location.columnNumber > 0)
      return {
        bundle: location.asset,
        // Blink trace stacks use one-based coordinates, unlike CPU profile CallFrames.
        initiatorLineNumber: location.lineNumber - 1,
        initiatorColumnNumber: location.columnNumber - 1,
      }
  }
  return {}
}

// Export only renderer timing and static asset locations. The source trace and CDP events can
// contain request headers, application data, and arbitrary script arguments.
export function formatRendererThreadTiming(
  trace,
  rendererPids,
  profile,
  rendererOrigin,
  { includeDomEventTypes = false } = {}
) {
  const rendererEvents = trace.traceEvents.filter(({ pid }) => rendererPids.includes(pid))
  const markers = rendererEvents.filter(
    ({ name, ph, ts }) => ph === 'I' && rendererTimingMarkers.has(name) && Number.isFinite(ts)
  )
  const start = markers.find(({ name }) => name === 'wework-profile:single-task-start')?.ts
  const end = markers.findLast(({ name }) => name === 'wework-profile:single-task-end')?.ts
  // Preserve activity between input and the first turn update without extending the CPU window.
  const turnStart = markers.find(
    ({ name }) =>
      name === 'wework-profile:single-task-input' || name === 'wework-profile:turn-started'
  )?.ts
  const turnEnd = markers.findLast(({ name }) => name === 'wework-profile:turn-settled')?.ts
  const idleStart = markers.find(({ name }) => name === 'wework-profile:idle-start')?.ts
  const idleEnd = markers.findLast(({ name }) => name === 'wework-profile:idle-end')?.ts
  let evidenceStart = turnStart === undefined ? start : Math.min(turnStart, start ?? turnStart)
  let evidenceEnd = turnEnd === undefined ? end : Math.max(turnEnd, end ?? turnEnd)
  const turnMarks = markers.filter(({ name }) => /^wework-profile:turn-/.test(name)).slice(-8)
  // A terminal mark is inside the delivery callback, before the measured microtask tail.
  // Retain its complete browser task rather than ending diagnostic evidence at the mark.
  for (const event of rendererEvents) {
    if (
      rendererTaskEventNames.has(event.name) &&
      event.ph === 'X' &&
      Number.isFinite(event.ts) &&
      Number.isFinite(event.dur) &&
      turnMarks.some(
        mark =>
          mark.pid === event.pid &&
          mark.tid === event.tid &&
          event.ts <= mark.ts &&
          event.ts + event.dur >= mark.ts
      )
    ) {
      evidenceStart = Math.min(evidenceStart ?? event.ts, event.ts)
      evidenceEnd = Math.max(evidenceEnd ?? event.ts, event.ts + event.dur)
    }
  }
  const concurrentWindow = phase => ({
    start: markers.find(({ name }) => name === `wework-profile:${phase}-start`)?.ts ?? null,
    end: markers.findLast(({ name }) => name === `wework-profile:${phase}-end`)?.ts ?? null,
  })
  const concurrentConversationWindowUs = concurrentWindow('concurrent-conversation')
  const concurrentPendingWindowUs = concurrentWindow('concurrent-pending')
  const windows = [
    { start: idleStart, end: idleEnd },
    { start: evidenceStart, end: evidenceEnd },
    concurrentConversationWindowUs,
    concurrentPendingWindowUs,
  ].filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
  const overlapsWindow = ({ ts, dur = 0 }) =>
    Number.isFinite(ts) &&
    Number.isFinite(dur) &&
    windows.some(window => ts + dur >= window.start && ts <= window.end)
  const firedTimers = new Set(
    rendererEvents
      .filter(
        event =>
          event.name === 'TimerFire' &&
          event.ph === 'X' &&
          Number.isInteger(event.tid) &&
          Number.isFinite(event.dur) &&
          event.dur >= 0 &&
          overlapsWindow(event)
      )
      .map(rendererTimerKey)
      .filter(key => key !== null)
  )
  // Browser frame IDs stay private; only bounded capture-local ordinals leave this formatter.
  const timerFrames = new Map()
  const timerFrameIndex = (pid, frame) => {
    if (typeof frame !== 'string' || !frame) return null
    const key = `${pid}:${frame}`
    if (!timerFrames.has(key)) {
      if (timerFrames.size >= MAX_TIMER_FRAME_CONTEXTS) return null
      timerFrames.set(key, timerFrames.size + 1)
    }
    return timerFrames.get(key)
  }
  const traceEvents = rendererEvents.flatMap(({ name, ph, pid, tid, ts, dur, tdur, tts, args }) => {
    if (!Number.isInteger(tid)) return []
    if (ph === 'M' && name === 'thread_name' && rendererThreadName.test(args?.name))
      return [{ name, ph, pid, tid, ts: 0, args: { name: args.name } }]
    if (ph === 'I' && rendererTimingMarkers.has(name) && Number.isFinite(ts))
      return [{ name, ph, pid, tid, ts, s: 't', ...(Number.isFinite(tts) && { tts }) }]
    if (name === 'TimerInstall' || name === 'TimerRemove' || name === 'TimerFire') {
      const key = rendererTimerKey({ pid, tid, args })
      const fire = name === 'TimerFire'
      if (
        !key ||
        !firedTimers.has(key) ||
        !Number.isFinite(ts) ||
        (fire
          ? ph !== 'X' || !Number.isFinite(dur) || dur < 0 || !overlapsWindow({ ts, dur })
          : ph !== 'I')
      )
        return []
      const data = args.data
      return [
        {
          name,
          ph,
          pid,
          tid,
          ts,
          timerId: data.timerId,
          frameIndex: timerFrameIndex(pid, data.frame),
          ...(fire && { dur }),
          ...(Number.isFinite(tdur) && { tdur }),
          ...(Number.isFinite(tts) && { tts }),
          ...(name === 'TimerInstall' && {
            ...(Number.isFinite(data.timeout) && { timeout: data.timeout }),
            ...(typeof data.singleShot === 'boolean' && { singleShot: data.singleShot }),
            ...rendererInitiatorLocation(args, rendererOrigin),
          }),
        },
      ]
    }
    const domEvent = includeDomEventTypes && name === 'EventDispatch'
    if (
      ph !== 'X' ||
      (!domEvent && !rendererTimingEvents.has(name) && !/^V8\.GC[A-Z0-9_a-z]+$/.test(name)) ||
      !Number.isFinite(ts) ||
      !Number.isFinite(dur) ||
      dur < 0 ||
      !overlapsWindow({ ts, dur })
    )
      return []
    // Keep only packaged renderer bundle coordinates so hot callbacks can be located.
    const location = name === 'FunctionCall' ? args?.data : null
    const bundle = location ? rendererCpuFrame(location, rendererOrigin).asset : undefined
    return [
      {
        name,
        ph,
        pid,
        tid,
        ts,
        dur,
        ...(domEvent && { eventType: rendererDomEventType(args?.data?.type) }),
        ...(bundle &&
          Number.isSafeInteger(location.lineNumber) &&
          Number.isSafeInteger(location.columnNumber) && {
            bundle,
            line: location.lineNumber,
            column: location.columnNumber,
          }),
        // Thread time is optional. Wall time cannot substitute for CPU time.
        ...(Number.isFinite(tdur) && { tdur }),
        ...(Number.isFinite(tts) && { tts }),
        ...((name === 'Layout' || name === 'UpdateLayoutTree') &&
          rendererInitiatorLocation(args, rendererOrigin)),
      },
    ]
  })
  return {
    idleWindowUs: { start: idleStart ?? null, end: idleEnd ?? null },
    singleTaskWindowUs: { start: start ?? null, end: end ?? null },
    concurrentConversationWindowUs,
    concurrentPendingWindowUs,
    traceEvents,
    ...(profile && { cpuProfile: sanitizeRendererCpuProfile(profile, rendererOrigin) }),
  }
}

// The names and source contents in a profile/map may contain arbitrary values.
// Identify functions by verified repository locations, never by raw V8 names/URLs.
async function repositorySource(source, repositoryRoot) {
  if (typeof source !== 'string' || /[?#\0]/.test(source)) return null
  let path = source.replaceAll('\\', '/')
  if (path.startsWith('file:')) {
    try {
      path = fileURLToPath(path)
    } catch {
      return null
    }
  } else if (/^[a-z]+:/i.test(path)) return null
  if (!isAbsolute(path)) {
    path = path.replace(/^(?:\.\.\/)+/, '')
    if (path.startsWith('src/')) path = 'wework/' + path
    path = resolve(repositoryRoot, path)
  }
  try {
    const actual = await realpath(path)
    const within = relative(repositoryRoot, actual).replaceAll('\\', '/')
    if (
      !/^(?:wework\/(?:src|scripts|e2e)\/|packages\/[\w-]+\/)[\w./-]+\.[cm]?[jt]sx?$/.test(
        within
      ) ||
      within.split('/').includes('..')
    )
      return null
    return within
  } catch {
    return null
  }
}

async function rendererFunctionMaps(
  client,
  target,
  profile,
  metadata,
  root,
  deadline,
  applicationUrl
) {
  const maps = new Map()
  const used = new Set(profile?.nodes?.map(node => node.callFrame?.scriptId) ?? [])
  const scripts = new Map(
    metadata
      .filter(event => event.method === 'Debugger.scriptParsed')
      .map(event => [event.params.scriptId, event.params])
  )
  const frames = new Map(
    metadata
      .filter(event => event.method === 'Runtime.executionContextCreated')
      .map(event => [event.params.context.id, event.params.context.auxData?.frameId])
  )
  let unavailable = 0
  let loaded = 0
  const sourceCache = new Map()
  for (const id of used) {
    if (!id || id === '0') continue
    const script = scripts.get(id)
    if (!script?.sourceMapURL) {
      unavailable++
      continue
    }
    if (loaded >= 32 || performance.now() >= deadline) {
      unavailable++
      continue
    }
    loaded++
    try {
      const url = new URL(script.sourceMapURL, script.url)
      let text
      if (url.protocol === 'data:' && url.href.length < 16_000_000) {
        const comma = url.href.indexOf(',')
        text = /;base64,/.test(url.href)
          ? Buffer.from(url.href.slice(comma + 1), 'base64').toString('utf8')
          : decodeURIComponent(url.href.slice(comma + 1))
      } else if (url.protocol === 'file:') {
        text = await readLocalSourceMap(url, root)
      } else {
        const base = new URL(script.url)
        const ownedOrigin = applicationUrl && new URL(applicationUrl).origin === url.origin
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          (!ownedOrigin && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) ||
          url.origin !== base.origin ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !/\/assets\/[\w.-]+\.js\.map$/.test(url.pathname)
        )
          throw new Error('Unavailable map')
        const boundedCommand = (method, params) =>
          withTimeout(
            client({ action: 'command', target, method, params }),
            Math.max(1, deadline - performance.now()),
            'Renderer source map unavailable'
          )
        const { resource } = await boundedCommand('Network.loadNetworkResource', {
          frameId: frames.get(script.executionContextId),
          url: url.href,
          options: { disableCache: false, includeCredentials: false },
        })
        if (!resource.success || !resource.stream) throw new Error('Unavailable map')
        text = await readProtocolStream(boundedCommand, resource.stream)
      }
      const payload = JSON.parse(text)
      const sources = []
      for (const original of payload.sources ?? []) {
        const source = (payload.sourceRoot ?? '') + original
        if (!sourceCache.has(source) && performance.now() < deadline)
          sourceCache.set(source, await repositorySource(source, root))
        sources.push(sourceCache.get(source) ?? '')
      }
      // Omit sourcesContent and original names even from the in-memory mapping.
      maps.set(
        script.scriptId,
        new SourceMap({ version: 3, sources, names: [], mappings: payload.mappings })
      )
    } catch {
      unavailable++
    }
  }
  return { maps, unavailable }
}

export function summarizeRendererFunctions(trace, rendererPids, profile, maps = new Map()) {
  const timing = formatRendererThreadTiming(trace, rendererPids)
  const nodes = new Map(
    (Array.isArray(profile?.nodes) ? profile.nodes : []).map(node => [node.id, node])
  )
  const valid =
    profile &&
    Number.isFinite(profile.startTime) &&
    Number.isFinite(profile.endTime) &&
    profile.endTime > profile.startTime &&
    Array.isArray(profile.samples) &&
    Array.isArray(profile.timeDeltas) &&
    profile.samples.length === profile.timeDeltas.length &&
    Array.isArray(profile.nodes) &&
    nodes.size === profile.nodes.length &&
    profile.timeDeltas.every(delta => Number.isFinite(delta) && delta >= 0) &&
    profile.samples.every(id => nodes.has(id))
  const parents = new Map()
  for (const node of nodes.values())
    for (const child of node.children ?? []) parents.set(child, node.id)
  const location = frame => {
    if (
      !frame ||
      !Number.isInteger(frame.lineNumber) ||
      frame.lineNumber < 0 ||
      !Number.isInteger(frame.columnNumber) ||
      frame.columnNumber < 0
    )
      return null
    const entry = maps.get(String(frame.scriptId))?.findEntry(frame.lineNumber, frame.columnNumber)
    if (
      !entry?.originalSource ||
      !/^(?:wework\/(?:src|scripts|e2e)\/|packages\/[\w-]+\/)[\w./-]+\.[cm]?[jt]sx?$/.test(
        entry.originalSource
      ) ||
      entry.originalSource.split('/').includes('..')
    )
      return null
    return {
      source: entry.originalSource,
      line: entry.originalLine + 1,
      column: entry.originalColumn + 1,
    }
  }
  const phases = {}
  for (const [phase, window] of Object.entries({
    idle: timing.idleWindowUs,
    singleTask: timing.singleTaskWindowUs,
  })) {
    const { start, end } = window
    const status =
      !Number.isFinite(start) || !Number.isFinite(end) || end <= start
        ? 'missing-window'
        : !profile
          ? 'no-profile'
          : !valid
            ? 'invalid-profile'
            : profile.startTime > start || profile.endTime < end
              ? 'stale-profile'
              : 'available'
    const costs = new Map()
    let samples = 0
    let repoSamples = 0
    let unmappedCalls = 0
    const cost = loc => {
      const key = `${loc.source}:${loc.line}:${loc.column}`
      if (!costs.has(key))
        costs.set(key, {
          ...loc,
          samples: 0,
          sampledSelfMs: 0,
          sampledInclusiveMs: 0,
          calls: 0,
          callWallMs: 0,
          callThreadMs: 0,
          callsWithoutThreadTime: 0,
        })
      return costs.get(key)
    }
    if (status === 'available') {
      let clock = profile.startTime
      for (const [index, id] of profile.samples.entries()) {
        const next = clock + profile.timeDeltas[index]
        const duration = Math.max(0, Math.min(next, end) - Math.max(clock, start))
        clock = next
        if (!duration) continue
        samples++
        let cursor = id
        const visited = new Set()
        const locations = new Set()
        while (cursor !== undefined && !visited.has(cursor)) {
          visited.add(cursor)
          const loc = location(nodes.get(cursor)?.callFrame)
          if (loc) {
            const row = cost(loc)
            const key = `${loc.source}:${loc.line}:${loc.column}`
            if (!locations.has(key)) row.sampledInclusiveMs += duration / 1000
            locations.add(key)
            if (cursor === id) {
              row.samples++
              row.sampledSelfMs += duration / 1000
              repoSamples++
            }
          }
          cursor = parents.get(cursor)
        }
      }
    }
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      for (const event of trace.traceEvents) {
        if (
          !rendererPids.includes(event.pid) ||
          event.ph !== 'X' ||
          event.name !== 'FunctionCall' ||
          !Number.isFinite(event.ts) ||
          !Number.isFinite(event.dur) ||
          event.dur < 0 ||
          event.ts < start ||
          event.ts + event.dur > end
        )
          continue
        const data = event.args?.data
        const loc = location({
          scriptId: data?.scriptId,
          lineNumber: data?.lineNumber - 1,
          columnNumber: data?.columnNumber - 1,
        })
        if (!loc) {
          unmappedCalls++
          continue
        }
        const row = cost(loc)
        row.calls++
        row.callWallMs += event.dur / 1000
        if (Number.isFinite(event.tdur)) row.callThreadMs += event.tdur / 1000
        else row.callsWithoutThreadTime++
      }
    }
    phases[phase] = {
      status,
      samples,
      repoSamples,
      unmappedSamples: samples - repoSamples,
      unmappedCalls,
      functions: [...costs.values()].sort((a, b) => b.sampledSelfMs - a.sampledSelfMs).slice(0, 40),
    }
  }
  return phases
}

/** Consume the existing stop/export seam; no recorder is started or extended here. */
export async function stopRendererThreadTiming(
  client,
  directory,
  target,
  outputPath,
  rendererPids,
  idleCpuWindow,
  repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url))),
  applicationUrl,
  concurrentCpuSamples = null,
  {
    componentRenderDiagnostics = null,
    allocations = null,
    idleAnimations = null,
    idleIpcMethods = null,
    includeDomEventTypes = false,
    idleCaretComparison = null,
  } = {}
) {
  const rendererOrigin = applicationUrl ? new URL(applicationUrl).origin : undefined
  const state = JSON.parse(await readFile(join(directory, `performance-${target}.json`), 'utf8'))
  assert.equal(state.target, target, 'The recording belongs to another renderer')
  const metadata = [...(state.metadata ?? [])]
  let profile
  let maps = new Map()
  let sourceMapsUnavailable = 0
  let protocolLostEvents = state.lostEvents ?? 0
  let debuggerEnabled = false
  let mappingDeadline
  const recordingClient = async input => {
    const result = await client(input)
    if (input.method === 'Profiler.stop') profile = result.profile
    if (input.method === 'Tracing.end' && Array.isArray(profile?.nodes)) {
      mappingDeadline = performance.now() + 4000
      try {
        debuggerEnabled = true
        await withTimeout(
          client({ action: 'command', target, method: 'Debugger.enable' }),
          Math.max(1, mappingDeadline - performance.now()),
          'Renderer source map metadata unavailable'
        )
      } catch {
        sourceMapsUnavailable++
      }
    }
    if (input.action === 'events') {
      protocolLostEvents += result.lost ?? 0
      metadata.push(
        ...result.events.filter(event =>
          ['Debugger.scriptParsed', 'Runtime.executionContextCreated'].includes(event.method)
        )
      )
    }
    if (input.method === 'IO.close' && Array.isArray(profile?.nodes)) {
      const loaded = await rendererFunctionMaps(
        client,
        target,
        profile,
        metadata,
        await realpath(repositoryRoot),
        mappingDeadline,
        applicationUrl
      )
      maps = loaded.maps
      sourceMapsUnavailable += loaded.unavailable
    }
    return result
  }
  try {
    return await stopPerformanceRecording(
      recordingClient,
      directory,
      target,
      outputPath,
      async (trace, stoppedProfile) => {
        const timing = formatRendererThreadTiming(
          trace,
          rendererPids,
          Array.isArray(stoppedProfile?.nodes) ? stoppedProfile : undefined,
          rendererOrigin,
          { includeDomEventTypes }
        )
        const bundleMaps = new Map()
        for (const { callFrame } of profile?.nodes ?? []) {
          const map = maps.get(String(callFrame?.scriptId))
          if (!map) continue
          const { asset } = rendererCpuFrame(callFrame, rendererOrigin)
          if (asset) bundleMaps.set(asset, map)
        }
        return {
          ...timing,
          concurrentCpuSamples,
          idleCpuWindow: idleCpuWindow ?? null,
          idleCaretComparison,
          componentRenderDiagnostics,
          allocations,
          idleAnimations,
          idleIpcMethods,
          functions: summarizeRendererFunctions(trace, rendererPids, profile, maps),
          evidence: {
            protocolLostEvents,
            metadataLostEvents: state.metadataLostEvents ?? 0,
            sourceMapsUnavailable,
          },
          notes: [
            'Function identities are repository locations. Samples are not invocation counts.',
            'Sampled and nested call costs must not be summed; missing thread time is reported separately.',
            'Capture is diagnostic and cannot establish a passing performance budget.',
          ],
          singleTaskHotspots: await resolveRendererSingleTaskHotspots(timing, bundle =>
            bundleMaps.get(bundle)
          ),
        }
      }
    )
  } finally {
    profile = undefined
    if (debuggerEnabled)
      await withTimeout(
        client({ action: 'command', target, method: 'Debugger.disable' }),
        1000,
        'Renderer debugger cleanup unavailable'
      ).catch(() => {})
  }
}

async function readStartupMaintenance(control, readCatalogActivity) {
  const { marketplace, states } = JSON.parse(
    await control.command('getBundledPluginUpdates', 'body', { timeoutMs: 10_000 })
  )
  const plugins = (marketplace?.defaultPluginNames ?? []).map(name => ({
    name,
    status: ['ready', 'updating', 'deferred', 'failed'].includes(states?.[name]?.status)
      ? states[name].status
      : 'missing',
  }))
  return {
    atUnixMs: Date.now(),
    initialized: Boolean(marketplace),
    plugins,
    catalog: await readCatalogActivity(),
  }
}

async function waitForBundledStartup(control, readCatalogActivity) {
  const startedAtUnixMs = Date.now()
  const result = await waitForValue(
    () => readStartupMaintenance(control, readCatalogActivity),
    state =>
      state.initialized &&
      state.plugins.every(plugin => plugin.status === 'ready') &&
      state.catalog.pending === 0,
    'Renderer idle startup maintenance did not settle',
    10_000
  )
  return { ...result, startedAtUnixMs, settledAtUnixMs: Date.now() }
}

export function readTurnDeliveryTimings(log, updates) {
  const sequences = new Set(updates.map(update => update.sequence).filter(Number.isSafeInteger))
  const prefix = '[Wework] Runtime task create diagnostic '
  const timings = []
  for (const line of log.split('\n')) {
    const index = line.indexOf(prefix)
    if (index < 0 || !line.includes('"stage":"executor-turn-delivery-timing"')) continue
    try {
      const entry = JSON.parse(line.slice(index + prefix.length))
      if (entry.stage !== 'executor-turn-delivery-timing' || !sequences.has(entry.sequence))
        continue
      const { sequence, delivered, startedAt, endedAt, sliceStartedAt, sliceEndedAt, microtaskAt } =
        entry
      if (
        ![delivered, startedAt, endedAt, sliceStartedAt, sliceEndedAt, microtaskAt].every(
          Number.isFinite
        )
      )
        continue
      timings.push({
        sequence,
        delivered,
        startedAt,
        endedAt,
        sliceStartedAt,
        ...(Number.isFinite(entry.eventsEndedAt) && { eventsEndedAt: entry.eventsEndedAt }),
        ...(Number.isFinite(entry.diagnosticsEndedAt) && {
          diagnosticsEndedAt: entry.diagnosticsEndedAt,
        }),
        sliceEndedAt,
        microtaskAt,
      })
    } catch {
      // Ignore incomplete lines while Electron is still writing the log.
    }
  }
  return timings
}

export function installTurnUpdateProbe() {
  const listeners = (window.__WEWORK_E2E_RUNTIME_EVENT_LISTENERS__ ??= new Set())
  const updates = []
  // Observe the whole browser task, including React work in its microtasks.
  const longTasks = []
  const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries()))
  observer.observe({ type: 'longtask' })
  const longFrames = []
  const frameObserver = PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')
    ? new PerformanceObserver(list => longFrames.push(...list.getEntries()))
    : null
  frameObserver?.observe({ type: 'long-animation-frame' })
  const settled = new Set()
  let onSettled
  const listener = ({ event, payload, sequence }) => {
    const status = payload.data?.status
    if (event !== 'runtime.turn.updated' || !payload.data?.task) return
    if (status !== 'started' && status !== 'settled') return
    const turnId = payload.data.turnId
    const update = {
      taskId: payload.taskId,
      sequence,
      turnId: typeof turnId === 'string' ? turnId : null,
      status,
      observedAt: performance.now(),
    }
    updates.push(update)
    // The observer runs before the application handlers. Record the first
    // microtask checkpoint after this event, within the same browser task.
    queueMicrotask(() => {
      update.afterDeliveryAt = performance.now()
    })
    performance.mark?.(`wework-profile:turn-${status}`)
    if (status === 'settled') {
      settled.add(payload.taskId)
      onSettled?.(payload.taskId)
    }
    // Keep the trace marker inside the measured task, but distinguish observer
    // time from subscriber delivery when the renderer is descheduled.
    update.probeEndedAt = performance.now()
  }
  listeners.add(listener)
  window.__weworkProfileTurnUpdates = {
    waitForSettled(taskId, timeoutMs) {
      if (settled.has(taskId)) return true
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          onSettled = undefined
          resolve(false)
        }, timeoutMs)
        onSettled = settledTaskId => {
          if (settledTaskId !== taskId) return
          clearTimeout(timer)
          onSettled = undefined
          resolve(true)
        }
      })
    },
    stop(taskId) {
      listeners.delete(listener)
      longTasks.push(...observer.takeRecords())
      observer.disconnect()
      if (frameObserver) {
        longFrames.push(...frameObserver.takeRecords())
        frameObserver.disconnect()
      }
      delete window.__weworkProfileTurnUpdates
      let index = 0
      return updates
        .filter(update => update.taskId === taskId)
        .map(({ turnId, sequence, status, observedAt, probeEndedAt, afterDeliveryAt }) => {
          while (
            longTasks[index] &&
            longTasks[index].startTime + longTasks[index].duration <= observedAt
          ) {
            index++
          }
          const task = longTasks[index]
          const longTask = task && task.startTime <= observedAt ? task : null
          const frame = longFrames.find(
            entry => entry.startTime <= observedAt && observedAt < entry.startTime + entry.duration
          )
          return {
            turnId,
            ...(Number.isSafeInteger(sequence) && { sequence }),
            status,
            observedAt,
            afterDeliveryAt,
            longTaskMs: longTask?.duration ?? 0,
            ...(longTask && { longTaskStartMs: longTask.startTime, probeEndedAt }),
            ...(frame && {
              frame: {
                startMs: frame.startTime,
                durationMs: frame.duration,
                scripts: frame.scripts
                  .map(script => ({
                    source: script.sourceURL,
                    functionName: script.sourceFunctionName,
                    position: script.sourceCharPosition,
                    startMs: script.startTime,
                    durationMs: script.duration,
                    forcedLayoutMs: script.forcedStyleAndLayoutDuration,
                  }))
                  .sort((left, right) => right.durationMs - left.durationMs)
                  .slice(0, 5),
              },
            }),
          }
        })
    },
  }
}

async function observeText(client, target, text, timeoutMs) {
  const result = await client({
    action: 'command',
    target,
    method: 'Runtime.evaluate',
    params: {
      expression: `(${function waitForText(selector, expected, timeout) {
        return new Promise(resolve => {
          const check = () => {
            const messages = document.querySelectorAll(selector)
            if ([...messages].some(message => message.textContent?.includes(expected))) finish(true)
          }
          const finish = matched => {
            observer.disconnect()
            clearTimeout(timer)
            resolve(matched)
          }
          const observer = new MutationObserver(check)
          observer.observe(document.body, { childList: true, characterData: true, subtree: true })
          const timer = setTimeout(() => finish(false), timeout)
          check()
        })
      }})(${JSON.stringify(pane + ' [data-testid="message-assistant"]')}, ${JSON.stringify(text)}, ${timeoutMs})`,
      awaitPromise: true,
      returnByValue: true,
    },
  })
  assert.equal(result.result?.value, true, `Timed out waiting for the assistant text ${text}`)
}

async function emitStream(response, id, { pieces = streamPieces, beforeCompletion } = {}) {
  const { itemId, start } = streamingEvents(id)
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  let text = prefix
  response.write(sse([...start, ...textDeltaEvents(itemId, text)]))
  for (let i = 0; i < pieces; i++) {
    await delay(streamIntervalMs)
    const delta =
      i === pieces - 1
        ? '\n\n' + suffix
        : i % 5 === 0
          ? '\n\n- Streaming item ' + i
          : ' streamed words'
    response.write(sse(textDeltaEvents(itemId, delta, text.length)))
    text += delta
  }
  if (beforeCompletion) await beforeCompletion
  response.end(sse(streamingEvents(id, text).finish))
}

async function emitReasoning(response, id, pieces, onPiece) {
  const delta = ' Verify the workspace state and compare the previous command output.'
  const [item, part, ...events] = reasoningEvents(
    `${id}-reasoning`,
    delta.repeat(pieces),
    delta.length
  )
  const completed = events.pop()
  const summary = events.pop()
  response.write(sse([item, part]))
  for (const [index, event] of events.entries()) {
    await delay(streamIntervalMs)
    if (response.destroyed) return
    response.write(sse([event]))
    onPiece?.(index)
  }
  response.write(sse([summary, completed]))
  return completed.item
}

function profileCommand(index) {
  const first = (index % 25) + 1
  return [
    `printf "%s\\n" "Inspect workspace files for conversation step ${index + 1}"`,
    'git status --short -- README.md "README file.md" auth.ts',
    `sed -n '${first},${first + 8}p' README.md`,
    `sed -n '${first},${first + 12}p' "README file.md"`,
    'rg -n -i --max-count 5 "workspace|profile|fixture|task|runtime|conversation|configuration" README.md "README file.md" auth.ts || true',
    'git diff --stat -- README.md "README file.md" auth.ts',
    'git log -1 --format="%h %s" -- README.md "README file.md" auth.ts',
    'wc -l README.md "README file.md" auth.ts',
  ].join('\n')
}

async function measureConcurrentTasks({
  control,
  workspacePath,
  executorHome,
  executorLog,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  observeForegroundText,
  mark,
  windowState,
  readRendererMetrics,
  sampleCpu,
  concurrentCpuSamples,
  concurrentResponses,
  getForegroundToolsSent,
  startConcurrent,
  finishConcurrent,
  streamMilestones,
  nativePhaseSampling,
  concurrentTrace,
}) {
  const origin = await control.command('getLocationOrigin', 'body')
  const rpc = (method, params, requestId) =>
    requestExecutor(control, method, params, uiTimeoutMs, { origin, requestId })
  const catalog = await rpc('runtime.runner.catalog', {})
  const model = catalog.models.find(entry => entry.runtime === 'codex' && entry.is_default)
  assert.ok(model, 'The concurrent profile requires the isolated Codex model')
  const { projectId, issues, pendingIssueSelector } = await preparePendingIssues(
    control,
    rpc,
    uiTimeoutMs
  )
  const databaseIssueCount = await seedIssueHistory(rpc, executorHome)
  await rpc('runtime.settings.update', { maxConcurrentTasks: concurrentTaskCount })
  // Trace setup cannot consume any of the concurrent model requests' time budget.
  await concurrentTrace?.start()
  const taskIds = []
  let foregroundPrompt
  let deviceId
  for (let i = 1; i <= concurrentTaskCount; i++) {
    const index = String(i).padStart(2, '0')
    const prompt = concurrentPrompt + index
    const taskId = 'renderer-profile-' + index
    taskIds.push(taskId)
    foregroundPrompt ??= prompt
    finishConcurrent.set(index, Promise.withResolvers())
    const result = await rpc('runtime.tasks.create', {
      taskId,
      title: prompt,
      workspacePath,
      runtime: 'codex',
      message: prompt,
      executionRequest: {
        task_id: taskId,
        subtask_id: taskId + '-first-turn',
        user_id: localProfileUserId,
        prompt,
        new_session: true,
        origin: {
          type: 'board_task',
          projectStore: 'local',
          cloudProjectId: projectId,
          loopItemId: issues[i - 1],
        },
        bot: [{ shell_type: 'Codex', name: 'Renderer profile' }],
        model_config: {
          model_id: model.local_model_id,
          model_provider: model.provider,
          runtime_config: { codex: { use_user_config: true, configured: true } },
        },
      },
    })
    assert.equal(result.accepted, true, `The executor did not admit ${taskId}`)
    deviceId ??= result.deviceId
    const binding = await rpc('todos.bind', {
      project_id: projectId,
      item_id: issues[i - 1],
      task: { deviceId, taskId },
    })
    assert.equal(binding.task_id, taskId)
  }
  for (let offset = 0; offset < foregroundToolCalls; offset += foregroundToolBatch) {
    const sent = Math.min(offset + foregroundToolBatch, foregroundToolCalls)
    await waitForValue(
      getForegroundToolsSent,
      count => count >= sent,
      `Foreground task did not emit history batch ending at tool call ${sent}`,
      offset === 0 ? modelResponseTimeoutMs : uiTimeoutMs
    )
  }
  await waitForValue(
    async () => [...concurrentResponses.keys()],
    indices => indices.length === concurrentTaskCount,
    'All ten tasks must reach the model server before the measurement',
    modelResponseTimeoutMs
  )
  const capacity = (await rpc('runtime.capacity.get', {})).categories.personal
  assert.ok(taskIds.every(taskId => capacity.active_task_ids.includes(taskId)))
  const taskId = taskIds[0]
  assert.ok(deviceId, 'The executor did not return a device for the concurrent tasks')
  await control.command('navigate', 'body', {
    value: '/runtime-tasks?' + new URLSearchParams({ deviceId, taskId }),
  })
  await waitForWorkbenchDebugState(
    control,
    state => state.taskId === taskId && state.isBusy,
    'The foreground conversation did not show the running profile task',
    uiTimeoutMs,
    'pane-activity'
  )
  // The task can report busy before navigation has loaded its transcript.
  // Keep every stream paused until the foreground turn is mounted.
  await control.command('waitFor', pane + ' [data-testid="message-user"]', {
    text: foregroundPrompt,
    timeoutMs: uiTimeoutMs,
  })
  assert.ok([...concurrentResponses.values()].every(response => !response.destroyed))
  const foregroundBefore = await windowState()
  const foregroundStartMetrics = await readRendererMetrics?.()
  // Native stack sampling starts before releasing the measured streams.
  await nativePhaseSampling?.start('foreground')
  await mark('concurrent-conversation-start')
  const foregroundSamples = concurrentCpuSamples.foreground
  foregroundSamples.push(await sampleCpu())
  startConcurrent.resolve()
  try {
    const goal = await rpc('runtime.tasks.goal.set', {
      taskId,
      objective: 'Measure Goal updates while multiple tasks are streaming',
      status: 'active',
    })
    assert.equal(goal.goal?.status, 'active', goal.error)
    await waitForWorkbenchDebugState(
      control,
      state => state.pane?.goal?.status === 'active',
      'The foreground conversation did not receive the native Goal update',
      uiTimeoutMs
    )
  } finally {
    const cleared = await rpc('runtime.tasks.goal.clear', { taskId })
    assert.equal(cleared.success, true, cleared.error)
  }
  for (const piece of foregroundCpuSamplePieces) {
    assert.ok(await streamMilestones.get(piece).promise, `Foreground stream missed piece ${piece}`)
    foregroundSamples.push(await sampleCpu())
  }
  await observeForegroundText('Streaming item 45')
  foregroundSamples.push(await sampleCpu())
  const foregroundAfter = await windowState()
  const foregroundNativeCompletion = nativePhaseSampling?.stop()
  await mark('concurrent-conversation-end')
  await foregroundNativeCompletion
  const foregroundEndMetrics = await readRendererMetrics?.()
  await control.command(
    'clickWhenEnabled',
    '[data-testid="workspace-tab-select-pending-interactions"]'
  )
  await control.command('waitFor', pendingIssueSelector, { timeoutMs: uiTimeoutMs })
  const pendingStartMetrics = await readRendererMetrics?.()
  assert.ok(
    [...concurrentResponses.values()].every(response => !response.writableEnded),
    'All ten streams must still be running when the pending Issues measurement starts'
  )
  await nativePhaseSampling?.start('pending')
  await mark('concurrent-pending-start')
  const pendingSamples = concurrentCpuSamples.pending
  pendingSamples.push(await sampleCpu())
  const refreshes = []
  const boundIssues = issues.slice(0, taskIds.length)
  const pendingActions = [...pendingGoalUpdatePieces, ...pendingScrollPieces].sort((a, b) => a - b)
  for (const piece of pendingActions) {
    assert.ok(await streamMilestones.get(piece).promise, `Concurrent stream missed piece ${piece}`)
    const scrollIndex = pendingScrollPieces.indexOf(piece)
    if (scrollIndex !== -1) {
      await control.command(
        'scrollToRatioAsUser',
        '[data-testid="runtime-interactions-page"] .interaction-queue .overflow-y-auto',
        { value: scrollIndex % 2 === 0 ? '0.8' : '0.2', timeoutMs: uiTimeoutMs }
      )
      pendingSamples.push(await sampleCpu())
      continue
    }
    refreshes.push(await measureBoundRefresh(rpc, projectId, boundIssues, executorLog))
    const index = pendingGoalUpdatePieces.indexOf(piece)
    const taskId = taskIds[index + 1]
    const goal = await rpc('runtime.tasks.goal.set', {
      taskId,
      objective: 'Measure background task status changes in Pending Issues',
      status: 'active',
    })
    assert.equal(goal.goal?.status, 'active', goal.error)
    const cleared = await rpc('runtime.tasks.goal.clear', { taskId })
    assert.equal(cleared.success, true, cleared.error)
  }
  await Promise.all([...finishConcurrent.values()].map(entry => entry.promise))
  await waitForValue(
    async () => (await rpc('runtime.capacity.get', {})).categories.personal.active_task_ids,
    activeTaskIds => taskIds.every(id => !activeTaskIds.includes(id)),
    'All ten measured tasks must release their executor slots',
    uiTimeoutMs
  )
  pendingSamples.push(await sampleCpu())
  const pendingNativeCompletion = nativePhaseSampling?.stop()
  await mark('concurrent-pending-end')
  await pendingNativeCompletion
  const pendingEndMetrics = await readRendererMetrics?.()
  await concurrentTrace?.stop()
  await concurrentTrace?.cleanup()
  return {
    boundRefresh: { databaseIssueCount, refreshes },
    foregroundRendererMetrics: { start: foregroundStartMetrics, end: foregroundEndMetrics },
    pendingRendererMetrics: { start: pendingStartMetrics, end: pendingEndMetrics },
    foregroundWindow: { before: foregroundBefore, after: foregroundAfter },
  }
}

async function preparePendingIssues(control, rpc, timeoutMs) {
  const project = await rpc('projects.create', { name: 'Renderer profile project' })
  const issues = []
  for (let offset = 0; offset < projectIssueCount; offset += 8) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(8, projectIssueCount - offset) }, async (_, index) => {
        const position = offset + index
        const open = position < concurrentTaskCount || position >= projectIssueCount - 10
        const issue = await rpc('todos.create', {
          project_id: project.id,
          todo: {
            title: `Renderer profile issue ${position + 1}`,
            assignee_user_id: localProfileUserId,
            status: open ? 'inbox' : 'completed',
          },
        })
        assert.equal(issue.status, open ? 'inbox' : 'completed')
        return issue.id
      })
    )
    issues.push(...batch)
  }
  await control.command(
    'clickWhenEnabled',
    '[data-testid="workspace-tab-select-pending-interactions"]'
  )
  const page = '[data-testid="runtime-interactions-page"]'
  await control.command('clickWhenEnabled', `${page} [data-testid="interactions-refresh"]`)
  const issueSelector = issueId => {
    const id = `project-issue:local:${project.id}:${issueId}`
    return `${page} [data-testid="interaction-list-item"][data-interaction-id=${JSON.stringify(id)}]`
  }
  const pendingIssueSelector = issueSelector(issues.at(-1))
  await control.command('waitFor', pendingIssueSelector, { timeoutMs })
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-task"]')
  return { projectId: project.id, issues, pendingIssueSelector }
}

export function createDesktopScenario({
  uiTimeoutMs,
  modelResponseTimeoutMs,
  resultDir,
  workspacePath,
  executorHome,
  electronUserDataDirectory,
}) {
  const capture = process.env.WEWORK_RENDERER_PROFILE_CAPTURE === 'true'
  const threadTiming = process.env.WEWORK_RENDERER_PROFILE_THREAD_TIMING === 'true'
  const enforceBudgets = process.env.WEWORK_RENDERER_PROFILE_CHECK === 'true'
  const onlyExecutor = process.env.WEWORK_EXECUTOR_PROFILE_ONLY === 'true'
  const measureProcesses = capture || process.env.WEWORK_RENDERER_PROFILE_PROCESSES === 'true'
  const measureHistory = process.env.WEWORK_RENDERER_PROFILE_HISTORY === 'true'
  const samples = []
  const processSamples = []
  let historyIndex = 0
  let ready = false
  let started = false
  let finished = false
  let start
  let sampleCpu
  let readSingleTaskRendererMetrics
  let singleTaskStartMetrics
  let inputThread
  let markSingleTask
  const warmupModelRequest = Promise.withResolvers()
  const releaseWarmup = Promise.withResolvers()
  const singleModelRequest = Promise.withResolvers()
  const singleStreamCompletion = Promise.withResolvers()
  const concurrentResponses = new Map()
  const startConcurrent = Promise.withResolvers()
  const finishConcurrent = new Map()
  const streaming = new Set()
  const streamMilestones = new Map(
    [
      ...new Set([
        ...foregroundCpuSamplePieces,
        ...pendingGoalUpdatePieces,
        ...pendingScrollPieces,
        ...measuredToolPieces,
      ]),
    ].map(piece => [piece, Promise.withResolvers()])
  )
  let foregroundToolsSent = 0
  let reasoningDeltasSent = 0
  const countReasoningDelta = () => reasoningDeltasSent++
  const measuredBatches = new Map()
  return {
    // The model fixture serves local turns. Seeding it as a Backend starts cloud polling
    // and reconnect timers even though this scenario provides no cloud service.
    appEnvironment: {
      WEWORK_E2E_CLOUD_BACKEND_URL: '',
      VITE_WEWORK_E2E_CLOUD_BACKEND_URL: '',
      WEWORK_E2E_CLOUD_TOKEN: '',
      VITE_WEWORK_E2E_CLOUD_TOKEN: '',
    },
    async prepareApp() {
      const runtimeWork = join(executorHome, 'runtime-work')
      await mkdir(runtimeWork, { recursive: true })
      const tasks = Object.fromEntries(
        Array.from({ length: persistedTaskCount }, (_, index) => {
          const id = `renderer-profile-saved-${index}`
          return [
            id,
            {
              local_task_id: id,
              title: `Saved workbench task ${index + 1}`,
              workspace_path: workspacePath,
              runtime: 'codex',
              archived: false,
              ...(onlyExecutor && index < pluginHistoryTaskCount
                ? {
                    runtime_handle: executorHistoryHandle(id),
                  }
                : {}),
            },
          ]
        })
      )
      await writeFile(join(runtimeWork, 'index.json'), JSON.stringify({ version: 1, tasks }), {
        flag: 'wx',
        mode: 0o600,
      })
    },
    cleanup() {
      startConcurrent.resolve()
      releaseWarmup.resolve()
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/v1/responses', '/responses'].includes(url.pathname))
        return false
      const body = await readRawRequestBody(request)
      if (!ready && !historyIndex && !body.includes(warmupPrompt)) return false
      const modelRequest = JSON.parse(body)
      if (handleModelMaintenanceRequest(modelRequest, response)) return true
      if (body.includes(warmupPrompt)) {
        warmupModelRequest.resolve()
        if (onlyExecutor) await releaseWarmup.promise
        const id = 'wework-profile-warmup'
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          sse([responseCreated(id), assistantMessage(warmupText), responseCompleted(id)])
        )
        return true
      }
      const index =
        body.match(new RegExp(`${concurrentPrompt}(\\d{2})`))?.[1] ??
        body.match(/renderer-profile-command-(\d{2})-/)?.[1]
      if (index && finishConcurrent.has(index) && !streaming.has(index)) {
        const batches = measuredBatches.get(index) ?? 0
        const foregroundTools = index === '01' && foregroundToolsSent < foregroundToolCalls
        if (!foregroundTools) {
          concurrentResponses.set(index, response)
          await startConcurrent.promise
        }
        const measuredTools = measuredToolTasks.has(index) && batches < measuredToolPieces.length
        if (
          !foregroundTools &&
          measuredTools &&
          (!(await streamMilestones.get(measuredToolPieces[batches]).promise) || response.destroyed)
        )
          return true
        if (foregroundTools || measuredTools) {
          const offset = foregroundTools
            ? foregroundToolsSent
            : foregroundToolCalls + batches * measuredToolBatch
          const count = foregroundTools
            ? Math.min(foregroundToolBatch, foregroundToolCalls - offset)
            : measuredToolBatch
          if (foregroundTools) foregroundToolsSent += count
          else measuredBatches.set(index, batches + 1)
          const id = `wework-benchmark-tool-history-${index}-${offset}`
          const hasReasoning = !foregroundTools && measuredReasoningTasks.has(index)
          response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
          response.write(sse([responseCreated(id)]))
          const reasoning = hasReasoning
            ? await emitReasoning(response, id, measuredReasoningPieces, countReasoningDelta)
            : undefined
          if (response.destroyed) return true
          const events = Array.from({ length: count }, (_, toolIndex) =>
            shellCommandResponse(
              modelRequest,
              `renderer-profile-command-${index}-${offset + toolIndex}`,
              profileCommand(offset + toolIndex),
              workspacePath
            )
          ).flatMap((events, index) =>
            events.map(event => ({ ...event, output_index: index + Number(hasReasoning) }))
          )
          const output = events.filter(event => event.type === 'response.output_item.done')
          response.end(
            sse([
              ...events,
              responseCompleted(id, [
                ...(reasoning ? [reasoning] : []),
                ...output.map(event => event.item),
              ]),
            ])
          )
          return true
        }
        streaming.add(index)
        try {
          if (!response.destroyed && index === concurrentClockTask) {
            const id = `wework-benchmark-${index}`
            response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
            response.write(sse([responseCreated(id)]))
            const reasoning = await emitReasoning(response, id, concurrentStreamPieces, piece => {
              countReasoningDelta()
              streamMilestones.get(piece)?.resolve(true)
            })
            if (!response.destroyed) {
              const reply = { ...assistantMessage(suffix, 'final_answer'), output_index: 1 }
              response.end(sse([reply, responseCompleted(id, [reasoning, reply.item])]))
            }
          } else if (!response.destroyed)
            await emitStream(response, `wework-benchmark-${index}`, {
              pieces: batches
                ? concurrentStreamPieces - measuredToolPieces.at(-1)
                : concurrentStreamPieces,
            })
        } finally {
          if (index === concurrentClockTask) {
            for (const milestone of streamMilestones.values()) milestone.resolve(false)
          }
          finishConcurrent.get(index).resolve()
        }
        return true
      }
      if (!ready && body.includes(historyPrompt + historyIndex)) {
        const id = 'wework-profile-history-' + historyIndex
        const content = Array.from(
          { length: 72 },
          (_, index) =>
            `### Record ${index + 1}\n\nSaved result for task ${historyIndex}. This paragraph represents a persisted assistant turn.\n`
        ).join('\n')
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          sse([
            responseCreated(id),
            assistantMessage(`${content}\n${id}`, 'final_answer'),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (!ready || !body.includes(prompt)) return false
      if (started) return false
      started = true
      singleModelRequest.resolve()
      if (markSingleTask) await markSingleTask('single-task-start')
      singleTaskStartMetrics = await readSingleTaskRendererMetrics?.()
      start = await sampleCpu()
      await emitStream(response, 'wework-benchmark-response', {
        beforeCompletion: singleStreamCompletion.promise,
      })
      finished = true
      return true
    },
    async verify(control) {
      const sidebar = '[data-testid="desktop-sidebar"]'
      await control.command('waitFor', sidebar, { timeoutMs: uiTimeoutMs })
      if ((await control.command('getAttribute', sidebar, { value: 'aria-hidden' })) === 'true') {
        await control.command('clickWhenEnabled', '[data-testid="expand-sidebar-button"]', {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      }
      await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]', {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', composer, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('ensureLocalModelCatalogReady', 'body', { timeoutMs: uiTimeoutMs })
      const provider = await control.command(
        'getAttribute',
        pane + ' [data-testid="model-selector-button"]',
        {
          value: 'data-model-provider-id',
        }
      )
      assert.equal(provider, 'wework-e2e', 'The selected model must use the isolated model service')
      await waitForClosedStartupSplash(control, uiTimeoutMs)
      const inventory = await requestExecutor(control, 'runtime.tasks.list', {}, uiTimeoutMs)
      const savedTaskCount = inventory.workspaces
        .flatMap(workspace => workspace.tasks)
        .filter(task => task.taskId.startsWith('renderer-profile-saved-')).length
      assert.equal(savedTaskCount, persistedTaskCount, 'The profile must load the saved tasks')
      const backend = await requestExecutor(control, 'executor.backend.status', {}, uiTimeoutMs)
      assert.equal(
        backend.configured,
        false,
        'The local performance fixture must not configure a Backend'
      )
      if (onlyExecutor) {
        await control.command('fill', composer, { value: warmupPrompt })
        await control.command('clickWhenEnabled', pane + ' [data-testid="send-message-button"]', {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await withTimeout(
          warmupModelRequest.promise,
          modelResponseTimeoutMs,
          'The Executor profile task did not reach the isolated model service'
        )
        try {
          const executorPid = await currentExecutorPid(control)
          assert.ok(executorPid, 'The isolated executor did not report its PID')
          const load = { control, resultDir, executorPid, timeoutMs: uiTimeoutMs }
          const pluginSync = await measureDeferredPluginSync(load)
          const taskList = await measureLargeTaskLists(load)
          assert.equal(
            pluginSync.taskStoreSqliteStatements.total,
            0,
            'Deferred plugin sync must not execute statements on the local Issue store'
          )
          assert.equal(
            taskList.taskStoreSqliteStatements.total,
            0,
            'The ordinary task inventory must not execute statements on the local Issue store'
          )
          assert.equal(pluginSync.taskStoreSqliteStatements.vmSteps, 0)
          assert.equal(taskList.taskStoreSqliteStatements.vmSteps, 0)
          assert.ok(
            pluginSync.cpuMs < pluginSyncExecutorCpuBudgetMs,
            `Executor deferred plugin sync exceeded CPU budget: ${pluginSync.cpuMs} ms (limit ${pluginSyncExecutorCpuBudgetMs} ms)`
          )
          assert.ok(
            taskList.cpuMs < taskListExecutorCpuBudgetMs,
            `Executor large task lists exceeded CPU budget: ${taskList.cpuMs} ms (limit ${taskListExecutorCpuBudgetMs} ms)`
          )
        } finally {
          releaseWarmup.resolve()
        }
        await waitForWorkbenchDebugState(
          control,
          ({ taskId, isBusy }) => taskId && isBusy === false,
          'The Executor profile task did not settle',
          modelResponseTimeoutMs,
          'pane-activity'
        )
        return
      }
      await control.command('focusMainWindow', 'body')
      await waitForWindowState(
        control,
        state => state.visible && state.focused && !state.minimized,
        'The renderer profile requires a visible, focused native window before warmup',
        uiTimeoutMs
      )
      const textTimeoutMs = uiTimeoutMs + concurrentStreamPieces * streamIntervalMs
      const client = await createDevtoolsClient(resultDir, textTimeoutMs + 5000)
      const targets = await client({ action: 'targets' })
      const pids = [...new Set(targets.map(target => target.pid).filter(pid => pid > 0))]
      assert.ok(pids.length > 0, 'No isolated renderer process was found')
      const rendererTarget = targets.find(
        entry =>
          entry.type === 'window' &&
          !entry.url.startsWith('devtools:') &&
          !entry.url.includes('startup-splash')
      )
      const target = rendererTarget?.id
      assert.ok(target, 'The isolated main renderer was not found')
      const rendererOrigin = new URL(rendererTarget.url).origin
      const evaluate = async expression => {
        const { result, exceptionDetails } = await client({
          action: 'command',
          target,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        })
        assert.ok(!exceptionDetails, result.description ?? 'Renderer evaluation failed')
        return result.value
      }
      const mark = phase =>
        (capture ||
          (enforceBudgets &&
            /^(idle|single-task|concurrent-conversation|concurrent-pending)-/.test(phase))) &&
        evaluate(`{
          performance.mark(${JSON.stringify(`wework-profile:${phase}`)});
          globalThis[Symbol.for('wework:component-render-diagnostics')]?.phase(${JSON.stringify(phase)});
        }`)
      const windowState = async () => {
        const [renderer, nativeJson] = await Promise.all([
          evaluate(`(async () => ({
            activity: await window.weworkElectronLifecycle.getWorkbenchActivity(),
            visibility: document.visibilityState,
            focused: document.hasFocus(),
          }))()`),
          control.command('getNativeWindowState', 'body'),
        ])
        const native = JSON.parse(nativeJson)
        return {
          ...renderer,
          native: {
            visible: native.visible,
            focused: native.focused,
            minimized: native.minimized,
          },
        }
      }
      const sampleHeap = async phase => {
        const { usedSize } = await client({
          action: 'command',
          target,
          method: 'Runtime.getHeapUsage',
        })
        assert.ok(Number.isFinite(usedSize), 'The renderer did not report its used JS heap')
        samples.push({ phase, at: Date.now(), usedSize })
      }
      const reportPath = join(
        resultDir,
        threadTiming ? 'renderer-performance-timing.json' : 'renderer-performance.json'
      )
      let idleCpuWindow
      let idleCaretComparison
      const concurrentCpuSamples = { foreground: [], pending: [] }
      let componentRenderCaptureStarted = false
      let idleAnimations = null
      const startRenderCapture = async () => {
        await control.command('startComponentRenderDiagnosticCapture', 'body')
        componentRenderCaptureStarted = true
      }
      const stopRenderCapture = async () => {
        const componentRenderDiagnostics = componentRenderCaptureStarted
          ? await evaluate(
              "globalThis[Symbol.for('wework:component-render-diagnostics')]?.stop() ?? null"
            )
          : null
        componentRenderCaptureStarted = false
        return componentRenderDiagnostics
      }
      const finishRecording = async () => {
        const componentRenderDiagnostics = await stopRenderCapture()
        const idleIpcMethods =
          capture && threadTiming && idleCpuWindow
            ? await readIdleIpcMethods(join(resultDir, 'executor.log'), {
                startAtUnixMs: idleCpuWindow.start.atUnixMs,
                endAtUnixMs: idleCpuWindow.end.atUnixMs,
              })
            : null
        const report = threadTiming
          ? await stopRendererThreadTiming(
              client,
              resultDir,
              target,
              reportPath,
              pids,
              idleCpuWindow,
              undefined,
              rendererTarget.url,
              concurrentCpuSamples,
              {
                componentRenderDiagnostics,
                allocations: allocationSampling?.result ?? null,
                idleAnimations,
                idleIpcMethods,
                includeDomEventTypes: capture && threadTiming,
                idleCaretComparison,
              }
            )
          : await stopPerformanceRecording(client, resultDir, target, reportPath)
        if (threadTiming) {
          try {
            const inventory = await archiveRendererAssets(report, {
              appBinary: process.env.WEWORK_E2E_APP_BIN,
              userDataDirectory: electronUserDataDirectory,
              directory: resultDir,
            })
            console.log('[renderer-profile] Packaged asset archive:', JSON.stringify(inventory))
          } catch (error) {
            await writeDiagnosticFile(join(resultDir, 'renderer-assets/manifest.json'), {
              schemaVersion: 1,
              complete: false,
              errorCode: error.code ?? 'archive_failed',
            })
            console.warn('[renderer-profile] Packaged asset archive failed:', {
              code: error.code ?? 'archive_failed',
            })
          }
        }
        return report
      }
      const sampleProcesses = async phase => {
        const snapshot = JSON.parse(await control.command('getOwnedProcessSnapshot', 'body'))
        processSamples.push({
          phase,
          at: snapshot.capturedAt,
          system: {
            availableParallelism: availableParallelism(),
            freeMemoryBytes: freemem(),
            loadAverage: loadavg(),
          },
          incomplete: Boolean(snapshot.collectingSystemProcesses),
          degradation: snapshot.degraded?.map(entry => entry.code) ?? [],
          processes: snapshot.processes.map(process => ({
            pid: process.pid,
            parentPid: process.parentPid,
            kind: process.kind,
            source: process.source,
            owner: process.owner?.key ?? null,
            cpuPercent: process.cpuPercent,
            memoryBytes: process.memoryBytes,
            idleWakeupsPerSecond: process.idleWakeupsPerSecond,
          })),
        })
      }
      let recording = false
      const command = (method, params) => client({ action: 'command', target, method, params })
      const readRendererMetrics = enforceBudgets
        ? () => readRendererCpuDiagnostics(command)
        : undefined
      const createPhaseTrace = phase =>
        enforceBudgets
          ? createRendererPhaseTrace({
              client,
              command,
              target,
              pids,
              formatTrace: formatRendererThreadTiming,
              phase,
              rendererOrigin,
            })
          : undefined
      const idleGcTrace = createPhaseTrace('idle')
      const singleTaskTrace = createPhaseTrace('single-task')
      const concurrentTrace = !capture ? createPhaseTrace('concurrent') : undefined
      const concurrentClock = concurrentTrace ? createConcurrentMarkerClock(mark) : undefined
      const markConcurrent = concurrentClock?.mark ?? mark
      const allocationSampling =
        capture && threadTiming
          ? createRendererAllocationSampling(command, rendererOrigin)
          : undefined
      let probingTurnUpdates = false
      let performanceMetricsEnabled = false
      let verificationFailed = false
      let reportWritten = false
      let rendererNativeSample
      let concurrentNativeSamples = []
      try {
        // Bundled plugin synchronization can restart the shared app-server during warmup.
        const readCatalogActivity = () => evaluate(`(${readRendererCatalogActivity.toString()})()`)
        const startupMaintenance = await waitForBundledStartup(control, readCatalogActivity)
        if (measureHistory) {
          const taskIds = new Set()
          while (taskIds.size < historyTaskCount) {
            historyIndex = taskIds.size + 1
            await control.command('fill', composer, { value: historyPrompt + historyIndex })
            await control.command('press', composer, { key: 'Enter' })
            await observeText(
              client,
              target,
              'wework-profile-history-' + historyIndex,
              textTimeoutMs
            )
            const snapshot = await waitForWorkbenchDebugState(
              control,
              ({ taskId, isBusy }) => taskId && !taskIds.has(taskId) && isBusy === false,
              `Historical task ${historyIndex} did not settle`,
              textTimeoutMs,
              'pane-activity'
            )
            taskIds.add(snapshot.taskId)
            await sampleHeap('history')
            await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]', {
              visible: true,
              timeoutMs: uiTimeoutMs,
            })
            await control.command('waitFor', composer, { visible: true, timeoutMs: uiTimeoutMs })
          }
        }
        const executorLog = join(resultDir, 'executor.log')
        const warmupOffset = (await readFile(executorLog, 'utf8')).length
        await control.command('fill', composer, { value: warmupPrompt })
        await control.command('press', composer, { key: 'Enter' })
        await withTimeout(
          warmupModelRequest.promise,
          modelResponseTimeoutMs,
          'The renderer warmup task did not reach the isolated model service'
        )
        await observeText(client, target, warmupText, uiTimeoutMs)
        await waitForWorkbenchDebugState(
          control,
          ({ isBusy }) => isBusy === false,
          'The renderer warmup turn did not settle',
          textTimeoutMs,
          'pane-activity'
        )
        // Reply prediction continues after the task stops counting as running.
        await waitForLogPattern(
          executorLog,
          /request finished .*method=runtime\.text\.predict_reply .*ok=true/,
          { fromOffset: warmupOffset, timeoutMs: modelResponseTimeoutMs }
        )
        await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]', {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', composer, { visible: true, timeoutMs: uiTimeoutMs })
        const running = await requestExecutor(
          control,
          'runtime.tasks.running_count',
          {},
          uiTimeoutMs
        )
        assert.equal(running.runningCount, 0, 'The idle profile requires zero running tasks')
        const before = await windowState()
        assert.ok(
          isForegroundPresentation(before),
          `Measure the native foreground presentation path: ${JSON.stringify(before)}`
        )
        if (capture) {
          if (threadTiming) await startRenderCapture()
          await startPerformanceRecording(client, resultDir, target, {
            samplingIntervalUs: threadTiming ? 2000 : 100,
          })
          recording = true
          if (threadTiming) markSingleTask = mark
        }
        // Read same-run CDP counters outside the process CPU measurement windows.
        if (enforceBudgets) {
          await command('Performance.enable', { timeDomain: 'timeTicks' })
          performanceMetricsEnabled = true
        }
        const executorPid = await currentExecutorPid(control)
        assert.ok(executorPid, 'The isolated executor did not report its PID')
        sampleCpu = () => cpuSnapshot(pids, executorPid)
        const prepareRendererHeap = async () => {
          await command('HeapProfiler.collectGarbage')
          await evaluate(
            'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
          )
        }
        const readAnimations = () =>
          evaluate(`(${readRendererAnimations.toString()})()`).catch(() => ({ unavailable: true }))
        if (capture && threadTiming)
          idleAnimations = { before: await readAnimations(), after: null }
        await idleGcTrace?.start()
        let idleStart
        let idleStartMetrics
        let idleEnd
        let idleEndMetrics
        try {
          // Finish trace setup before collecting warmup garbage. Its variable startup cost
          // otherwise shifts the idle window into V8's delayed memory-reduction cycle.
          await prepareRendererHeap()
          idleStartMetrics = await readRendererMetrics?.()
          await mark('idle-start')
          idleStart = await sampleCpu()
          for (let i = 0; i < idleSamples; i++) {
            await sampleHeap('idle')
            await delay(sampleIntervalMs)
          }
          idleEnd = await sampleCpu()
          idleCpuWindow = { start: idleStart, end: idleEnd }
          await mark('idle-end')
          idleEndMetrics = await readRendererMetrics?.()
          if ((capture && threadTiming) || enforceBudgets) {
            idleAnimations ??= { before: null, after: null }
            idleAnimations.after = await readAnimations()
          }
        } finally {
          await idleGcTrace?.stop()
          await idleGcTrace?.cleanup()
        }
        // Inspect compositor activity after the CPU samples and phase trace have ended.
        const idlePresentation = enforceBudgets
          ? await evaluate(`(() => {
            const animations = document.getAnimations().filter(
              animation => animation.pending || animation.playState === 'running'
            );
            const focused = document.activeElement;
            return {
              atUnixMs: Date.now(),
              focusTag: focused?.localName ?? null,
              editableFocused: focused?.isContentEditable ?? false,
              activeAnimationCount: animations.length,
              animations: animations.slice(0, 32).map(animation => {
                const effect = animation.effect;
                const target = effect?.target;
                const timing = effect?.getComputedTiming();
                return {
                  name: animation.animationName ?? animation.transitionProperty ?? null,
                  tag: target?.localName ?? null,
                  pseudoElement: effect?.pseudoElement ?? null,
                  hasVisibleBox: target?.checkVisibility() ?? false,
                  durationMs: typeof timing?.duration === 'number' ? timing.duration : null,
                  infinite: timing?.iterations === Infinity,
                };
              }),
            };
          })()`).catch(error => ({ unavailable: true, error: error.name }))
          : undefined
        const idleMaintenanceEnd = await readStartupMaintenance(control, readCatalogActivity)
        let idleFailureSamples
        if (
          enforceBudgets &&
          (cpuPercent(idleStart, idleEnd) >= limits.idleCpuPercent ||
            cpuPercent(idleStart, idleEnd, 'executorSeconds') >= limits.executorIdleCpuPercent)
        ) {
          // Capture the same idle presentation after the measured window.
          // Diagnostic samples never change the recorded budget result.
          const startedAtUnixMs = Date.now()
          const nativeSamples = [
            sampleNativeProcess(rendererTarget.pid, 1, resultDir, 'renderer-idle-exceeded'),
            sampleNativeProcess(executorPid, 1, resultDir, 'executor-idle-exceeded'),
          ]
          try {
            const [renderer, executor] = await withTimeout(
              Promise.all(nativeSamples.map(sample => sample.completed)),
              5000,
              'Idle failure native sampling did not complete'
            )
            idleFailureSamples = {
              startedAtUnixMs,
              completedAtUnixMs: Date.now(),
              renderer,
              executor,
            }
          } catch (error) {
            nativeSamples.forEach(sample => sample.cancel('SIGKILL'))
            await Promise.all(nativeSamples.map(sample => sample.completed))
            idleFailureSamples = { startedAtUnixMs, unavailable: true, error: error.name }
          }
        }
        if (threadTiming && !enforceBudgets) {
          // This comparison runs in the post-failure capture with the composer still focused.
          try {
            const paused = await evaluate(`(async () => {
            const key = Symbol.for('wework:profile-paused-carets');
            const animations = document.getAnimations().filter(
              animation =>
                animation.animationName === 'local-skill-caret-blink' &&
                animation.effect?.target?.classList.contains('composer-empty-caret') &&
                animation.playState === 'running'
            );
            globalThis[key] = animations;
            for (const animation of animations) animation.pause();
            await Promise.all(animations.map(animation => animation.ready));
            return animations.length;
          })()`)
            if (paused > 0) {
              const start = await sampleCpu()
              for (let index = 0; index < idleSamples; index++) {
                await sampleHeap('idle-caret-paused')
                await delay(sampleIntervalMs)
              }
              const end = await sampleCpu()
              idleCaretComparison = {
                paused,
                baselineCpuPercent: cpuPercent(idleStart, idleEnd),
                pausedCpuPercent: cpuPercent(start, end),
                pausedWindow: { start, end },
              }
            }
          } catch (error) {
            idleCaretComparison = { unavailable: true, error: error.name }
          } finally {
            await evaluate(`(() => {
              const key = Symbol.for('wework:profile-paused-carets');
              for (const animation of globalThis[key] ?? []) animation.play();
              delete globalThis[key];
            })()`).catch(error => {
              idleCaretComparison = { unavailable: true, restoreError: error.name }
            })
          }
        }
        if (measureProcesses) await sampleProcesses('idle')
        const inputCpuHeadroom = enforceBudgets ? await waitForInputCpuHeadroom() : undefined
        if (capture && threadTiming) {
          rendererNativeSample = sampleNativeProcess(
            rendererTarget.pid,
            25,
            resultDir,
            'renderer-single'
          )
          if (!(await rendererNativeSample.ready))
            console.warn('[renderer-profile] Renderer native sample was not ready')
        }
        assert.ok(
          await evaluate("PerformanceObserver.supportedEntryTypes.includes('longtask')"),
          'The renderer does not support long-task timing'
        )
        await evaluate(`(${installTurnUpdateProbe.toString()})()`)
        probingTurnUpdates = true
        if (enforceBudgets) {
          const { metrics } = await command('Performance.getMetrics')
          const navigationStart = metrics.find(metric => metric.name === 'NavigationStart')?.value
          assert.ok(
            Number.isFinite(navigationStart),
            'The renderer did not report its navigation clock'
          )
          readSingleTaskRendererMetrics = readRendererMetrics
          markSingleTask = mark
          // Use the existing phase markers without enabling the sampling profiler.
          if (!capture) await startRenderCapture()
          // Isolate the turn from the preceding idle profile's delayed V8 collection.
          // Finish setup before tracing input, delivery and settlement, including all in-turn GC.
          await prepareRendererHeap()
        }
        await singleTaskTrace?.start()
        if (enforceBudgets) {
          inputThread = sampleInputThread(rendererTarget.pid, idleGcTrace.result)
          await mark('single-task-input')
        }

        const controller = new AbortController()
        const collect = async () => {
          try {
            while (!controller.signal.aborted) {
              await delay(sampleIntervalMs, undefined, { signal: controller.signal })
              await sampleHeap('running')
              if (
                measureProcesses &&
                start &&
                performance.now() - start.time >= 6000 &&
                processSamples.length === 1
              )
                await sampleProcesses('running')
            }
          } catch (error) {
            if (error.name !== 'AbortError') throw error
          }
        }
        const interact = async () => {
          try {
            ready = true
            await control.command('fill', composer, { value: prompt })
            await control.command('press', composer, { key: 'Enter' })
            await withTimeout(
              singleModelRequest.promise,
              modelResponseTimeoutMs,
              'The single-task renderer profile did not reach the isolated model service'
            )
            await observeText(client, target, prefix, uiTimeoutMs)
            inputThread?.stop?.()
            assert.ok(!finished, 'The first response text must appear while streaming')
            await observeText(client, target, suffix, textTimeoutMs)
            // Keep terminal processing outside the streaming CPU window. The
            // turn-update probe stays active through the subsequent settlement.
            const end = await sampleCpu()
            controller.abort()
            if (markSingleTask) await markSingleTask('single-task-end')
            const endMetrics = await readSingleTaskRendererMetrics?.()
            return { end, endMetrics }
          } finally {
            singleStreamCompletion.resolve()
            controller.abort()
          }
        }
        const [interaction, sampling] = await Promise.allSettled([interact(), collect()])
        if (interaction.status === 'rejected') throw interaction.reason
        if (sampling.status === 'rejected') throw sampling.reason
        const { end, endMetrics } = interaction.value
        assert.ok(start, 'The isolated model stream did not start')
        await waitForBottom(control, 'The streamed conversation', uiTimeoutMs)
        const { taskId } = await waitForWorkbenchDebugState(
          control,
          ({ taskId, isBusy }) => taskId && isBusy === false,
          'The profiled turn did not settle in the workbench',
          uiTimeoutMs,
          'pane-activity'
        )
        assert.ok(
          await evaluate(
            `window.__weworkProfileTurnUpdates.waitForSettled(${JSON.stringify(taskId)}, ${uiTimeoutMs})`
          ),
          'The profiled task did not receive a settled runtime.turn.updated snapshot'
        )
        const turnUpdates = await evaluate(
          `window.__weworkProfileTurnUpdates.stop(${JSON.stringify(taskId)})`
        )
        probingTurnUpdates = false
        await singleTaskTrace?.stop()
        await singleTaskTrace?.cleanup()
        const singleTaskRenders =
          enforceBudgets && !capture
            ? (await stopRenderCapture())?.phases.find(item => item.phase === 'single-task')
            : undefined
        assert.ok(
          turnUpdates.some(update => update.status === 'started'),
          'The profiled task did not receive a started runtime.turn.updated snapshot'
        )
        await sampleHeap('settled')
        if (measureProcesses) await sampleProcesses('settled')
        // Native stack samples are separate from the process CPU budget checks.
        const nativePhaseSampling =
          capture && threadTiming
            ? {
                async start(phase) {
                  const duration = phase === 'foreground' ? 30 : 18
                  concurrentNativeSamples = [
                    sampleNativeProcess(
                      rendererTarget.pid,
                      duration,
                      resultDir,
                      `renderer-${phase}`
                    ),
                  ]
                  if (phase === 'pending') {
                    concurrentNativeSamples.push(
                      sampleNativeProcess(executorPid, duration, resultDir, 'executor-pending')
                    )
                  }
                  const ready = await Promise.all(
                    concurrentNativeSamples.map(sample => sample.ready)
                  )
                  if (ready.includes(false))
                    console.warn('[renderer-profile] Native phase sampling was not ready:', phase)
                },
                async stop() {
                  await Promise.all(concurrentNativeSamples.map(sample => sample.stop()))
                  concurrentNativeSamples = []
                },
              }
            : undefined
        const {
          boundRefresh,
          foregroundWindow,
          foregroundRendererMetrics,
          pendingRendererMetrics,
        } = await measureConcurrentTasks({
          control,
          workspacePath,
          executorHome,
          executorLog,
          uiTimeoutMs,
          modelResponseTimeoutMs,
          observeForegroundText: text => observeText(client, target, text, textTimeoutMs),
          mark: allocationSampling
            ? async phase => {
                await markConcurrent(phase)
                await allocationSampling.mark(phase)
              }
            : markConcurrent,
          windowState,
          readRendererMetrics,
          sampleCpu,
          concurrentCpuSamples,
          concurrentResponses,
          getForegroundToolsSent: () => foregroundToolsSent,
          startConcurrent,
          finishConcurrent,
          streamMilestones,
          nativePhaseSampling,
          concurrentTrace,
        })
        await sampleHeap('ten-tasks')
        const measuredToolsSent = [...measuredBatches.values()].reduce(
          (sum, count) => sum + count * measuredToolBatch,
          0
        )
        assert.equal(
          measuredToolsSent,
          measuredToolTasks.size * measuredToolPieces.length * measuredToolBatch
        )
        assert.equal(
          reasoningDeltasSent,
          concurrentStreamPieces +
            measuredReasoningTasks.size * measuredToolPieces.length * measuredReasoningPieces
        )
        const concurrentCpuPercent = concurrentPercent(concurrentCpuSamples)
        const executorConcurrentCpuPercent = concurrentPercent(
          concurrentCpuSamples,
          'executorSeconds'
        )
        const measurements = {
          idleCpuPercent: cpuPercent(idleStart, idleEnd),
          singleTaskCpuPercent: cpuPercent(start, end),
          tenTaskCpuPercent: Math.max(...Object.values(concurrentCpuPercent)),
          boundRefreshTaskStoreSqliteStatements: Math.max(
            ...boundRefresh.refreshes.map(refresh => refresh.taskStoreSqliteStatements)
          ),
          boundRefreshTaskStoreSqliteVmSteps: Math.max(
            ...boundRefresh.refreshes.map(refresh => refresh.taskStoreSqliteVmSteps)
          ),
          executorIdleCpuPercent: cpuPercent(idleStart, idleEnd, 'executorSeconds'),
          executorSingleTaskCpuPercent: cpuPercent(start, end, 'executorSeconds'),
          executorTenTaskCpuPercent: Math.max(...Object.values(executorConcurrentCpuPercent)),
          maxTurnUpdateLongTaskMs: Math.max(...turnUpdates.map(update => update.longTaskMs)),
          peakObservedJsHeapBytes: Math.max(...samples.map(sample => sample.usedSize)),
        }
        const after = await windowState()
        const validPresentation = [
          before,
          after,
          foregroundWindow.before,
          foregroundWindow.after,
        ].every(isForegroundPresentation)
        const exceededLimits = Object.entries(limits)
          .filter(([metric, limit]) =>
            metric === 'boundRefreshTaskStoreSqliteStatements' ||
            metric === 'boundRefreshTaskStoreSqliteVmSteps'
              ? !(measurements[metric] <= limit)
              : !(measurements[metric] < limit)
          )
          .map(([metric, limit]) => ({ metric, measured: measurements[metric], limit }))
        const report = {
          measurements,
          startupMaintenance,
          idleMaintenanceEnd,
          boundRefresh,
          idleWindow: {
            start: { ...idleStart, ...idleStartMetrics },
            end: { ...idleEnd, ...idleEndMetrics },
            gcTrace: idleGcTrace?.result,
            animations: idleAnimations,
            presentation: idlePresentation,
            failureSamples: idleFailureSamples,
          },
          singleTaskWindow: {
            inputCpuHeadroom,
            start: { ...start, ...singleTaskStartMetrics },
            end: { ...end, ...endMetrics },
            trace: singleTaskTrace?.result,
            componentRenders: singleTaskRenders,
            inputThread: await inputThread?.completed,
          },
          concurrentCpuPercent,
          executorConcurrentCpuPercent,
          concurrentCpuSamples,
          concurrentTrace: concurrentTrace?.result,
          concurrentCpuWindows: concurrentTrace
            ? summarizeConcurrentCpuTrace(
                concurrentTrace.result,
                concurrentClock.bounds,
                concurrentCpuSamples
              )
            : undefined,
          foregroundRendererMetrics,
          pendingRendererMetrics,
          pendingRendererTrace: concurrentTrace?.result && {
            concurrentPendingWindowUs:
              concurrentTrace.result.phases?.['concurrent-pending']?.window,
            threadCpu: concurrentTrace.result.phases?.['concurrent-pending']?.threadCpu,
            complete: concurrentTrace.result.complete,
            unavailable: concurrentTrace.result.unavailable,
            stage: concurrentTrace.result.stage,
            reason: concurrentTrace.result.reason,
            traceDataLoss: concurrentTrace.result.traceDataLoss,
            lostEvents: concurrentTrace.result.lostEvents,
            retention: concurrentTrace.result.retention,
            metadataSource: 'concurrentTrace',
            eventsSource: 'concurrentTrace.traceEvents',
          },
          turnUpdates,
          heapSamples: samples,
          processSamples,
          historicalTasks: measureHistory ? historyTaskCount : 0,
          savedTaskCount,
          projectIssueCount,
          foregroundToolsSent,
          measuredToolsSent,
          reasoningDeltasSent,
          rendererPids: pids,
          executorPid,
          window: { before, after, foregroundConversation: foregroundWindow },
          validPresentation,
          capture,
          limits,
          withinLimits: capture ? null : validPresentation && exceededLimits.length === 0,
        }
        if (measurements.maxTurnUpdateLongTaskMs >= limits.maxTurnUpdateLongTaskMs) {
          const runtimeLog = await readFile(
            join(resultDir, 'electron-user-data', 'logs', 'runtime-launch.log'),
            'utf8'
          ).catch(() => '')
          report.turnDeliveryTimings = readTurnDeliveryTimings(runtimeLog, turnUpdates)
          // A slow first delivery can precede the streaming CPU window entirely.
          const stalls = singleTaskTrace?.result?.turnStalls ?? []
          const hotspots = stalls
            .filter(stall => stall.bundle)
            .map(({ taskStartUs, bundle, line, column }) => ({ taskStartUs, bundle, line, column }))
          if (hotspots.length) {
            report.turnStallSources = await resolveSingleTaskTraceSources(
              { hotspots },
              rendererOrigin
            ).catch(error => {
              console.warn('[renderer-profile] Turn source mapping unavailable:', error.name)
              return []
            })
          }
          for (const update of turnUpdates) {
            if (update.longTaskMs < limits.maxTurnUpdateLongTaskMs) continue
            const { sequence, observedAt, probeEndedAt, afterDeliveryAt } = update
            console.warn('[renderer-profile] Slow turn phases', {
              sequence,
              beforeProbeMs: observedAt - update.longTaskStartMs,
              probeMs: probeEndedAt - observedAt,
              toMicrotaskMs: afterDeliveryAt - probeEndedAt,
              longTaskMs: update.longTaskMs,
            })
          }
          // Surface wall time and thread CPU together without changing the wall-time gate.
          for (const { status, task, timing } of singleTaskTrace?.result?.turnTasks ?? []) {
            if (!task || task.dur < limits.maxTurnUpdateLongTaskMs * 1000) continue
            const stall = singleTaskTrace.result.turnStalls?.find(
              row => row.taskStartUs === task.ts
            )
            console.warn('[renderer-profile] Long turn update', {
              status,
              ...timing,
              inputScheduling: summarizeInputScheduling(report.singleTaskWindow.inputThread, task),
              longestBefore: stall?.longestBefore,
              longestAfter: stall?.longestAfter,
              longestGc: stall?.longestGc,
            })
          }
        }
        const idleCpuExceeded = measurements.idleCpuPercent >= limits.idleCpuPercent
        const singleCpuExceeded = measurements.singleTaskCpuPercent >= limits.singleTaskCpuPercent
        const concurrentCpuExceeded = measurements.tenTaskCpuPercent >= limits.tenTaskCpuPercent
        const diagnoseCpu =
          enforceBudgets && (idleCpuExceeded || singleCpuExceeded || concurrentCpuExceeded)
        if (diagnoseCpu) {
          const log = await readFile(
            join(resultDir, 'electron-user-data', 'logs', 'runtime-launch.log'),
            'utf8'
          ).catch(() => '')
          if (idleCpuExceeded) {
            report.idleLongFrames = await resolveRendererLongFrames(log, rendererOrigin, [
              idleStart,
              idleEnd,
            ]).catch(() => [])
          }
          if (singleCpuExceeded) {
            if (singleTaskTrace?.result) {
              report.singleTaskHotspots = await resolveSingleTaskTraceSources(
                singleTaskTrace.result,
                rendererOrigin
              ).catch(() => [])
            }
            report.singleTaskLongFrames = await resolveRendererLongFrames(log, rendererOrigin, [
              start,
              end,
            ]).catch(() => [])
          }
          if (concurrentCpuExceeded) {
            const windows = Object.entries(concurrentCpuSamples)
              .map(([phase, samples]) => [phase, peakTenSecondCpuWindow(samples)])
              .filter(([, window]) => window.percent >= limits.tenTaskCpuPercent)
            report.concurrentLongFrames = Object.fromEntries(
              await Promise.all(
                windows.map(async ([phase, { start, end }]) => [
                  phase,
                  await resolveRendererLongFrames(log, rendererOrigin, [start, end]).catch(
                    () => []
                  ),
                ])
              )
            )
          }
        }
        await writeDiagnosticFile(join(resultDir, 'renderer-threshold-measurements.json'), report)
        reportWritten = true
        if (diagnoseCpu) {
          try {
            await archiveRendererAssets(report, {
              appBinary: process.env.WEWORK_E2E_APP_BIN,
              userDataDirectory: electronUserDataDirectory,
              directory: resultDir,
            })
          } catch (error) {
            console.warn('[renderer-profile] Renderer asset archive unavailable:', error.name)
          }
        }
        console.log('[renderer-profile]', JSON.stringify(measurements))
        assert.ok(validPresentation, 'The presentation path changed during the run')
        if (recording) {
          recording = false
          await finishRecording()
        }
        if (enforceBudgets) {
          assert.ok(
            report.withinLimits,
            `Performance budget exceeded: ${JSON.stringify(exceededLimits)}; see renderer-threshold-measurements.json`
          )
        }
      } catch (error) {
        verificationFailed = true
        throw error
      } finally {
        inputThread?.stop?.()
        const concurrentNativeCompletion = Promise.all(
          concurrentNativeSamples.map(sample => sample.stop())
        )
        try {
          await idleGcTrace?.stop()
          await idleGcTrace?.cleanup()
          await singleTaskTrace?.stop()
          await singleTaskTrace?.cleanup()
          await concurrentTrace?.stop()
          await concurrentTrace?.cleanup()
          if (enforceBudgets && verificationFailed && !reportWritten) {
            await writeDiagnosticFile(join(resultDir, 'renderer-threshold-measurements.json'), {
              incomplete: true,
              // Preserve completed CPU counters when a later workload fails.
              idleCpuWindow,
              idleTrace: idleGcTrace?.result,
              singleTaskTrace: singleTaskTrace?.result,
              inputThread: await inputThread?.completed,
              concurrentTrace: concurrentTrace?.result,
              concurrentCpuSamples,
            }).catch(error =>
              console.warn('[renderer-profile] Partial performance report unavailable:', error.name)
            )
          }
          await allocationSampling?.cleanup()
          if (performanceMetricsEnabled) {
            try {
              await command('Performance.disable')
            } catch (error) {
              if (!verificationFailed) throw error
              console.warn('[renderer-profile] Performance metrics cleanup failed:', error)
            }
          }
        } finally {
          try {
            if (probingTurnUpdates) await evaluate('window.__weworkProfileTurnUpdates?.stop()')
          } finally {
            try {
              if (recording) await finishRecording()
            } finally {
              try {
                if (componentRenderCaptureStarted) await stopRenderCapture()
              } finally {
                try {
                  rendererNativeSample?.cancel()
                  await Promise.all([rendererNativeSample?.completed, concurrentNativeCompletion])
                } finally {
                  await client({ action: 'detach', target })
                }
              }
            }
          }
        }
      }
    },
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help')) {
    console.log(
      'Usage: pnpm --filter wework profile:renderer [--capture [--thread-timing] | --check [--executor-only]] [--history] [--processes] (macOS)'
    )
    return
  }
  assert.equal(process.platform, 'darwin', 'Renderer CPU counters require macOS')
  assert.ok(
    new Set(args).size === args.length &&
      args.every(arg =>
        [
          '--capture',
          '--check',
          '--thread-timing',
          '--history',
          '--processes',
          '--executor-only',
        ].includes(arg)
      ) &&
      !(args.includes('--capture') && args.includes('--check')) &&
      (!args.includes('--thread-timing') || args.includes('--capture')) &&
      (!args.includes('--executor-only') || args.includes('--check')),
    'Use --capture or --check, with optional --history and --processes. --thread-timing requires --capture'
  )
  const contents = fileURLToPath(
    new URL(
      `../electron/release/WeWork-darwin-${process.arch}/WeWork.app/Contents/`,
      import.meta.url
    )
  )
  const app = process.env.WEWORK_E2E_APP_BIN ?? join(contents, 'MacOS', 'WeWork')
  const executor =
    process.env.WEWORK_E2E_EXECUTOR_BIN ?? join(contents, 'Resources/bin/wegent-executor')
  for (const path of [app, executor]) {
    await access(path).catch(error => {
      throw new Error(`Build the verification bundle or provide the binary: ${path}`, {
        cause: error,
      })
    })
  }
  const runner = fileURLToPath(new URL('../e2e/desktop/task-flow.e2e.mjs', import.meta.url))
  const child = spawn(process.execPath, [runner, '--segment', 'streaming-conversation-switching'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      WEWORK_PROFILE_CPU_SAMPLER: await buildCpuSampler(),
      WEWORK_E2E_APP_BIN: app,
      WEWORK_E2E_EXECUTOR_BIN: executor,
      WEWORK_E2E_DESKTOP_SCENARIO_ONLY: 'true',
      WEWORK_E2E_BACKGROUND_WINDOW: args.includes('--executor-only') ? '1' : '0',
      WEWORK_E2E_DESKTOP_SCENARIO_MODULE: import.meta.url,
      WEWORK_RENDERER_PROFILE_CAPTURE: String(args.includes('--capture')),
      WEWORK_RENDERER_PROFILE_THREAD_TIMING: String(args.includes('--thread-timing')),
      WEWORK_PROFILE_BOUND_TASK_REFRESH: '1',
      WEWORK_PROFILE_TASK_STORE_SQLITE: '1',
      WEWORK_RENDERER_PROFILE_CHECK: String(args.includes('--check')),
      WEWORK_EXECUTOR_PROFILE_ONLY: String(args.includes('--executor-only')),
      WEWORK_RENDERER_PROFILE_HISTORY: String(args.includes('--history')),
      WEWORK_RENDERER_PROFILE_PROCESSES: String(args.includes('--processes')),
    },
  })
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 1))
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main()
