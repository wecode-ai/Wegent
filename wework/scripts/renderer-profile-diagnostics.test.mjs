// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  archiveRendererAssets,
  readIdleIpcMethods,
  readRendererAnimations,
  readRendererCatalogActivity,
  summarizeIdleIpcMethods,
  summarizeRendererPhaseTrace,
} from './renderer-profile-diagnostics.mjs'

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
  const animations = [
    animation('--right-panel-w'),
    unknown,
    animation('opacity', 'auto'),
    invalid,
    ...Array.from({ length: 61 }, () => animation('transform')),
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
    startedByMethod: { 'runtime.tasks.list': 1, other: 1 },
    finishedByMethod: { 'executor.health': 1, other: 1 },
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
    expect(await readIdleIpcMethods(path, window)).toEqual({ ...result, logTruncated: false })
    await writeFile(path, 'x'.repeat(16 * 1024 * 1024) + '\n' + log + '\n')
    expect(await readIdleIpcMethods(path, window)).toEqual(result)
    expect((await readIdleIpcMethods(join(directory, 'missing'), window)).unavailable).toBe(true)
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

test('IPC summaries pair log formats while preserving repeated starts, finishes and missing IDs', () => {
  const second = new Date(2026, 11, 7, 10, 0, 0).getTime()
  const native = phase =>
    `2026-12-07 10:00:00 app IPC request ${phase} request_id="private-canary" method=runtime.tasks.list params=private-canary`
  const wrapped = (phase, milliseconds) =>
    `${new Date(second + milliseconds).toISOString()} [stdout] ${native(phase)}`
  const noId = '2026-12-07 10:00:00 app IPC request started method=executor.health'
  const log = [
    native('started'),
    wrapped('started', 200),
    native('started'),
    wrapped('started', 700),
    native('finished'),
    wrapped('finished', 800),
    noId,
    `${new Date(second + 500).toISOString()} [stderr] ${noId}`,
  ].join('\n')
  const result = summarizeIdleIpcMethods(log, {
    startAtUnixMs: second,
    endAtUnixMs: second + 999,
  })
  expect(result.startedByMethod).toEqual({ 'executor.health': 2, 'runtime.tasks.list': 2 })
  expect(result.finishedByMethod).toEqual({ 'runtime.tasks.list': 1 })
  expect(result.parseableTimestampCoverage).toMatchObject({
    requestLines: 8,
    parseableRequestLines: 8,
    nativeRequestLines: 4,
    wrappedRequestLines: 4,
    unpairableRequestLines: 2,
    deduplicatedFormatLines: 3,
  })
  expect(JSON.stringify(result)).not.toMatch(/private-canary|request_id|params/)
})

test('IPC format pairs use wrapper milliseconds at both CPU window boundaries', () => {
  const second = new Date(2026, 11, 7, 10, 0, 0).getTime()
  const native =
    '2026-12-07 10:00:00 app IPC request started request_id=private-canary method=runtime.connections.host'
  const log = [499, 500, 900, 901].flatMap(milliseconds => [
    native,
    `${new Date(second + milliseconds).toISOString()} [stdout] ${native}`,
  ])
  const result = summarizeIdleIpcMethods(log.join('\n'), {
    startAtUnixMs: second + 500,
    endAtUnixMs: second + 900,
  })
  expect(result.startedByMethod).toEqual({ 'runtime.connections.host': 2 })
  expect(result.parseableTimestampCoverage.deduplicatedFormatLines).toBe(4)
  // A coarse native timestamp inside a window cannot override its precise wrapper outside it.
  const outside = summarizeIdleIpcMethods(log.slice(-2).join('\n'), {
    startAtUnixMs: second,
    endAtUnixMs: second + 900,
  })
  expect(outside.startedByMethod).toEqual({})
  expect(JSON.stringify(result)).not.toMatch(/private-canary|request_id/)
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
