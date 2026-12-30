// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { summarizeRendererGcMetadata } from './renderer-idle-gc-trace.mjs'
import {
  resolveRendererSingleTaskHotspots,
  summarizeTurnStalls,
  summarizeTurnTiming,
} from './renderer-profile-turns.mjs'
import {
  archiveRendererAssets,
  readIdleIpcMethods,
  readRendererAnimations,
  readRendererCatalogActivity,
  summarizeIdleIpcMethods,
  summarizeRendererPhaseTrace,
} from './renderer-profile-diagnostics.mjs'
import {
  createConcurrentMarkerClock,
  summarizeConcurrentCpuTrace,
} from './renderer-profile-concurrent-trace.mjs'

test('retains bounded native GC reasons and heap sizes without exporting private arguments', () => {
  const event = {
    pid: 10,
    cat: 'v8',
    name: 'MajorGC',
    ts: 12,
    args: {
      data: {
        reason: 'memory reducer',
        flags: 32,
        forced: true,
        usedHeapSizeBefore: 100,
        usedHeapSizeAfter: 60,
        authorization: 'private-canary',
      },
    },
  }
  const trace = {
    traceEvents: [
      event,
      { ...event, pid: 11 },
      { ...event, cat: 'blink.user_timing' },
      { ...event, args: { reason: 'private-canary', flags: Infinity, usedHeapSizeBefore: -1 } },
    ],
  }
  const result = summarizeRendererGcMetadata(trace, [10])
  expect(result).toEqual({
    events: 2,
    cycles: [],
    omittedCycles: 0,
    reasons: { 'memory reducer': 1, other: 1 },
    flags: { 32: 1 },
    forcedEvents: 1,
    maximumHeapBeforeBytes: 100,
    maximumHeapAfterBytes: 60,
  })
  expect(JSON.stringify(result)).not.toMatch(/private-canary|authorization|args/)
  const idle = { traceEvents: [{ ...event, ts: 1, dur: 5 }, ...trace.traceEvents] }
  expect(summarizeRendererGcMetadata(idle, [10], { start: 10, end: 20 })).toEqual(result)
  const cycle = { ...event, ph: 'X', dur: 3 }
  const samples = summarizeRendererGcMetadata(
    {
      traceEvents: [
        ...Array(33).fill(cycle),
        { ...cycle, name: 'V8.GCMark' },
        { ...cycle, ts: 21 },
      ],
    },
    [10],
    { start: 10, end: 20 }
  )
  expect(samples.cycles).toHaveLength(32)
  expect(samples.omittedCycles).toBe(1)
  expect(samples.cycles[0]).toEqual({
    type: 'MajorGC',
    offsetUs: 2,
    durationUs: 3,
    reason: 'memory reducer',
    beforeBytes: 100,
    afterBytes: 60,
  })
  expect(JSON.stringify(samples)).not.toContain('private-canary')
})

test('bounds existing concurrent marker calls and isolates a diagnostic marker failure', async () => {
  const calls = []
  let now = 10
  const clock = createConcurrentMarkerClock(
    async phase => {
      calls.push(phase)
      now += 2
      if (phase === 'concurrent-pending-end') throw new Error('private-canary')
      return true
    },
    () => now
  )
  await expect(clock.mark('concurrent-conversation-start')).resolves.toBe(true)
  expect(clock.bounds['concurrent-conversation-start']).toEqual({ beforeMs: 10, afterMs: 12 })
  await expect(clock.mark('concurrent-pending-end')).resolves.toBe(false)
  expect(clock.bounds['concurrent-pending-end']).toEqual({
    unavailable: true,
    reason: 'marker-request-failed',
  })
  expect(calls).toEqual(['concurrent-conversation-start', 'concurrent-pending-end'])
  expect(JSON.stringify(clock.bounds)).not.toContain('private-canary')
})

