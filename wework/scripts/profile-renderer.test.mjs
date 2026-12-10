// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  formatRendererThreadTiming,
  isForegroundPresentation,
  installTurnUpdateProbe,
  readTurnDeliveryTimings,
  stopRendererThreadTiming,
  summarizeRendererFunctions,
} from './profile-renderer.mjs'
import { concurrentPercent, parseCpuCounters, peakTenSecondCpu } from './profile-renderer-cpu.mjs'
import { createRendererPhaseTrace } from './renderer-idle-gc-trace.mjs'
import { sanitizeRendererAllocations } from './renderer-allocation-sampling.mjs'
import {
  archiveRendererAssets,
  createSingleTaskCpuProfiling,
  readRendererCatalogActivity,
  resolveRendererLongFrames,
  summarizeRendererPhaseTrace,
} from './renderer-profile-diagnostics.mjs'

test.each(['completed', 'interrupted', 'lost-start-ack', 'lost-stop-ack', 'unconfirmed-shutdown'])(
  'releases single CPU profiling and preserves the %s capture outcome',
  async outcome => {
    let enabled = false
    let recording = false
    let profilesCollected = 0
    const profile = {
      startTime: 100,
      endTime: 200,
      nodes: [{ id: 1, callFrame: { functionName: '(idle)' } }],
      samples: [1],
      timeDeltas: [100],
    }
    const profiler = createSingleTaskCpuProfiling(async method => {
      if (method === 'Profiler.enable') enabled = true
      else if (method === 'Profiler.setSamplingInterval') expect(recording).toBe(false)
      else if (method === 'Profiler.start') {
        recording = true
        if (outcome === 'lost-start-ack') throw new Error('The start acknowledgement was lost')
      } else if (method === 'Profiler.stop') {
        expect(recording).toBe(true)
        if (outcome === 'unconfirmed-shutdown') throw new Error('The profiler is unreachable')
        recording = false
        profilesCollected++
        if (outcome === 'lost-stop-ack') throw new Error('The stop acknowledgement was lost')
        return { profile }
      } else if (method === 'Profiler.disable') {
        if (outcome === 'unconfirmed-shutdown') throw new Error('The profiler is unreachable')
        enabled = false
      } else throw new Error(`Unexpected CPU profiler operation: ${method}`)
      return {}
    })
    await profiler.prepare()
    if (outcome === 'lost-start-ack') await expect(profiler.start()).rejects.toThrow('lost')
    else await profiler.start()
    const cpuWindow = { start: { time: performance.now() }, end: { time: performance.now() } }
    if (outcome !== 'interrupted' && outcome !== 'lost-start-ack') {
      const stopped = profiler.stop()
      expect(profiler.stop()).toBe(stopped)
      await stopped
    }
    expect(await profiler.cleanup()).toBe(outcome !== 'unconfirmed-shutdown')
    await profiler.cleanup()
    const result = profiler.report('http://127.0.0.1:5000', cpuWindow, { start: 110, end: 190 })
    expect(enabled).toBe(outcome === 'unconfirmed-shutdown')
    expect(recording).toBe(outcome === 'unconfirmed-shutdown')
    expect(profilesCollected).toBe(outcome === 'unconfirmed-shutdown' ? 0 : 1)
    expect(result.closed).toBe(outcome !== 'unconfirmed-shutdown')
    expect(result.complete).toBe(outcome === 'completed')
    expect(result.instrumented).toBe(true)
    const profileUnavailable = outcome === 'lost-stop-ack' || outcome === 'unconfirmed-shutdown'
    expect(result.traceOverlapUs).toBe(profileUnavailable ? null : 80)
    expect(result.parentBoundsCoverCpuWindow).toBe(outcome !== 'lost-start-ack')
    if (profileUnavailable) expect(result.profile).toBeUndefined()
    else {
      expect(result.profile.samples).toEqual(profile.samples)
      expect(result.profile.startTime).toBe(100)
    }
    if (outcome === 'unconfirmed-shutdown') {
      expect(result.disableAcknowledged).toBeUndefined()
      expect(result.failure.stage).toBe('disable')
    } else expect(result.disableAcknowledged).toBeDefined()
    if (outcome === 'lost-start-ack') expect(result.failure.stage).toBe('start')
    if (outcome === 'lost-stop-ack') expect(result.failure.stage).toBe('stop')
  }
)

test('preserves the idle window without exporting the gap before the task', () => {
  const event = { pid: 10, tid: 2 }
  const trace = {
    traceEvents: [
      { ...event, ph: 'I', name: 'wework-profile:idle-start', ts: 1 },
      { ...event, ph: 'X', name: 'RunTask', ts: 2, dur: 3, tdur: 2 },
      { ...event, ph: 'I', name: 'wework-profile:idle-end', ts: 8 },
      { ...event, ph: 'X', name: 'RunTask', ts: 9, dur: 2 },
      { ...event, ph: 'I', name: 'wework-profile:single-task-start', ts: 15 },
      { ...event, ph: 'X', name: 'RunTask', ts: 16, dur: 2 },
      { ...event, ph: 'I', name: 'wework-profile:single-task-end', ts: 25 },
    ],
  }
  const result = formatRendererThreadTiming(trace, [10])
  expect(result.idleWindowUs).toEqual({ start: 1, end: 8 })
  expect(result.traceEvents.filter(({ ph }) => ph === 'X')).toEqual([
    trace.traceEvents[1],
    trace.traceEvents[5],
  ])
})

