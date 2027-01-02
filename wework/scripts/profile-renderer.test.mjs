// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import {
  formatRendererThreadTiming,
  isForegroundPresentation,
  installTurnUpdateProbe,
  readTurnDeliveryTimings,
} from './profile-renderer.mjs'
import {
  concurrentPercent,
  parseCpuCounters,
  peakTenSecondCpu,
  peakTenSecondCpuWindow,
  summarizeInputScheduling,
  waitForInputCpuHeadroom,
} from './profile-renderer-cpu.mjs'
import { createRendererPhaseTrace } from './renderer-idle-gc-trace.mjs'
import {
  readTaskStoreSqliteEvents,
  summarizeTaskStoreSqlite,
} from './profile-renderer-bound-refresh.mjs'
import { sanitizeRendererAllocations } from './renderer-allocation-sampling.mjs'
import { resolveRendererLongFrames } from './renderer-profile-diagnostics.mjs'

test('only opt-in DOM event timing retains standard event types and never event data', () => {
  const base = { pid: 10, tid: 2, ph: 'X', name: 'EventDispatch', ts: 120, dur: 2 }
  const event = type => ({
    ...base,
    args: { data: { type, target: 'private-canary', key: 'private-canary' } },
  })
  const trace = {
    traceEvents: [
      { ...base, ph: 'I', name: 'wework-profile:idle-start', ts: 100 },
      event('selectionchange'),
      event('keydown'),
      event('private-canary'),
      { ...event('focus'), pid: 11 },
      { ...event('blur'), ts: 201 },
      { ...event('input'), dur: Infinity },
      { ...event('input'), dur: -1 },
      { ...base, ph: 'I', name: 'wework-profile:idle-end', ts: 200 },
    ],
  }
  expect(formatRendererThreadTiming(trace, [10]).traceEvents).toHaveLength(2)
  const result = formatRendererThreadTiming(trace, [10], undefined, undefined, {
    includeDomEventTypes: true,
  })
  expect(
    result.traceEvents.filter(event => event.name === 'EventDispatch').map(event => event.eventType)
  ).toEqual(['selectionchange', 'keydown', 'other'])
  expect(JSON.stringify(result)).not.toMatch(/private-canary|target|args|key"/)
})

test('preserves the idle window without exporting the gap before the task', () => {
  const event = { pid: 10, tid: 2 }
  const trace = {
    traceEvents: [
      { ...event, ph: 'I', name: 'wework-profile:idle-start', ts: 1 },
      { ...event, ph: 'X', name: 'RunTask', ts: 2, dur: 3, tdur: 2 },
      { ...event, ph: 'I', name: 'wework-profile:idle-end', ts: 8 },
      { ...event, ph: 'X', name: 'RunTask', ts: 9, dur: 2 },
      { ...event, ph: 'I', name: 'wework-profile:single-task-input', ts: 12 },
      { ...event, ph: 'X', name: 'MajorGC', ts: 13, dur: 1 },
      { ...event, ph: 'I', name: 'wework-profile:turn-started', ts: 14 },
      { ...event, ph: 'I', name: 'wework-profile:single-task-start', ts: 15 },
      { ...event, ph: 'X', name: 'RunTask', ts: 16, dur: 2 },
      { ...event, ph: 'I', name: 'wework-profile:single-task-end', ts: 25 },
    ],
  }
  const result = formatRendererThreadTiming(trace, [10])
  expect(result.idleWindowUs).toEqual({ start: 1, end: 8 })
  expect(result.singleTaskWindowUs).toEqual({ start: 15, end: 25 })
  expect(result.traceEvents.filter(({ ph }) => ph === 'X')).toEqual([
    trace.traceEvents[1],
    trace.traceEvents[5],
    trace.traceEvents[8],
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
      { ...primary, ph: 'I', name: 'wework-profile:turn-started', ts: 10, args, tts: 1 },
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
      { ...primary, ph: 'I', name: 'wework-profile:turn-started', ts: 10, s: 't', tts: 1 },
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
  ['idle', 'single-task', 'concurrent', 'concurrent-pending'].flatMap(phase =>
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
        if (phase !== 'single-task')
          expect(categories).toEqual(['toplevel', 'v8', 'blink.user_timing'])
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
              ...(phase === 'concurrent'
                ? ['concurrent-conversation', 'concurrent-pending']
                : [phase]
              ).flatMap((name, index) => [
                {
                  pid: 10,
                  tid: 2,
                  ph: 'I',
                  name: `wework-profile:${name}-start`,
                  ts: 1 + index * 6,
                },
                {
                  pid: 10,
                  tid: 2,
                  ph: 'X',
                  name: 'RunTask',
                  ts: 2 + index * 6,
                  dur: 2,
                  tdur: 1,
                  tts: 1,
                },
                { pid: 10, tid: 2, ph: 'I', name: `wework-profile:${name}-end`, ts: 5 + index * 6 },
              ]),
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
    if (phase === 'concurrent') {
      expect(Object.keys(traces.result.phases)).toEqual([
        'concurrent-conversation',
        'concurrent-pending',
      ])
      for (const name of ['concurrent-conversation', 'concurrent-pending']) {
        expect(traces.result.phases[name].threadCpu.threads[0].observedCpuUnionUs).toBe(1)
      }
      expect(traces.result.traceEvents).toHaveLength(7)
    }
  }
)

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

test('input preparation observes recent CPU capacity and still proceeds on a saturated host', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] })
  try {
    const samples = [
      { cores: 3, idle: 1000, busy: 1000 },
      { cores: 3, idle: 1300, busy: 1450 },
      { cores: 3, idle: 1800, busy: 1700 },
    ]
    const transient = waitForInputCpuHeadroom(() => samples.shift())
    await vi.advanceTimersByTimeAsync(500)
    expect(await transient).toMatchObject({ elapsedMs: 500, idleCores: 2, ready: true })

    let busy = 0
    const saturated = waitForInputCpuHeadroom(() => ({ cores: 3, idle: 0, busy: ++busy }))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await saturated).toMatchObject({ elapsedMs: 10_000, idleCores: 0, ready: false })
  } finally {
    vi.useRealTimers()
  }
})