test('aligns the exact concurrent peak samples and excludes uncertain boundary CPU without prorating', () => {
  const bounds = Object.fromEntries(
    [
      ['concurrent-conversation-start', 0],
      ['concurrent-conversation-end', 20_004],
      ['concurrent-pending-start', 21_000],
      ['concurrent-pending-end', 41_004],
    ].map(([phase, beforeMs]) => [phase, { beforeMs, afterMs: beforeMs + 2 }])
  )
  const thread = { pid: 10, tid: 2, ph: 'X' }
  const event = (name, ts, dur, tts, tdur) => ({ ...thread, name, ts, dur, tts, tdur })
  const formatted = {
    concurrentConversationWindowUs: { start: 101_000, end: 20_105_000 },
    concurrentPendingWindowUs: { start: 21_101_000, end: 41_105_000 },
    traceEvents: [
      ...Object.entries(bounds).map(([phase, bound]) => ({
        ...thread,
        ph: 'I',
        name: `wework-profile:${phase}`,
        ts: (bound.beforeMs + 1) * 1000 + 100_000,
      })),
      event('RunTask', 11_000_000, 4_000, 200, 300),
      event('RunMicrotasks', 11_001_000, 2_000, 250, 100),
      event('RunTask', 32_000_000, 5_000, 1_000, 700),
      event('MinorGC', 32_001_000, 1_000, 1_100, 100),
      event('RunTask', 31_102_100, 500, 10_000, 400),
      event('RunTask', 41_101_500, 1_000, 20_000, 800),
      event('RunTask', 33_000_000, 1_000),
    ],
  }
  const trace = { ...summarizeRendererPhaseTrace(formatted, 'concurrent'), complete: true }
  const samples = {
    foreground: [3, 10_003, 20_003].map((time, index) => ({ time, seconds: [0, 1, 3][index] })),
    pending: [21_003, 31_003, 41_003].map((time, index) => ({ time, seconds: [3, 4, 7][index] })),
  }
  const result = summarizeConcurrentCpuTrace(trace, bounds, samples)
  expect(result.alignment.offsetUs).toEqual({ lower: 99_000, upper: 101_000, uncertainty: 2_000 })
  expect(result.peaks.pending.start).toBe(samples.pending[1])
  expect(result.peaks.pending.end).toBe(samples.pending[2])
  expect(result.peaks.pending.percent).toBe(30)
  expect(result.peaks.pending.certainTraceWindowUs).toEqual({ start: 31_104_000, end: 41_102_000 })
  expect(result.peaks.pending.possibleTraceWindowUs).toEqual({ start: 31_102_000, end: 41_104_000 })
  expect(result.peaks.pending.threadCpu.threads[0]).toMatchObject({
    observedCpuUnionUs: 700,
    gcCpuUnionUs: 100,
    boundaryEvents: 2,
    missingThreadClocks: 1,
  })
  expect(result.peaks.foreground.threadCpu.threads[0].observedCpuUnionUs).toBe(300)
  expect(trace.phases['concurrent-pending'].threadCpu.threads[0].observedCpuUnionUs).toBe(1_900)
  expect(JSON.stringify(result)).not.toMatch(/traceEvents|args|headers|private-canary/)
  const incompatible = structuredClone(bounds)
  incompatible['concurrent-pending-end'].beforeMs += 10
  incompatible['concurrent-pending-end'].afterMs += 10
  const unavailable = summarizeConcurrentCpuTrace(trace, incompatible, samples)
  expect(unavailable.alignment).toMatchObject({
    unavailable: true,
    reason: 'incompatible-clock-bounds',
  })
  expect(unavailable.selectedPeaks.pending.start).toBe(samples.pending[1])
  expect(summarizeConcurrentCpuTrace({ unavailable: true }, bounds, samples)).toMatchObject({
    unavailable: true,
    reason: 'native-trace-unavailable',
  })
})