test('exports only allowlisted renderer trace timing and preserves missing thread duration', () => {
  const primary = { pid: 10, tid: 2 }
  const worker = { pid: 10, tid: 3 }
  const args = { request: { headers: { authorization: 'private' } } }
  const trace = {
    metadata: { args },
    traceEvents: [
      { ...primary, ph: 'M', name: 'thread_name', args: { ...args, name: 'CrRendererMain' } },
      { ...worker, ph: 'M', name: 'thread_name', args: { name: 'V8Worker' } },
      { ...primary, tid: 4, ph: 'M', name: 'thread_name', args: { name: 'private' } },
      { ...primary, ph: 'I', name: 'wework-profile:idle-start', ts: 1, args },
      { ...primary, ph: 'X', name: 'RunTask', ts: 2, dur: 2, tdur: 1, args },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 2, dur: 2, tdur: 1, args },
      { ...worker, pid: 11, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 2, dur: 2 },
      { ...primary, ph: 'I', name: 'wework-profile:idle-end', ts: 4, args },
      { ...primary, ph: 'X', name: 'RunTask', ts: 5, dur: 3, tdur: 2 },
      { ...primary, ph: 'I', name: 'wework-profile:turn-started', ts: 10, args },
      { ...primary, ph: 'I', name: 'wework-profile:single-task-start', ts: 15 },
      { ...primary, ph: 'X', name: 'RunTask', ts: 15, dur: 8, tdur: 6, tts: 2, args },
      {
        ...primary,
        ph: 'X',
        name: 'FunctionCall',
        ts: 16,
        dur: 2,
        args: {
          data: {
            url: 'http://127.0.0.1:5000/wework/app/assets/main-abcdefgh.js',
            lineNumber: 1,
            columnNumber: 178,
            ...args,
          },
        },
      },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 15, dur: 5, args },
      { ...primary, ph: 'X', name: 'ResourceSendRequest', ts: 15, dur: 5, tdur: 5, args },
      { ...primary, pid: 11, ph: 'X', name: 'RunTask', ts: 15, dur: 8, tdur: 8 },
      { ...primary, ph: 'I', name: 'wework-profile:single-task-end', ts: 25 },
      { ...primary, ph: 'I', name: 'wework-profile:turn-settled', ts: 30 },
      { ...primary, ph: 'X', name: 'RunTask', ts: 31, dur: 8, tdur: 7 },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-start', ts: 40, args },
      { ...primary, ph: 'X', name: 'RunTask', ts: 42, dur: 8, tdur: 7, args },
      { ...primary, ph: 'X', name: 'ResourceSendRequest', ts: 42, dur: 2, args },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-end', ts: 55 },
      { ...primary, ph: 'X', name: 'RunTask', ts: 56, dur: 3, tdur: 2 },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-start', ts: 60 },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 61, dur: 3, args },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-end', ts: 70 },
    ],
  }
  expect(formatRendererThreadTiming(trace, [10], undefined, 'http://127.0.0.1:5000')).toEqual({
    idleWindowUs: { start: 1, end: 4 },
    singleTaskWindowUs: { start: 15, end: 25 },
    concurrentConversationWindowUs: { start: 40, end: 55 },
    concurrentPendingWindowUs: { start: 60, end: 70 },
    traceEvents: [
      { ...primary, ph: 'M', name: 'thread_name', ts: 0, args: { name: 'CrRendererMain' } },
      { ...worker, ph: 'M', name: 'thread_name', ts: 0, args: { name: 'V8Worker' } },
      { ...primary, ph: 'I', name: 'wework-profile:idle-start', ts: 1, s: 't' },
      { ...primary, ph: 'X', name: 'RunTask', ts: 2, dur: 2, tdur: 1 },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 2, dur: 2, tdur: 1 },
      { ...primary, ph: 'I', name: 'wework-profile:idle-end', ts: 4, s: 't' },
      { ...primary, ph: 'I', name: 'wework-profile:turn-started', ts: 10, s: 't' },
      { ...primary, ph: 'I', name: 'wework-profile:single-task-start', ts: 15, s: 't' },
      { ...primary, ph: 'X', name: 'RunTask', ts: 15, dur: 8, tdur: 6, tts: 2 },
      {
        ...primary,
        ph: 'X',
        name: 'FunctionCall',
        ts: 16,
        dur: 2,
        bundle: 'main-abcdefgh.js',
        line: 1,
        column: 178,
      },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 15, dur: 5 },
      { ...primary, ph: 'I', name: 'wework-profile:single-task-end', ts: 25, s: 't' },
      { ...primary, ph: 'I', name: 'wework-profile:turn-settled', ts: 30, s: 't' },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-start', ts: 40, s: 't' },
      { ...primary, ph: 'X', name: 'RunTask', ts: 42, dur: 8, tdur: 7 },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-end', ts: 55, s: 't' },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-start', ts: 60, s: 't' },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 61, dur: 3 },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-end', ts: 70, s: 't' },
    ],
  })
})

test('exports bounded allocation callsites and sizes without source URLs or object values', () => {
  const origin = 'http://127.0.0.1:5000'
  const frame = {
    functionName: 'private-function',
    scriptId: 'private-script',
    lineNumber: 1,
    columnNumber: 2,
  }
  const child = {
    id: 2,
    selfSize: 65536,
    callFrame: {
      ...frame,
      url: origin + '/wework/app/assets/main-abcdefgh.js?token=private-token',
    },
    children: [],
    objectValue: 'private-value',
  }
  const profile = {
    head: {
      id: 1,
      selfSize: 0,
      callFrame: { ...frame, url: 'https://private-origin.test/script.js' },
      children: [child],
    },
    samples: [{ nodeId: 2, ordinal: 1, size: 65536, objectValue: 'private-value' }],
  }
  const result = sanitizeRendererAllocations(profile, origin)
  expect(result.nodes[1]).toEqual({
    id: 2,
    selfSize: 65536,
    callFrame: {
      category: 'application',
      asset: 'main-abcdefgh.js',
      lineNumber: 1,
      columnNumber: 2,
    },
    children: [],
  })
  expect(result.samples).toEqual([{ nodeId: 2, ordinal: 1, size: 65536 }])
  expect(JSON.stringify(result)).not.toContain('private')
  expect(() =>
    sanitizeRendererAllocations({ ...profile, samples: new Array(50001) }, origin)
  ).toThrow()
  child.children.push(child)
  expect(() => sanitizeRendererAllocations(profile, origin)).toThrow()
})

test('requires a real native foreground window even when the renderer reports foreground', () => {
  const hidden = {
    activity: 'foreground',
    visibility: 'visible',
    focused: false,
    native: { visible: false, focused: false, minimized: false },
  }
  expect(isForegroundPresentation(hidden)).toBe(false)
  expect(
    isForegroundPresentation({
      ...hidden,
      focused: true,
      native: { visible: true, focused: true, minimized: false },
    })
  ).toBe(true)
})