test('correlates only in-task input samples and keeps missing host data distinct from idle', () => {
  const task = { pid: 5, tid: 12, ts: 10000, dur: 30000 }
  const input = {
    pid: 5,
    tid: 12,
    columns: [
      'startUs',
      'endUs',
      'machRunState',
      'processRunnableThreads',
      'processContextSwitches',
      'threadCpuNs',
      'processCpuNs',
      'hostBusyTicks',
      'hostIdleTicks',
    ],
    samples: [
      [9999, 10001, 3, 0, 5, 0, 0, 1, 1],
      [12000, 12005, 1, 2, 9, 1000, 2000, 20, 10],
      [32000, 32005, 1, 1, 9, 1000, 2000, 23, 11],
      [39999, 40001, 3, 0, 11, 3000, 6000, 25, 11],
    ],
  }
  expect(summarizeInputScheduling(input, task)).toEqual({
    samples: 2,
    spanMs: 20,
    runnableSamples: 2,
    processRunnableRange: [1, 2],
    processContextSwitches: 0,
    threadCpuMs: 0,
    processCpuMs: 0,
    hostBusyPercent: 75,
  })
  expect(summarizeInputScheduling(input, { ...task, tid: 13 })).toBeNull()
  expect(summarizeInputScheduling(input, { ...task, dur: 20000 })).toBeNull()
  input.samples[1].splice(-2, 2, -1, -1)
  expect(summarizeInputScheduling(input, task).hostBusyPercent).toBeNull()
})