test('animation snapshots are self-contained, bounded and never inspect animation or style values', () => {
  let calls = 0
  const forbidden = () => {
    throw new Error('private-canary')
  }
  const target = { localName: 'div', getAttribute: () => 'right-workspace-panel-shell' }
  for (const property of [
    'textContent',
    'className',
    'style',
    'href',
    'src',
    'outerHTML',
    'getBoundingClientRect',
  ])
    Object.defineProperty(target, property, { get: forbidden })
  const animation = (property, duration = 360) => ({
    transitionProperty: property,
    playState: 'running',
    get animationName() {
      return forbidden()
    },
    effect: {
      target,
      getTiming: () => ({ duration }),
      getKeyframes: forbidden,
    },
  })
  const unknown = animation('private-canary', Infinity)
  unknown.effect.target = { localName: 'private-canary', getAttribute: () => 'private-canary' }
  const invalid = animation('--right-panel-p', NaN)
  invalid.playState = 'private-canary'
  const caret = animation('opacity', 1000)
  caret.effect.target = { localName: 'span', getAttribute: () => 'composer-empty-caret' }
  const animations = [
    animation('--right-panel-w'),
    unknown,
    animation('opacity', 'auto'),
    invalid,
    caret,
    ...Array.from({ length: 60 }, () => animation('transform')),
  ]
  Object.defineProperty(animations[64], 'effect', { get: forbidden })
  const result = runInNewContext(`(${readRendererAnimations.toString()})()`, {
    document: {
      getAnimations: () => {
        calls++
        return animations
      },
    },
  })
  expect(calls).toBe(1)
  expect(result).toMatchObject({ total: 65, captured: 64, truncated: true })
  expect(result.entries[0]).toMatchObject({
    tag: 'div',
    testId: 'right-workspace-panel-shell',
    properties: ['--right-panel-w'],
    playState: 'running',
    duration: 360,
  })
  expect(result.entries[1]).toMatchObject({
    tag: 'other',
    testId: null,
    properties: [],
    propertiesAvailability: 'not-collected',
    duration: 'infinite',
  })
  expect(result.entries[2].duration).toBe('auto')
  expect(result.entries[3]).toMatchObject({ duration: 'unknown', playState: 'unknown' })
  expect(result.entries[4]).toMatchObject({ tag: 'span', testId: 'composer-empty-caret' })
  expect(Number.isFinite(result.atUnixMs)).toBe(true)
  expect(JSON.stringify(result)).not.toContain('private-canary')
  for (const document of [{}, { getAnimations: forbidden }]) {
    const unavailable = runInNewContext(`(${readRendererAnimations.toString()})()`, { document })
    expect(unavailable.unavailable).toBe(true)
    expect(Object.keys(unavailable).sort()).toEqual(['atUnixMs', 'unavailable'])
  }
})