test.each(
  ['idle', 'single-task', 'concurrent-pending'].flatMap(phase =>
    ['start', 'finish', 'finish-response', 'export', 'events', 'byte-limit'].map(failure => [
      phase,
      failure,
    ])
  )
)(
  'isolates a %s trace %s failure and releases the native recording before the next phase',
  async (phase, failure) => {
    let recording = false
    let failed = false
    let closed = 0
    const events = []
    const openStreams = new Set()
    const command = async (method, params) => {
      if (method === 'Tracing.start') {
        const categories = params.traceConfig.includedCategories
        expect(categories.includes('v8.execute')).toBe(phase === 'single-task')
        expect(categories.includes('disabled-by-default-devtools.timeline')).toBe(
          phase === 'single-task'
        )
        expect(categories.some(category => category.includes('stack'))).toBe(false)
        expect(params.traceConfig.recordMode).toBe('recordContinuously')
        expect(params.traceConfig.traceBufferSizeInKb).toBe(8192)
        if (recording) throw new Error('A native recording is still active')
        recording = true
        if (!failed && failure === 'start') {
          failed = true
          throw new Error('The recording started but its response was lost')
        }
      } else if (method === 'Tracing.end') {
        if (!recording) throw new Error('There is no native recording to end')
        if (!failed && failure === 'finish') {
          failed = true
          throw new Error('The end request did not reach the renderer')
        }
        recording = false
        const stream = `trace-${events.length}`
        openStreams.add(stream)
        events.push({ method: 'Tracing.tracingComplete', params: { stream } })
        if (!failed && failure === 'finish-response') {
          failed = true
          throw new Error('The recording ended but its response was lost')
        }
      } else if (method === 'IO.read') {
        if (!failed && failure === 'byte-limit') {
          failed = true
          return { data: 'x'.repeat(32 * 1024 * 1024 + 1), eof: true }
        }
        return {
          data: JSON.stringify({
            traceEvents: [
              { pid: 10, tid: 2, ph: 'M', name: 'thread_name', args: { name: 'CrRendererMain' } },
              {
                pid: 10,
                tid: 2,
                ph: 'I',
                name: 'wework-profile:concurrent-conversation-start',
                ts: 1,
              },
              { pid: 10, tid: 2, ph: 'X', name: 'RunTask', ts: 2, dur: 2, tdur: 1, tts: 1 },
              {
                pid: 10,
                tid: 2,
                ph: 'I',
                name: 'wework-profile:concurrent-conversation-end',
                ts: 5,
              },
              { pid: 10, tid: 2, ph: 'I', name: `wework-profile:${phase}-start`, ts: 6 },
              { pid: 10, tid: 2, ph: 'X', name: 'RunTask', ts: 7, dur: 2, tdur: 1, tts: 2 },
              { pid: 10, tid: 2, ph: 'I', name: `wework-profile:${phase}-end`, ts: 10 },
            ],
          }),
          eof: true,
        }
      } else if (method === 'IO.close') {
        expect(openStreams.delete(params.handle)).toBe(true)
        closed++
      } else throw new Error(`Phase tracing must not enable a profiler: ${method}`)
      return {}
    }
    const traces = createRendererPhaseTrace({
      client: async ({ after }) => {
        if (!failed && failure === 'events' && !recording && openStreams.size) {
          failed = true
          throw new Error('The completion events could not be read')
        }
        return {
          events: events.slice(after),
          lost: 0,
          next: events.length,
          latest: events.length,
          attached: true,
        }
      },
      command,
      target: 'renderer',
      pids: [10],
      phase,
      formatTrace: trace => {
        if (!failed && failure === 'export') {
          failed = true
          throw new Error('The trace could not be formatted')
        }
        return formatRendererThreadTiming(trace, [10])
      },
    })
    await traces.start()
    await traces.stop()
    expect(traces.result).toEqual({
      unavailable: true,
      stage: failure.startsWith('finish') ? 'finish' : failure === 'start' ? 'start' : 'export',
      ...(failure === 'byte-limit' && { reason: 'trace-byte-limit' }),
    })
    if (failure === 'events') expect(openStreams.size).toBe(1)
    await traces.cleanup()
    expect(recording).toBe(false)
    expect(openStreams.size).toBe(0)
    expect(closed).toBe(1)
    await traces.start()
    expect(recording).toBe(true)
    await traces.stop()
    expect(recording).toBe(false)
    expect(openStreams.size).toBe(0)
    expect(closed).toBe(2)
    expect(traces.result.unavailable).toBeUndefined()
    expect(traces.result.complete).toBe(true)
    if (phase === 'concurrent-pending')
      expect(traces.result.foregroundThreadCpu.threads[0].observedCpuUnionUs).toBe(1)
  }
)

test('instant timers do not evict thread names or fixed phase and turn markers', () => {
  const thread = { pid: 10, tid: 2 }
  const metadata = { ...thread, ph: 'M', name: 'thread_name', args: { name: 'CrRendererMain' } }
  const markers = [
    ['single-task-start', 0],
    ['turn-started', 1],
    ['turn-settled', 299],
    ['single-task-end', 300],
  ].map(([name, ts]) => ({ ...thread, ph: 'I', name: `wework-profile:${name}`, ts }))
  const timers = Array.from({ length: 260 }, (_, index) => ({
    ...thread,
    ph: 'I',
    name: index % 2 ? 'TimerRemove' : 'TimerInstall',
    ts: index + 2,
    timerId: Math.floor(index / 2),
    frameIndex: 1,
  }))
  const result = summarizeRendererPhaseTrace(
    {
      singleTaskWindowUs: { start: 0, end: 300 },
      traceEvents: [
        metadata,
        ...markers,
        ...timers,
        { ...thread, ph: 'X', name: 'RunTask', ts: 1, dur: 299, tts: 100, tdur: 2 },
      ],
    },
    'single-task'
  )
  expect(result.traceEvents).toEqual(expect.arrayContaining([metadata, ...markers, ...timers]))
  expect(result.retention.discardedMetadata).toBe(0)
  expect(result.retention.discardedSlices).toBe(0)
  expect(result.turnTasks).toHaveLength(2)
  expect(result.threadCpu.threads[0].observedCpuUnionUs).toBe(2)
})

test('unions same-thread CPU slices and retains terminal work when a phase trace is capped', () => {
  const thread = { pid: 10, tid: 2, ph: 'X' }
  const event = (name, ts, dur, tts, tdur) => ({ ...thread, name, ts, dur, tts, tdur })
  const traceEvents = [
    { ...thread, ph: 'I', name: 'wework-profile:turn-started', ts: 2 },
    event('ThreadControllerImpl::RunTask', 1, 2, 100, 1),
    event('RunTask', 1, 8, 100, 5),
    event('RunMicrotasks', 3, 5, 102, 3),
    event('MinorGC', 4, 1, 103, 1),
    event('FunctionCall', 4, 2, undefined, undefined),
    { ...event('ThreadPool_RunTask', 3, 2, 200, 2), tid: 3 },
    ...Array.from({ length: 20_001 }, (_, index) =>
      event('RunTask', 20 + index, 1, 300 + index, 1)
    ),
    event('RunTask', 30_000, 10, 30_000, 7),
    event('RunMicrotasks', 30_001, 9, 30_001, 6),
    { ...thread, ph: 'I', name: 'wework-profile:turn-settled', ts: 30_002 },
  ]
  const result = summarizeRendererPhaseTrace(
    { idleWindowUs: { start: 2, end: 8 }, singleTaskWindowUs: { start: 2, end: 8 }, traceEvents },
    'single-task'
  )
  expect(result.threadCpu.omittedThreads).toBe(0)
  expect(result.threadCpu.threads).toEqual([
    {
      pid: 10,
      tid: 2,
      completeEvents: 3,
      boundaryEvents: 2,
      missingThreadClocks: 1,
      observedCpuUnionUs: 3,
      threadClockSpanLowerBoundUs: 3,
      taskCpuUnionUs: 0,
      microtaskCpuUnionUs: 3,
      gcCpuUnionUs: 1,
    },
    {
      pid: 10,
      tid: 3,
      completeEvents: 1,
      boundaryEvents: 0,
      missingThreadClocks: 0,
      observedCpuUnionUs: 2,
      threadClockSpanLowerBoundUs: 2,
      taskCpuUnionUs: 2,
      microtaskCpuUnionUs: 0,
      gcCpuUnionUs: 0,
    },
  ])
  expect(result.retention.discardedSlices).toBeGreaterThan(0)
  expect(result.traceEvents.filter(event => event.ph === 'X')).toHaveLength(20_000)
  expect(result.turnTasks[1].task).toEqual(event('RunTask', 30_000, 10, 30_000, 7))
  expect(result.traceEvents).toContainEqual(event('RunMicrotasks', 30_001, 9, 30_001, 6))
  expect(result.turnTasks[0].threadCpu.threads[0].observedCpuUnionUs).toBe(5)
})