test('separates executor CPU from multiple renderers regardless of sample order', () => {
  const rows = ['30 50000000000 10250000123', '20 1500000000 500000000', '10 1000000000 500000000']
  expect(parseCpuCounters(rows.join('\n'), [10, 20], 30)).toEqual({
    seconds: 3.5,
    userSeconds: 2.5,
    systemSeconds: 1,
    executorSeconds: 60.250000123,
    executorUserSeconds: 50,
    executorSystemSeconds: 10.250000123,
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
  expect(peakTenSecondCpuWindow(foreground, 'executorSeconds')).toEqual({
    percent: 20,
    start: foreground[1],
    end: foreground[2],
  })
})

test('uses full ten-second windows to measure the concurrent CPU peak', () => {
  const samples = [
    { time: 0, seconds: 10 },
    { time: 5_000, seconds: 12.5 },
    { time: 10_000, seconds: 13 },
    { time: 15_000, seconds: 17.5 },
  ]
  expect(peakTenSecondCpu(samples)).toBe(50)
  expect(peakTenSecondCpuWindow(samples)).toEqual({
    percent: 50,
    start: samples[1],
    end: samples[3],
  })
  const tied = [0, 10_000, 20_000].map((time, seconds) => ({ time, seconds }))
  expect(peakTenSecondCpuWindow(tied)).toEqual({ percent: 10, start: tied[0], end: tied[1] })
  const zero = [
    { time: 0, seconds: 2 },
    { time: 10_000, seconds: 2 },
  ]
  expect(peakTenSecondCpuWindow(zero)).toEqual({ percent: 0, start: zero[0], end: zero[1] })
  const invalid = [...tied.slice(0, 2), { time: NaN, seconds: 2 }]
  expect(peakTenSecondCpu(invalid)).toBeNaN()
  expect(peakTenSecondCpuWindow(invalid)).toEqual({
    percent: NaN,
    unavailable: true,
    reason: 'non-finite-peak',
  })
  expect(() => peakTenSecondCpu([{ time: 0, seconds: 10 }])).toThrow('ten-second CPU window')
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
    performance: {
      now: () => now,
      mark() {
        now += 2
      },
    },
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
      probeEndedAt: 27,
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
    eventsEndedAt: 4.2,
    diagnosticsEndedAt: 4.5,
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

test('waits for every completed SQLite profile in the asynchronous log', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-sqlite-profile-'))
  const log = join(directory, 'executor.log')
  const profile = (id, count) =>
    'app IPC local Issue SQLite profile request_id=' +
    id +
    ' method=runtime.tasks.list sqlite_statements=' +
    count +
    ' sqlite_vm_steps=' +
    count * 10 +
    '\n'
  try {
    const prefix = '上次测量\n' + profile('missing', 1)
    // Split a UTF-8 character across the default 64 KiB read boundary.
    const leading = 'x'.repeat(64 * 1024 - 1) + '测量\r\n'
    await writeFile(log, prefix + leading + profile('first', 2) + profile('second', 3).slice(0, -2))
    const start = Buffer.byteLength(prefix)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const expired = expect(readTaskStoreSqliteEvents(log, start, ['first'], 1)).rejects.toThrow(
        'Timed out waiting for SQLite profiles: first'
      )
      vi.advanceTimersByTime(1)
      await expired
    } finally {
      vi.useRealTimers()
    }
    await expect(readTaskStoreSqliteEvents(log, start, ['second'], 50)).rejects.toThrow(
      'Timed out waiting for SQLite profiles: second'
    )
    const completion = readTaskStoreSqliteEvents(log, start, ['first', 'second'])
    await appendFile(log, profile('second', 3).slice(-2))
    const contents = await completion
    expect(contents).toBe(leading + profile('first', 2) + profile('second', 3))
    expect(summarizeTaskStoreSqlite(contents, ['first', 'second'])).toEqual({
      total: 5,
      maxPerRequest: 3,
      vmSteps: 50,
    })
    await expect(readTaskStoreSqliteEvents(log, start, ['missing'], 50)).rejects.toThrow(
      'Timed out waiting for SQLite profiles: missing'
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