test('IPC summaries honor CPU window boundaries, independent completions and strict safe methods', async () => {
  const window = {
    startAtUnixMs: new Date(2026, 11, 7, 10, 0, 1, 100).getTime(),
    endAtUnixMs: new Date(2026, 11, 7, 10, 0, 3).getTime(),
  }
  const line = (second, event, fields) => `2026-12-07 10:00:0${second} ${event} ${fields}`
  const log = [
    line(1, 'app IPC request started', 'method=executor.health'),
    line(2, 'app IPC request finished', 'request_id=private-canary method=executor.health'),
    line(
      3,
      'app IPC request started',
      'request_id="private-canary method=executor.health" method=runtime.tasks.list'
    ),
    line(4, 'app IPC request finished', 'method=runtime.tasks.list'),
    line(2, 'app IPC request started', 'method=private-canary params=private-canary'),
    line(2, 'app IPC request finished', 'method=private-canary response=private-canary'),
    line(2, 'callback request started', 'method=executor.health'),
    line(2, 'app IPC request received', 'method=executor.health'),
    '2026-12-07 invalid app IPC request started method=executor.health',
  ].join('\n')
  const result = summarizeIdleIpcMethods(log, window, true)
  expect(result).toMatchObject({
    ...window,
    startedByMethod: { other: 1 },
    finishedByMethod: { 'executor.health': 1, other: 1 },
    boundaryUncertainStartedByMethod: { 'executor.health': 1, 'runtime.tasks.list': 1 },
    unknownMethodStarted: 1,
    unknownMethodFinished: 1,
    logTruncated: true,
  })
  expect(result.parseableTimestampCoverage).toMatchObject({
    requestLines: 7,
    parseableRequestLines: 6,
    unparseableRequestLines: 1,
    timestampResolutionMs: 1000,
  })
  expect(JSON.stringify(result)).not.toMatch(/private-canary|request_id|params|response|pending/)
  const directory = await mkdtemp(join(tmpdir(), 'renderer-idle-ipc-'))
  try {
    const path = join(directory, 'executor.log')
    await writeFile(path, log + '\n')
    const { logCoverage, ...loaded } = await readIdleIpcMethods(path, window)
    const managedResult = {
      ...result,
      recordCoverage: { ...result.recordCoverage, framing: 'supervisor-chunks' },
    }
    expect(loaded).toEqual({ ...managedResult, logTruncated: false })
    expect(logCoverage).toMatchObject({
      complete: false,
      windowStartCovered: false,
      windowEndCovered: true,
      segmentsRead: 1,
    })
    await writeFile(path, 'x'.repeat(16 * 1024 * 1024) + '\n' + log + '\n')
    const { logCoverage: limitedCoverage, ...limited } = await readIdleIpcMethods(path, window)
    expect(limited).toEqual(managedResult)
    expect(limitedCoverage).toMatchObject({ complete: false, bytesRead: 16 * 1024 * 1024 })
    expect((await readIdleIpcMethods(join(directory, 'missing'), window)).unavailable).toBe(true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('IPC capture reads retained rotation segments under one budget and reports missing coverage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renderer-idle-ipc-rotation-'))
  const path = join(directory, 'executor.log')
  const window = {
    startAtUnixMs: Date.parse('2026-12-07T07:35:55.100Z'),
    endAtUnixMs: Date.parse('2026-12-07T07:35:55.900Z'),
  }
  const before = '2026-12-07T07:35:54.000Z [supervisor] ready\n'
  const request =
    '2026-12-07T07:35:55.500Z [stdout] 2026-12-07 07:35:55 app IPC request started method=executor.health\n'
  const after = '2026-12-07T07:35:56.000Z [supervisor] later phase\n'
  try {
    await writeFile(path, before + request + after)
    const active = await readIdleIpcMethods(path, window)
    expect(active.startedByMethod).toEqual({ 'executor.health': 1 })
    expect(active.logCoverage).toMatchObject({ complete: true, segmentsRead: 1 })
    await writeFile(path, after)
    await writeFile(`${path}.1`, before + request)
    const rotated = await readIdleIpcMethods(path, window)
    expect(rotated.startedByMethod).toEqual(active.startedByMethod)
    expect(rotated.logCoverage).toMatchObject({
      complete: true,
      segmentsRead: 2,
      bytesRead: Buffer.byteLength(before + request + after),
    })
    expect(rotated.logTruncated).toBe(false)
    await rm(`${path}.1`)
    const missing = await readIdleIpcMethods(path, window)
    expect(missing.startedByMethod).toEqual({})
    expect(missing.logCoverage).toMatchObject({
      complete: false,
      windowStartCovered: false,
      windowEndCovered: true,
      missingSegments: [1, 2, 3],
    })
    expect(JSON.stringify(missing)).not.toContain(directory)
    // Buffered native timestamps do not extend the retained chunk-arrival window backwards.
    await writeFile(
      path,
      '2026-12-07T07:35:56.000Z [stdout] 2026-12-07 07:35:54 app IPC request started method=executor.health\n' +
        '2026-12-07 07:35:54 app IPC request started method=executor.health\n'
    )
    const delayed = await readIdleIpcMethods(path, window)
    expect(delayed.startedByMethod).toEqual({})
    expect(delayed.logCoverage).toMatchObject({ complete: false, windowStartCovered: false })
    // A file moved from active to a retained name during capture must not be read twice.
    await writeFile(path, request + after)
    await link(path, `${path}.1`)
    await writeFile(`${path}.2`, before)
    const repeatedIdentity = await readIdleIpcMethods(path, window)
    expect(repeatedIdentity.startedByMethod).toEqual({ 'executor.health': 1 })
    expect(repeatedIdentity.logCoverage).toMatchObject({
      complete: false,
      segmentsRead: 2,
      changedSegments: [1],
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('IPC summaries use real supervisor UTC wrappers and retain native fallback coverage', () => {
  const window = {
    startAtUnixMs: Date.parse('2026-12-07T07:35:55.500Z'),
    endAtUnixMs: Date.parse('2026-12-07T07:35:55.900Z'),
  }
  const log = [
    '2026-12-07T07:35:55.499Z [stdout] 2026-12-07 07:35:55 app IPC request started method=runtime.connections.host',
    '2026-12-07T07:35:55.507Z [stdout] 2026-12-07 07:35:55 app IPC request started request_id=private-canary method=runtime.connections.host',
    '2026-12-07T07:35:55.600Z [stderr] 2026-12-07 07:35:55 app IPC request finished method=runtime.connections.packages response=private-canary',
    '2026-12-07T07:35:55.900Z [stdout] 2026-12-07 07:35:55 app IPC request started method=runtime.coordination.contexts',
    '2026-12-07T07:35:55.901Z [stdout] 2026-12-07 07:35:55 app IPC request finished method=runtime.coordination.contexts',
  ]
  const result = summarizeIdleIpcMethods(log.join('\n'), window)
  expect(result.startedByMethod).toEqual({
    'runtime.connections.host': 1,
    'runtime.coordination.contexts': 1,
  })
  expect(result.finishedByMethod).toEqual({ 'runtime.connections.packages': 1 })
  expect(result.parseableTimestampCoverage).toMatchObject({
    requestLines: 5,
    wrappedRequestLines: 5,
    nativeRequestLines: 0,
    timestampResolutionMs: 1,
    timezone: 'UTC',
  })
  const mixed = summarizeIdleIpcMethods(
    log.join('\n') + '\n2026-12-07 07:35:55 app IPC request started method=executor.health',
    window
  )
  expect(mixed.parseableTimestampCoverage).toMatchObject({
    wrappedRequestLines: 5,
    nativeRequestLines: 1,
    timestampResolutionMs: 1000,
    timezone: 'mixed',
  })
  expect(JSON.stringify(mixed)).not.toMatch(/private-canary|request_id|response/)
})

test('managed IPC summaries preserve physical records sharing an ID within supervisor chunks', () => {
  const second = new Date(2026, 11, 7, 10, 0, 0).getTime()
  const native = phase =>
    `2026-12-07 10:00:00 app IPC request ${phase} request_id="private-canary" method=runtime.tasks.list params=private-canary`
  const wrapped = (phase, milliseconds) =>
    `${new Date(second + milliseconds).toISOString()} [stdout] ${native(phase)}`
  const noId = '2026-12-07 10:00:00 app IPC request started method=executor.health'
  const log = [
    wrapped('started', 200),
    native('started'),
    wrapped('started', 700),
    native('started'),
    wrapped('finished', 800),
    native('finished'),
    `${new Date(second + 500).toISOString()} [stderr] ${noId}`,
    noId,
  ].join('\n')
  const result = summarizeIdleIpcMethods(
    log,
    { startAtUnixMs: second, endAtUnixMs: second + 999 },
    false,
    { supervisorChunks: true }
  )
  expect(result.startedByMethod).toEqual({ 'executor.health': 2, 'runtime.tasks.list': 4 })
  expect(result.finishedByMethod).toEqual({ 'runtime.tasks.list': 2 })
  expect(result.parseableTimestampCoverage).toMatchObject({
    requestLines: 8,
    parseableRequestLines: 8,
    nativeRequestLines: 0,
    wrappedRequestLines: 4,
    inheritedChunkRequestLines: 4,
  })
  expect(JSON.stringify(result)).not.toMatch(/private-canary|request_id|params/)
})

test('managed IPC summaries inherit one chunk timestamp without guessing split record contents', () => {
  const second = new Date(2026, 11, 7, 10, 0, 0).getTime()
  const native =
    '2026-12-07 10:00:00 app IPC request started request_id=private-canary method=runtime.connections.host'
  // RotatingLog prefixes each trimmed data chunk, rather than framing its individual records.
  const serialize = chunks =>
    chunks
      .map(([at, text]) => `${new Date(second + at).toISOString()} [stdout] ${text.trimEnd()}\n`)
      .join('')
  const summarize = chunks =>
    summarizeIdleIpcMethods(
      serialize(chunks),
      { startAtUnixMs: second + 100, endAtUnixMs: second + 900 },
      false,
      { supervisorChunks: true }
    )
  const together = summarize([[200, `${native}\n${native}\n`]])
  const separately = summarize([
    [200, native + '\n'],
    [300, native + '\n'],
  ])
  expect(together.startedByMethod).toEqual({ 'runtime.connections.host': 2 })
  expect(separately.startedByMethod).toEqual(together.startedByMethod)
  expect(together.parseableTimestampCoverage.inheritedChunkRequestLines).toBe(1)
  expect(separately.parseableTimestampCoverage.inheritedChunkRequestLines).toBe(0)
  const splitAt = native.indexOf('started') + 3
  const split = summarize([
    [200, native.slice(0, splitAt)],
    [300, native.slice(splitAt)],
  ])
  expect(split.startedByMethod).toEqual({})
  expect(split.recordCoverage).toMatchObject({
    framing: 'supervisor-chunks',
    framingGuaranteed: false,
    countsAreLowerBounds: true,
    wrapperTimestampMeaning: 'chunk-arrival',
  })
  expect(JSON.stringify([together, separately, split])).not.toMatch(/private-canary|request_id/)
})

test('native-only IPC seconds remain uncertain at CPU window boundaries', () => {
  const second = new Date(2026, 11, 7, 10, 0, 0).getTime()
  const native = '2026-12-07 10:00:00 app IPC request started method=executor.health'
  const log = [
    native,
    ...[99, 100, 900, 901].map(at => `${new Date(second + at).toISOString()} [stdout] ${native}`),
  ].join('\n')
  const result = summarizeIdleIpcMethods(log, {
    startAtUnixMs: second + 100,
    endAtUnixMs: second + 900,
  })
  expect(result.startedByMethod).toEqual({ 'executor.health': 2 })
  expect(result.boundaryUncertainStartedByMethod).toEqual({ 'executor.health': 1 })
  expect(result.parseableTimestampCoverage).toMatchObject({
    timestampResolutionMs: 1000,
    timezone: 'mixed',
  })
})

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

test('bounds time off CPU when the turn mark has no usable thread clock', () => {
  const task = { ts: 1000, dur: 211686, tts: 500, tdur: 9411 }
  for (const tts of [undefined, 499, 10000]) {
    expect(summarizeTurnTiming(task, { ts: 184412, tts })).toMatchObject({
      beforeMarkCpuMs: null,
      afterMarkCpuMs: null,
      minBeforeMarkOffCpuMs: 174.001,
    })
  }
})

test('unions same-thread CPU slices and retains terminal work when a phase trace is capped', () => {
  const thread = { pid: 10, tid: 2, ph: 'X' }
  const event = (name, ts, dur, tts, tdur) => ({ ...thread, name, ts, dur, tts, tdur })
  const traceEvents = [
    { ...thread, ph: 'I', name: 'wework-profile:turn-started', ts: 2, tts: 101 },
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
  expect(result.traceEvents).toContainEqual(event('RunMicrotasks', 3, 5, 102, 3))
  expect(result.turnTasks[1].task).toEqual(event('RunTask', 30_000, 10, 30_000, 7))
  expect(result.traceEvents).toContainEqual(event('RunMicrotasks', 30_001, 9, 30_001, 6))
  expect(result.turnTasks[0].threadCpu.threads[0].observedCpuUnionUs).toBe(5)
  expect(result.turnTasks[0].timing).toMatchObject({
    beforeMarkMs: 0.001,
    afterMarkMs: 0.007,
    beforeMarkCpuMs: 0.001,
    afterMarkCpuMs: 0.004,
  })
  expect(result.turnTasks[1].timing).toMatchObject({
    beforeMarkCpuMs: null,
    afterMarkCpuMs: null,
  })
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
    await writeFile(join(assets, 'long-frame-A1b2C3d4.js'), javascript)
    await writeFile(join(assets, 'stream-A1b2C3d4.js'), javascript)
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
        singleTaskHotspots: [{ bundle: 'stream-A1b2C3d4.js' }, { bundle: '../private.js' }],
        concurrentLongFrames: {
          pending: [
            { scripts: [{ source: 'long-frame-A1b2C3d4.js' }, { source: '../private.js' }] },
          ],
        },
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
      files: [javascript, map, javascript, javascript, javascript].map((content, index) => ({
        name: [
          'assets/main-A1b2C3d4.js',
          'assets/main-A1b2C3d4.js.map',
          'assets/secondary-A1b2C3d4.js',
          'assets/stream-A1b2C3d4.js',
          'assets/long-frame-A1b2C3d4.js',
        ][index],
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
      files: 5,
      bytes: Buffer.byteLength(javascript) * 4 + Buffer.byteLength(map),
    })
    expect(await readdir(join(archived, 'assets'))).toEqual([
      'long-frame-A1b2C3d4.js',
      'main-A1b2C3d4.js',
      'main-A1b2C3d4.js.map',
      'secondary-A1b2C3d4.js',
      'stream-A1b2C3d4.js',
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

test('reports early CPU hotspots and cross-thread activity before trace truncation', async () => {
  const thread = { pid: 1, tid: 2 }
  const task = { ...thread, name: 'RunTask', ph: 'X', ts: 0, dur: 102760, tdur: 4103 }
  const callback = {
    ...task,
    name: 'FunctionCall',
    ts: 2378,
    dur: 99837,
    tdur: 1759,
    bundle: 'early.js',
    line: 9,
    column: 12,
  }
  const report = summarizeRendererPhaseTrace(
    {
      singleTaskWindowUs: { start: 0, end: 130000 },
      traceEvents: [
        { ...thread, name: 'thread_name', ph: 'M', args: { name: 'CrRendererMain' } },
        callback,
        ...Array.from({ length: 20000 }, (_, i) => ({ ...task, ts: 103000 + i, dur: 1, tdur: 1 })),
      ],
    },
    'single-task'
  )
  expect(report.traceEvents).not.toContain(callback)
  expect(await resolveRendererSingleTaskHotspots(report, () => null)).toMatchObject([
    { bundle: 'early.js', cpuUs: 1759, calls: 1 },
  ])
  const stalls = summarizeTurnStalls(
    [{ task }, { task: { ...task } }],
    [
      task,
      callback,
      { ...task, ts: 6000, dur: 41000, tdur: 2200, name: 'MajorGC' },
      { ...task, ts: 0, tid: 3, dur: 90000, name: 'MajorGC' },
      { ...task, ts: 102761, dur: 4, tdur: 2 },
      { ...task, ts: 103000, dur: 120000, tdur: 2700 },
      { ...task, ts: 500000, dur: 140000, tdur: 2900 },
      { ...task, ts: -2000, dur: 1800, tdur: undefined },
    ],
    [
      task,
      callback,
      { ...task, ts: 3000, tid: 3, dur: 4, tdur: 1 },
      { ...task, ts: 4000, dur: 80000, tdur: 500 },
      { ...task, ts: 4001, dur: 79999, tdur: 600 },
      { ...task, ts: 5000, dur: 90000, tdur: undefined },
      { ...task, ts: 6000, pid: 9, dur: 99000, tdur: 1 },
      { ...task, ts: 102214, pid: 9, dur: 1, name: 'private' },
    ]
  )
  expect(stalls).toHaveLength(1)
  expect(stalls[0]).toMatchObject({
    gapUs: 98078,
    longestBefore: { offsetUs: -2000, wallUs: 1800, threadCpuUs: null },
    longestAfter: { offsetUs: 103000, wallUs: 120000, threadCpuUs: 2700 },
    longestGc: { offsetUs: 6000, wallUs: 41000, threadCpuUs: 2200 },
    threadCpuUs: 1759,
    largestSliceGaps: {
      main: { offsetUs: 1622, wallUs: 80000, threadCpuUs: 500, gapUs: 79500 },
      otherRendererThreads: { offsetUs: 622, gapUs: 3 },
      otherProcesses: null,
    },
    bundle: 'early.js',
    line: 9,
    column: 12,
  })
  expect(stalls[0].sliceStartsByDecile[0].otherRendererThreads).toBe(1)
  expect(stalls[0].sliceStartsByDecile[9].otherProcesses).toBe(1)
  expect(JSON.stringify(stalls)).not.toContain('private')
})