test.each(['RunTask', 'ThreadControllerImpl::RunTask', 'ThreadPool_RunTask'])(
  'exports safe trace timing and the complete terminal %s including its microtasks',
  taskName => {
    const primary = { pid: 10, tid: 2 }
    const worker = { pid: 10, tid: 3 }
    const args = { request: { headers: { authorization: 'private' } } }
    const trace = {
      metadata: { args },
      traceEvents: [
        { ...primary, ph: 'M', name: 'thread_name', args: { ...args, name: 'CrRendererMain' } },
        { ...worker, ph: 'M', name: 'thread_name', args: { name: 'V8Worker' } },
        { ...primary, tid: 4, ph: 'M', name: 'thread_name', args: { name: 'private' } },
        { ...primary, ph: 'I', name: 'wework-profile:idle-start', ts: 1, args },
        { ...primary, ph: 'X', name: 'RunTask', ts: 2, dur: 2, tdur: 1, args },
        { ...worker, ph: 'X', name: 'ThreadPool_RunTask', ts: 2, dur: 1, tdur: 1, args },
        { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 2, dur: 2, tdur: 1, args },
        { ...worker, pid: 11, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 2, dur: 2 },
        { ...primary, ph: 'I', name: 'wework-profile:idle-end', ts: 4, args },
        { ...primary, ph: 'X', name: 'RunTask', ts: 5, dur: 3, tdur: 2 },
        { ...primary, ph: 'I', name: 'wework-profile:turn-started', ts: 10, args },
        { ...primary, ph: 'I', name: 'wework-profile:single-task-start', ts: 15 },
        { ...primary, ph: 'X', name: 'RunTask', ts: 15, dur: 8, tdur: 6, tts: 2, args },
        { ...primary, ph: 'X', name: 'RunMicrotasks', ts: 16, dur: 4, tdur: 3, tts: 3, args },
        {
          ...primary,
          ph: 'X',
          name: 'FunctionCall',
          ts: 16,
          dur: 2,
          args: {
            data: {
              url: 'http://127.0.0.1:5000/wework/app/assets/main-AbCdEf12.js',
              lineNumber: 1,
              columnNumber: 178,
              ...args,
            },
          },
        },
        { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 15, dur: 5, args },
        { ...primary, ph: 'X', name: 'ResourceSendRequest', ts: 15, dur: 5, tdur: 5, args },
        { ...primary, pid: 11, ph: 'X', name: 'RunTask', ts: 15, dur: 8, tdur: 8 },
        { ...primary, ph: 'I', name: 'wework-profile:single-task-end', ts: 25 },
        { ...primary, ph: 'I', name: 'wework-profile:turn-settled', ts: 30 },
        { ...primary, ph: 'X', name: taskName, ts: 29, dur: 5, tdur: 3, args },
        { ...primary, ph: 'X', name: 'RunMicrotasks', ts: 31, dur: 2, tdur: 1, args },
        { ...primary, ph: 'X', name: 'RunTask', ts: 35, dur: 3, tdur: 2 },
        { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-start', ts: 40, args },
        { ...primary, ph: 'X', name: 'RunTask', ts: 42, dur: 8, tdur: 7, args },
        { ...primary, ph: 'X', name: 'ResourceSendRequest', ts: 42, dur: 2, args },
        { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-end', ts: 55 },
        { ...primary, ph: 'X', name: 'RunTask', ts: 56, dur: 3, tdur: 2 },
        { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-start', ts: 60 },
        { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 61, dur: 3, args },
        { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-end', ts: 70 },
      ],
    }
    expect(formatRendererThreadTiming(trace, [10], undefined, 'http://127.0.0.1:5000')).toEqual({
      idleWindowUs: { start: 1, end: 4 },
      singleTaskWindowUs: { start: 15, end: 25 },
      concurrentConversationWindowUs: { start: 40, end: 55 },
      concurrentPendingWindowUs: { start: 60, end: 70 },
      traceEvents: [
        { ...primary, ph: 'M', name: 'thread_name', ts: 0, args: { name: 'CrRendererMain' } },
        { ...worker, ph: 'M', name: 'thread_name', ts: 0, args: { name: 'V8Worker' } },
        { ...primary, ph: 'I', name: 'wework-profile:idle-start', ts: 1, s: 't' },
        { ...primary, ph: 'X', name: 'RunTask', ts: 2, dur: 2, tdur: 1 },
        { ...worker, ph: 'X', name: 'ThreadPool_RunTask', ts: 2, dur: 1, tdur: 1 },
        { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 2, dur: 2, tdur: 1 },
        { ...primary, ph: 'I', name: 'wework-profile:idle-end', ts: 4, s: 't' },
        { ...primary, ph: 'I', name: 'wework-profile:turn-started', ts: 10, s: 't' },
        { ...primary, ph: 'I', name: 'wework-profile:single-task-start', ts: 15, s: 't' },
        { ...primary, ph: 'X', name: 'RunTask', ts: 15, dur: 8, tdur: 6, tts: 2 },
        { ...primary, ph: 'X', name: 'RunMicrotasks', ts: 16, dur: 4, tdur: 3, tts: 3 },
        {
          ...primary,
          ph: 'X',
          name: 'FunctionCall',
          ts: 16,
          dur: 2,
          bundle: 'main-AbCdEf12.js',
          line: 1,
          column: 178,
        },
        { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 15, dur: 5 },
        { ...primary, ph: 'I', name: 'wework-profile:single-task-end', ts: 25, s: 't' },
        { ...primary, ph: 'I', name: 'wework-profile:turn-settled', ts: 30, s: 't' },
        { ...primary, ph: 'X', name: taskName, ts: 29, dur: 5, tdur: 3 },
        { ...primary, ph: 'X', name: 'RunMicrotasks', ts: 31, dur: 2, tdur: 1 },
        {
          ...primary,
          ph: 'I',
          name: 'wework-profile:concurrent-conversation-start',
          ts: 40,
          s: 't',
        },
        { ...primary, ph: 'X', name: 'RunTask', ts: 42, dur: 8, tdur: 7 },
        { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-end', ts: 55, s: 't' },
        { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-start', ts: 60, s: 't' },
        { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 61, dur: 3 },
        { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-end', ts: 70, s: 't' },
      ],
    })
  }
)

test('retains timer causes across setup without exporting private frame or stack fields', () => {
  const origin = 'http://127.0.0.1:4100'
  const thread = { pid: 10, tid: 2 }
  const frame = (url, lineNumber = 12, columnNumber = 34) => ({
    url,
    lineNumber,
    columnNumber,
    functionName: 'private-function',
    scriptId: 'private-script',
  })
  const safe = frame(`${origin}/wework/app/assets/Workload-A1b2C3d4.js?token=private-token`)
  const foreign = frame('https://private-external.test/wework/app/assets/Workload-A1b2C3d4.js')
  const install = (timerId, browserFrame, stackTrace = []) => ({
    ...thread,
    name: 'TimerInstall',
    ph: 'I',
    ts: 10,
    args: {
      data: {
        timerId,
        frame: browserFrame,
        timeout: 58,
        singleShot: false,
        stackTrace,
        authorization: 'private-authorization',
      },
    },
  })
  const fire = (timerId, browserFrame, ts = 120) => ({
    ...thread,
    name: 'TimerFire',
    ph: 'X',
    ts,
    dur: 3,
    tdur: 2,
    tts: 40,
    args: { data: { timerId, frame: browserFrame, request: 'private-request' } },
  })
  const trace = {
    traceEvents: [
      install(7, 'private-frame-one', [foreign, safe]),
      install(7, 'private-frame-two', [
        frame(safe.url, 0, 34),
        frame(safe.url, 12, 0),
        frame(safe.url, 1, 1),
      ]),
      install(99, 'private-unfired-frame', [safe]),
      { ...thread, ph: 'I', name: 'wework-profile:idle-start', ts: 100 },
      fire(7, 'private-frame-one'),
      fire(7, 'private-frame-two', 125),
      { ...fire(7, 'private-frame-one'), dur: -1 },
      fire('private-timer', 'private-frame-one'),
      {
        ...thread,
        name: 'Layout',
        ph: 'X',
        ts: 130,
        dur: 2,
        args: {
          beginData: {
            stackTrace: [
              foreign,
              frame(`${origin}/wework/app/assets/private-without-hash.js`),
              frame('http://127.0.0.1:4101/wework/app/assets/Workload-A1b2C3d4.js'),
              safe,
            ],
            nodeName: 'private-node',
          },
        },
      },
      {
        ...thread,
        name: 'UpdateLayoutTree',
        ph: 'X',
        ts: 135,
        dur: 2,
        args: {
          data: {
            stackTrace: [...Array(8).fill(foreign), safe],
          },
        },
      },
      { ...thread, ph: 'I', name: 'wework-profile:idle-end', ts: 200 },
      fire(7, 'private-frame-one', 250),
      {
        ...thread,
        name: 'TimerRemove',
        ph: 'I',
        ts: 300,
        args: { data: { timerId: 7, frame: 'private-frame-one' } },
      },
    ],
  }
  const result = formatRendererThreadTiming(trace, [10], undefined, origin)
  const timers = result.traceEvents.filter(event => event.name.startsWith('Timer'))
  expect(timers).toHaveLength(5)
  expect(timers[0]).toEqual({
    ...thread,
    name: 'TimerInstall',
    ph: 'I',
    ts: 10,
    timerId: 7,
    frameIndex: 1,
    timeout: 58,
    singleShot: false,
    bundle: 'Workload-A1b2C3d4.js',
    initiatorLineNumber: 11,
    initiatorColumnNumber: 33,
  })
  expect(timers[1]).toMatchObject({
    frameIndex: 2,
    bundle: 'Workload-A1b2C3d4.js',
    initiatorLineNumber: 0,
    initiatorColumnNumber: 0,
  })
  expect(timers[2]).toMatchObject({ name: 'TimerFire', ts: 120, frameIndex: 1, tdur: 2, tts: 40 })
  expect(timers[3]).toMatchObject({ name: 'TimerFire', ts: 125, frameIndex: 2 })
  expect(timers[4]).toMatchObject({ name: 'TimerRemove', ts: 300, frameIndex: 1 })
  expect(result.traceEvents.find(event => event.name === 'Layout')).toMatchObject({
    bundle: 'Workload-A1b2C3d4.js',
    initiatorLineNumber: 11,
    initiatorColumnNumber: 33,
  })
  expect(result.traceEvents.find(event => event.name === 'UpdateLayoutTree')).not.toHaveProperty(
    'bundle'
  )
  expect(JSON.stringify(result)).not.toMatch(
    /private-|authorization|https?:|functionName|scriptId|stackTrace/
  )
})

test('bounds timer frame correlation without accepting non-finite metadata or missing fire timing', () => {
  const traceEvents = [
    { name: 'wework-profile:idle-start', ph: 'I', pid: 10, tid: 2, ts: 100 },
    { name: 'wework-profile:idle-end', ph: 'I', pid: 10, tid: 2, ts: 200 },
  ]
  for (let index = 0; index < 65; index++) {
    const common = {
      pid: 10,
      tid: 2,
      args: {
        data: {
          timerId: index,
          frame: `private-frame-${index}`,
          timeout: Infinity,
          singleShot: 'private-value',
        },
      },
    }
    traceEvents.push({ ...common, name: 'TimerInstall', ph: 'I', ts: 10 })
    traceEvents.push({ ...common, name: 'TimerFire', ph: 'X', ts: 120, dur: 1 })
  }
  traceEvents.push({
    pid: 10,
    tid: 2,
    name: 'TimerFire',
    ph: 'X',
    ts: 130,
    args: { data: { timerId: 99 } },
  })
  const result = formatRendererThreadTiming({ traceEvents }, [10])
  const installs = result.traceEvents.filter(event => event.name === 'TimerInstall')
  expect(installs).toHaveLength(65)
  expect(installs[63].frameIndex).toBe(64)
  expect(installs[64].frameIndex).toBeNull()
  expect(installs.every(event => !('timeout' in event) && !('singleShot' in event))).toBe(true)
  expect(result.traceEvents.filter(event => event.name === 'TimerFire')).toHaveLength(65)
  expect(JSON.stringify(result)).not.toContain('private-')
})

test('retains CPU counters and only packaged renderer asset locations', () => {
  const origin = 'http://127.0.0.1:4100'
  const frame = (url, functionName = 'private-dynamic-name') => ({
    url,
    functionName,
    lineNumber: 12,
    columnNumber: 34,
    scriptId: 'private-script',
  })
  const urls = [
    `${origin}/wework/app/assets/Workload-A1b2C3d4.js?token=private-token#private-fragment`,
    'https://private-external.test/wework/app/assets/Workload-A1b2C3d4.js',
    'http://127.0.0.1:4101/wework/app/assets/Workload-A1b2C3d4.js',
    `${origin}/wework/app/assets/private-without-hash.js`,
    'file:///Users/private-user/secret.js',
    'data:text/javascript,private-source',
  ]
  const profile = {
    startTime: 100,
    endTime: 200,
    nodes: [
      { id: 1, callFrame: frame('', '(root)'), children: [2], hitCount: 0 },
      ...urls.map((url, index) => ({
        id: index + 2,
        callFrame: frame(url),
        hitCount: 1,
        args: { authorization: 'private-authorization' },
      })),
    ],
    samples: [2, 3],
    timeDeltas: [10, 20],
    privateField: 'private-profile',
  }

  const result = formatRendererThreadTiming({ traceEvents: [] }, [10], profile, origin)

  expect(result.cpuProfile).toEqual({
    startTime: 100,
    endTime: 200,
    nodes: [
      { id: 1, callFrame: { category: 'root' }, children: [2], hitCount: 0 },
      {
        id: 2,
        callFrame: {
          category: 'application',
          asset: 'Workload-A1b2C3d4.js',
          lineNumber: 12,
          columnNumber: 34,
        },
        children: [],
        hitCount: 1,
      },
      ...urls.slice(1).map((_, index) => ({
        id: index + 3,
        callFrame: { category: 'non-application' },
        children: [],
        hitCount: 1,
      })),
    ],
    samples: [2, 3],
    timeDeltas: [10, 20],
  })
  expect(JSON.stringify(result)).not.toContain('private')
  expect(JSON.stringify(result)).not.toContain('127.0.0.1')
})

test('archives only sampled regular build assets with matching hashes and existing maps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'renderer-assets-'))
  try {
    const resources = join(root, 'WeWork.app/Contents/Resources')
    const userDataDirectory = join(root, 'isolated-user-data')
    const digest = 'a'.repeat(64)
    const parent = join(userDataDirectory, 'managed-components/packaged/weworkCorePlugins')
    const component = join(parent, '.content-build')
    const assets = join(component, 'wework-app/web/assets')
    await mkdir(resources, { recursive: true })
    await mkdir(assets, { recursive: true })
    await symlink(component, join(parent, digest), 'dir')
    await writeFile(
      join(resources, 'components.json'),
      JSON.stringify({
        components: { weworkCorePlugins: { archive: { sha256: digest } } },
      })
    )
    const javascript = 'export const trustedBuild = true\n'
    const map = '{"version":3,"sources":["app.ts"],"mappings":""}'
    await writeFile(join(assets, 'main-A1b2C3d4.js'), javascript)
    await writeFile(join(assets, 'main-A1b2C3d4.js.map'), map)
    await writeFile(join(assets, 'secondary-A1b2C3d4.js'), javascript)
    await writeFile(join(assets, '.env'), 'private-environment')
    const privateFile = join(root, 'private.js')
    await writeFile(privateFile, 'private-user-script')
    await symlink(privateFile, join(assets, 'linked-A1b2C3d4.js'))
    const names = [
      'main-A1b2C3d4.js',
      'main-A1b2C3d4.js',
      'linked-A1b2C3d4.js',
      'missing-A1b2C3d4.js',
      '../private.js',
    ]
    const directory = join(root, 'diagnostics')
    const result = await archiveRendererAssets(
      {
        cpuProfile: { nodes: names.map(asset => ({ callFrame: { asset } })) },
        allocations: { nodes: [{ callFrame: { asset: 'secondary-A1b2C3d4.js' } }] },
        traceEvents: [{ bundle: 'main-A1b2C3d4.js' }],
      },
      {
        appBinary: join(root, 'WeWork.app/Contents/MacOS/WeWork'),
        userDataDirectory,
        directory,
      }
    )
    const archived = join(directory, 'renderer-assets')
    const manifest = JSON.parse(await readFile(join(archived, 'manifest.json'), 'utf8'))
    expect(manifest).toEqual({
      schemaVersion: 1,
      complete: false,
      files: [javascript, map, javascript].map((content, index) => ({
        name:
          index === 2
            ? 'assets/secondary-A1b2C3d4.js'
            : 'assets/main-A1b2C3d4.js' + (index ? '.map' : ''),
        bytes: Buffer.byteLength(content),
        sha256: createHash('sha256').update(content).digest('hex'),
      })),
      unavailable: [
        { name: 'assets/linked-A1b2C3d4.js', reason: 'not_regular_file' },
        { name: 'assets/missing-A1b2C3d4.js', reason: 'not_found' },
      ],
    })
    expect(result).toMatchObject({
      complete: false,
      files: 3,
      bytes: Buffer.byteLength(javascript + map + javascript),
    })
    expect(await readdir(join(archived, 'assets'))).toEqual([
      'main-A1b2C3d4.js',
      'main-A1b2C3d4.js.map',
      'secondary-A1b2C3d4.js',
    ])
    expect(await readFile(join(archived, 'assets/main-A1b2C3d4.js'), 'utf8')).toBe(javascript)
    expect(JSON.stringify(manifest)).not.toContain(root)
    expect(JSON.stringify(manifest)).not.toContain('private')
    await rm(assets, { recursive: true })
    await symlink(root, assets, 'dir')
    await expect(
      archiveRendererAssets(
        {},
        {
          appBinary: join(root, 'WeWork.app/Contents/MacOS/WeWork'),
          userDataDirectory,
          directory,
        }
      )
    ).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reads E2E counters without scanning retained marks or importing renderer helpers', () => {
  const state = { total: { started: 3, completed: 1, failed: 0, pending: 2 } }
  const read = () =>
    runInNewContext(`(${readRendererCatalogActivity.toString()})()`, {
      [Symbol.for('wework:e2e:plugin-activity')]: state,
      performance: {
        getEntriesByName: () => {
          throw new Error('Counter reads must not scan historical marks')
        },
      },
    })

  expect(read()).toEqual({ started: 3, completed: 1, failed: 0, pending: 2 })
  state.total.failed++
  state.total.pending--
  expect(read()).toEqual({ started: 3, completed: 1, failed: 1, pending: 1 })
  state.total.completed++
  state.total.pending--
  expect(read()).toEqual({ started: 3, completed: 2, failed: 1, pending: 0 })
  expect(runInNewContext(`(${readRendererCatalogActivity.toString()})()`)).toEqual({
    started: 0,
    completed: 0,
    failed: 0,
    pending: 0,
  })
})

test('separates executor CPU from multiple renderers regardless of ps row order', () => {
  const rows = [
    '30 1:00.25 0:50.00 0:10.25',
    '20 0:02.00 0:01.50 0:00.50',
    '10 0:01.50 0:01.00 0:00.50',
  ]
  expect(parseCpuCounters(rows.join('\n'), [10, 20], 30)).toEqual({
    seconds: 3.5,
    userSeconds: 2.5,
    systemSeconds: 1,
    executorSeconds: 60.25,
  })
  expect(() => parseCpuCounters(rows.slice(1).join('\n'), [10, 20], 30)).toThrow(
    'Missing CPU sample for PID(s): 30'
  )
})

test('measures executor concurrency against the same windows as the renderer', () => {
  const foreground = [
    { time: 0, seconds: 0, executorSeconds: 2 },
    { time: 10000, seconds: 1, executorSeconds: 2 },
    { time: 20000, seconds: 2, executorSeconds: 4 },
  ]
  const samples = { foreground, pending: foreground.slice(0, 2) }
  expect(concurrentPercent(samples, 'executorSeconds')).toEqual({
    foregroundConversation: 10,
    foregroundPeakTenSecondCpu: 20,
    pendingIssues: 0,
    pendingPeakTenSecondCpu: 0,
  })
  expect(concurrentPercent(samples).foregroundPeakTenSecondCpu).toBe(10)
})

test('uses full ten-second windows to measure the concurrent CPU peak', () => {
  expect(
    peakTenSecondCpu([
      { time: 0, seconds: 10 },
      { time: 5_000, seconds: 12.5 },
      { time: 10_000, seconds: 13 },
      { time: 15_000, seconds: 17.5 },
    ])
  ).toBe(50)
  expect(() => peakTenSecondCpu([{ time: 0, seconds: 10 }])).toThrow('ten-second CPU window')
})

function functionEvidence() {
  const event = { pid: 10, tid: 2 }
  return {
    trace: {
      traceEvents: [
        { ...event, ph: 'I', name: 'wework-profile:idle-start', ts: 100 },
        {
          ...event,
          ph: 'X',
          name: 'FunctionCall',
          ts: 105,
          dur: 10,
          tdur: 6,
          args: { data: { scriptId: 1, lineNumber: 1, columnNumber: 1, url: 'PRIVATE_CANARY' } },
        },
        { ...event, ph: 'I', name: 'wework-profile:idle-end', ts: 140 },
        { ...event, ph: 'I', name: 'wework-profile:single-task-start', ts: 160 },
        {
          ...event,
          ph: 'X',
          name: 'FunctionCall',
          ts: 170,
          dur: 10,
          args: { data: { scriptId: '1', lineNumber: 1, columnNumber: 1 } },
        },
        { ...event, pid: 11, ph: 'X', name: 'FunctionCall', ts: 175, dur: 10, tdur: 9 },
        { ...event, ph: 'I', name: 'wework-profile:single-task-end', ts: 200 },
      ],
    },
    profile: {
      startTime: 100,
      endTime: 210,
      nodes: [
        {
          id: 1,
          callFrame: {
            scriptId: '0',
            functionName: 'PRIVATE_CANARY',
            lineNumber: -1,
            columnNumber: -1,
          },
          children: [2],
        },
        {
          id: 2,
          callFrame: {
            scriptId: '1',
            url: 'https://private.invalid/?key=PRIVATE_CANARY',
            functionName: 'PRIVATE_CANARY',
            lineNumber: 0,
            columnNumber: 0,
          },
        },
      ],
      samples: [2, 2, 2],
      timeDeltas: [20, 40, 40],
    },
  }
}

test('separates invocation counts from clipped V8 samples and missing thread time', () => {
  const { trace, profile } = functionEvidence()
  const maps = new Map([
    [
      '1',
      new SourceMap({
        version: 3,
        sources: ['wework/scripts/profile-renderer.mjs'],
        names: [],
        mappings: 'AAAA',
      }),
    ],
  ])
  const result = summarizeRendererFunctions(trace, [10], profile, maps)
  expect(result.idle.functions[0]).toMatchObject({
    source: 'wework/scripts/profile-renderer.mjs',
    samples: 2,
    sampledSelfMs: 0.04,
    sampledInclusiveMs: 0.04,
    calls: 1,
    callWallMs: 0.01,
    callThreadMs: 0.006,
    callsWithoutThreadTime: 0,
  })
  expect(result.singleTask.functions[0]).toMatchObject({
    samples: 1,
    sampledSelfMs: 0.04,
    calls: 1,
    callThreadMs: 0,
    callsWithoutThreadTime: 1,
  })
  expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY')
})

test('reports absent, stale, malformed profiles and missing idle markers explicitly', () => {
  const { trace, profile } = functionEvidence()
  expect(summarizeRendererFunctions(trace, [10]).idle.status).toBe('no-profile')
  expect(
    summarizeRendererFunctions(trace, [10], { ...profile, startTime: 1, endTime: 50 }).idle.status
  ).toBe('stale-profile')
  expect(summarizeRendererFunctions(trace, [10], { ...profile, samples: [999] }).idle.status).toBe(
    'invalid-profile'
  )
  expect(
    summarizeRendererFunctions(trace, [10], { ...profile, timeDeltas: [-1, 40, 40] }).idle.status
  ).toBe('invalid-profile')
  const noIdle = { traceEvents: trace.traceEvents.filter(event => !event.name.includes('idle')) }
  expect(summarizeRendererFunctions(noIdle, [10], profile).idle.status).toBe('missing-window')
  expect(summarizeRendererFunctions(noIdle, [10], profile).singleTask.status).toBe('available')
})

test('exports a safe sidecar through the existing recorder stop seam and cleans its state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renderer-safe-timing-'))
  const output = join(directory, 'renderer-performance-timing.json')
  const { trace, profile } = functionEvidence()
  const map = {
    version: 3,
    sources: ['wework/scripts/profile-renderer.mjs', '../PRIVATE_CANARY.ts'],
    names: ['PRIVATE_CANARY'],
    sourcesContent: ['PRIVATE_CANARY'],
    mappings: 'AAAA',
  }
  const metadata = {
    method: 'Debugger.scriptParsed',
    params: {
      scriptId: '1',
      url: pathToFileURL(join(directory, 'app.js')).href,
      sourceMapURL: `data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`,
    },
  }
  const commands = []
  let currentProfile = profile
  let dataLoss = true
  const client = async input => {
    commands.push(input.method ?? input.action)
    if (input.method === 'Profiler.stop') return { profile: currentProfile }
    if (input.action === 'events')
      return {
        events: [
          metadata,
          {
            method: 'Tracing.tracingComplete',
            params: { stream: 'trace', dataLossOccurred: dataLoss },
          },
        ],
        next: 2,
        latest: 2,
        lost: 4,
        attached: true,
      }
    if (input.method === 'IO.read') return { data: JSON.stringify(trace), eof: true }
    return {}
  }
  const idle = {
    start: { seconds: 1, userSeconds: 0.8, systemSeconds: 0.2, time: 10 },
    end: { seconds: 1.2, userSeconds: 0.9, systemSeconds: 0.3, time: 7010 },
  }
  const state = () =>
    writeFile(
      join(directory, 'performance-1.json'),
      JSON.stringify({
        target: 1,
        after: 0,
        lostEvents: 2,
        metadataLostEvents: 3,
        metadata: [],
        credentials: 'PRIVATE_CANARY',
      })
    )
  const concurrentCpuSamples = { foreground: [idle.start, idle.end], pending: [] }
  const componentRenderDiagnostics = { phases: { idle: { commits: 1 } } }
  const allocations = { nodes: [{ id: 1, selfSize: 1024 }] }
  try {
    await state()
    await stopRendererThreadTiming(
      client,
      directory,
      1,
      output,
      [10],
      idle,
      undefined,
      'http://127.0.0.1:4100/wework/app/',
      concurrentCpuSamples,
      { componentRenderDiagnostics, allocations }
    )
    const report = JSON.parse(await readFile(output, 'utf8'))
    expect(report.idleCpuWindow).toEqual(idle)
    expect(report.concurrentCpuSamples).toEqual(concurrentCpuSamples)
    expect(report.componentRenderDiagnostics).toEqual(componentRenderDiagnostics)
    expect(report.allocations).toEqual(allocations)
    expect(report.cpuProfile.samples).toEqual(profile.samples)
    expect(report.cpuProfile.nodes[1].callFrame).toEqual({ category: 'non-application' })
    expect(report.traceDataLoss).toBe(true)
    expect(report.evidence).toEqual({
      protocolLostEvents: 6,
      metadataLostEvents: 3,
      sourceMapsUnavailable: 0,
    })
    expect(report.functions.idle.functions[0]).toMatchObject({
      source: 'wework/scripts/profile-renderer.mjs',
      calls: 1,
      samples: 2,
    })
    expect(JSON.stringify(report)).not.toContain('PRIVATE_CANARY')
    expect(commands.indexOf('Tracing.end')).toBeLessThan(commands.indexOf('Debugger.enable'))
    expect(commands).not.toContain('Profiler.start')
    expect(commands.at(-1)).toBe('Debugger.disable')
    await expect(readFile(output + '.evidence.json')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(directory, 'performance-1.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    // A second invocation must not reuse the prior profile or map.
    currentProfile = undefined
    dataLoss = false
    await state()
    await stopRendererThreadTiming(client, directory, 1, output, [10], idle)
    const absent = JSON.parse(await readFile(output, 'utf8'))
    expect(absent.traceDataLoss).toBe(false)
    expect(absent.componentRenderDiagnostics).toBeNull()
    expect(absent.allocations).toBeNull()
    expect(absent.functions.idle.status).toBe('no-profile')
    expect(absent.functions.idle.functions).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects a recorder belonging to a different target before issuing commands', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renderer-wrong-target-'))
  try {
    await writeFile(join(directory, 'performance-1.json'), JSON.stringify({ target: 2 }))
    let commands = 0
    await expect(
      stopRendererThreadTiming(
        async () => {
          commands++
          return {}
        },
        directory,
        1,
        join(directory, 'report.json'),
        [10]
      )
    ).rejects.toThrow('another renderer')
    expect(commands).toBe(0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('attributes a main-thread long task to the matching native turn update', async () => {
  const window = {}
  let now
  const microtasks = []
  const records = [
    { startTime: 20, duration: 180 },
    { startTime: 400, duration: 100 },
  ]
  class PerformanceObserver {
    observe() {}
    takeRecords() {
      return records
    }
    disconnect() {}
  }
  runInNewContext(`(${installTurnUpdateProbe.toString()})()`, {
    window,
    PerformanceObserver,
    performance: { now: () => now },
    queueMicrotask: callback => microtasks.push(callback),
    setTimeout,
    clearTimeout,
  })

  const listeners = window.__WEWORK_E2E_RUNTIME_EVENT_LISTENERS__
  const probe = window.__weworkProfileTurnUpdates
  function emit(taskId, turnId, status, at) {
    now = at
    for (const listener of listeners) {
      listener({
        event: 'runtime.turn.updated',
        sequence: at,
        payload: { taskId, data: { turnId, status, task: {} } },
      })
    }
  }

  emit('measured', 'turn-1', 'started', 25)
  now = 55
  microtasks.shift()()
  emit('other', 'another-turn', 'settled', 410)
  microtasks.shift()()
  expect(probe.waitForSettled('other', 1000)).toBe(true)
  const settled = probe.waitForSettled('measured', 1000)
  emit('measured', 'turn-1', 'settled', 500)
  now = 503
  microtasks.shift()()
  expect(await settled).toBe(true)

  expect(probe.stop('measured')).toEqual([
    {
      turnId: 'turn-1',
      sequence: 25,
      status: 'started',
      observedAt: 25,
      longTaskMs: 180,
      longTaskStartMs: 20,
      afterDeliveryAt: 55,
    },
    {
      turnId: 'turn-1',
      sequence: 500,
      status: 'settled',
      observedAt: 500,
      afterDeliveryAt: 503,
      longTaskMs: 0,
    },
  ])
  expect(listeners.size).toBe(0)
})

test('keeps delivery timing for measured event sequences and excludes unrelated log data', () => {
  const timing = {
    sequence: 23,
    delivered: 2,
    startedAt: 3,
    endedAt: 4,
    sliceStartedAt: 2,
    sliceEndedAt: 5,
    microtaskAt: 6,
  }
  const line = entry => '[Wework] Runtime task create diagnostic ' + JSON.stringify(entry)
  const log = [
    line({ ...timing, sequence: 18, stage: 'executor-turn-delivery-timing' }),
    line({ ...timing, stage: 'executor-turn-delivery-timing', extra: 'unrelated' }),
    line({ ...timing, stage: 'another-stage' }),
    line({ ...timing, stage: 'executor-turn-delivery-timing', microtaskAt: 'unrelated' }),
    '[Wework] Runtime task create diagnostic {"stage":"executor-turn-delivery-timing"',
  ].join('\n')
  expect(readTurnDeliveryTimings(log, [{ sequence: 23 }])).toEqual([timing])
})

test('includes long frames that overlap either end of the measured CPU window', async () => {
  const log = [600, 900, 1900, 2100]
    .map(
      startedAtUnixMs =>
        '[Wework] Runtime task create diagnostic ' +
        JSON.stringify({
          stage: 'browser-long-frame',
          startedAtUnixMs,
          duration: 300,
          scripts: [],
        })
    )
    .join('\n')
  const frames = await resolveRendererLongFrames(log, 'http://127.0.0.1', [
    { atUnixMs: 1000 },
    { atUnixMs: 2000 },
  ])
  expect(frames.map(frame => frame.startedAtUnixMs)).toEqual([900, 1900])
})
