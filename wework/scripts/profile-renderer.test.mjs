// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { expect, test } from 'vitest'
import { formatRendererThreadTiming, installTurnUpdateProbe } from './profile-renderer.mjs'
import { concurrentPercent, parseCpuCounters, peakTenSecondCpu } from './profile-renderer-cpu.mjs'
import { readRendererCatalogActivity } from './renderer-profile-diagnostics.mjs'
import { summarizeExecutorSample } from './profile-renderer-executor-sample.mjs'

test('retains late executor workers without exporting native sample metadata', () => {
  const mangled = '_RINvNtCslElat0oqjV8_3std2rt10lang_startuECs6boNw7uFXAy_15wegent_executor'
  const report = [
    'Command: private-session-token',
    'Path: /Users/private-user/wegent-executor',
    'Call graph:',
    '    834 Thread_123 DispatchQueue_1: PRIVATE_THREAD',
    ...Array.from(
      { length: 257 },
      (_, index) => `    + 834 tokio::worker_${index}  (in wegent-executor) + 40 [0x1000]`
    ),
    `    + 1 ${' '.repeat(64 * 1024)}(in other-program) + 0 [0x1000]`,
    '    + 834 private::/Users/private-user/secret  (in wegent-executor) + 40 [0x1000]',
    '    12 Thread_456: PRIVATE_THREAD',
    `    + 12 ${mangled}  (in wegent-executor) + 40 [0x2000] (/PRIVATE/path.rs:9)`,
    '    +   3 sqlite3VdbeExec  (in wegent-executor) + 24 [0x3000]',
    '    +   2 main  (in wegent-executor) + 16 [0x4000]',
    '    +   1 tokio::worker_0  (in wegent-executor) + 8 [0x5000]',
    '    + 12 PRIVATE_SYMBOL  (in other-program) + 40 [0x6000]',
    'Total number in stack (recursive counted multiple, when >=5):',
    '    + 12 PRIVATE_SYMBOL  (in wegent-executor) + 40 [0x6000]',
    'Binary Images:',
    '/PRIVATE/image',
  ].join('\n')
  const result = summarizeExecutorSample(report)
  expect(result.threadCount).toBe(2)
  expect(result.threadSampleCount).toBe(846)
  expect(result.executorFrameCount).toBe(261)
  expect(
    result.callTree
      .filter(frame => frame.thread === 1)
      .map(frame => [result.symbols[frame.symbol], frame.count])
  ).toEqual([
    [mangled, 12],
    ['sqlite3VdbeExec', 3],
    ['main', 2],
    ['tokio::worker_0', 1],
  ])
  expect(result.symbols.filter(symbol => symbol === 'tokio::worker_0')).toHaveLength(1)
  const namedMain = summarizeExecutorSample(
    report.replace('Thread_123 DispatchQueue_1:', 'Thread_123:')
  )
  expect(namedMain.threadCount).toBe(2)
  expect(namedMain.callTree).toEqual(result.callTree)
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|private-session-token|private-user|0x2000/)
  expect(() => summarizeExecutorSample('private-session-token')).toThrow()
  expect(() => summarizeExecutorSample(' '.repeat(4 * 1024 * 1024 + 1))).toThrow()
  expect(() =>
    summarizeExecutorSample('Call graph:\n    9007199254740991 Thread_1\n    1 Thread_2')
  ).toThrow()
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
            url: 'http://127.0.0.1:5000/wework/app/assets/main-abcdef.js',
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
  expect(formatRendererThreadTiming(trace, [10])).toEqual({
    idleWindowUs: { start: 1, end: 4 },
    singleTaskWindowUs: { start: 15, end: 25 },
    concurrentConversationWindowUs: { start: 40, end: 55 },
    concurrentPendingWindowUs: { start: 60, end: 70 },
    traceEvents: [
      { ...primary, ph: 'M', name: 'thread_name', ts: 0, args: { name: 'CrRendererMain' } },
      { ...worker, ph: 'M', name: 'thread_name', ts: 0, args: { name: 'V8Worker' } },
      { ...primary, ph: 'I', name: 'wework-profile:idle-start', ts: 1, s: 't' },
      { ...primary, ph: 'X', name: 'RunTask', ts: 2, dur: 2, tdur: 1 },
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
        bundle: 'main-abcdef.js',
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
  function emit(taskId, status, at) {
    now = at
    for (const listener of listeners) {
      listener({ event: 'runtime.turn.updated', payload: { taskId, data: { status, task: {} } } })
    }
  }

  emit('measured', 'started', 25)
  now = 55
  microtasks.shift()()
  emit('other', 'settled', 410)
  expect(probe.waitForSettled('other', 1000)).toBe(true)
  const settled = probe.waitForSettled('measured', 1000)
  emit('measured', 'settled', 500)
  expect(await settled).toBe(true)

  expect(probe.stop('measured')).toEqual([
    {
      status: 'started',
      observedAt: 25,
      longTaskMs: 180,
      longTaskStartMs: 20,
      afterDeliveryAt: 55,
    },
    { status: 'settled', observedAt: 500, longTaskMs: 0 },
  ])
  expect(listeners.size).toBe(0)
})
