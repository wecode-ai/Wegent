// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { expect, test } from 'vitest'
import {
  formatRendererThreadTiming,
  installTurnUpdateProbe,
  peakTenSecondCpu,
} from './profile-renderer.mjs'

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
      { ...primary, ph: 'X', name: 'RunTask', ts: 41, dur: 4, tdur: 3, args },
      { ...primary, ph: 'X', name: 'ResourceSendRequest', ts: 42, dur: 2, args },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-end', ts: 50 },
      { ...primary, ph: 'X', name: 'RunTask', ts: 51, dur: 4, tdur: 3 },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-start', ts: 60 },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 61, dur: 3, args },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-end', ts: 70 },
      { ...primary, ph: 'X', name: 'RunTask', ts: 71, dur: 4 },
    ],
  }
  expect(formatRendererThreadTiming(trace, [10])).toEqual({
    idleWindowUs: { start: 1, end: 4 },
    singleTaskWindowUs: { start: 15, end: 25 },
    concurrentConversationWindowUs: { start: 40, end: 50 },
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
      { ...primary, ph: 'X', name: 'RunTask', ts: 41, dur: 4, tdur: 3 },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-conversation-end', ts: 50, s: 't' },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-start', ts: 60, s: 't' },
      { ...worker, ph: 'X', name: 'V8.GC_MC_BACKGROUND_MARKING', ts: 61, dur: 3 },
      { ...primary, ph: 'I', name: 'wework-profile:concurrent-pending-end', ts: 70, s: 't' },
    ],
  })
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
