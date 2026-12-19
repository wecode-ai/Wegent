// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { stopRendererThreadTiming, summarizeRendererFunctions } from './profile-renderer.mjs'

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
  const idleAnimations = { before: { total: 0 }, after: { total: 0 } }
  const idleIpcMethods = { startedByMethod: { 'executor.backend.status': 1 } }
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
      { componentRenderDiagnostics, allocations, idleAnimations, idleIpcMethods }
    )
    const report = JSON.parse(await readFile(output, 'utf8'))
    expect(report.idleCpuWindow).toEqual(idle)
    expect(report.concurrentCpuSamples).toEqual(concurrentCpuSamples)
    expect(report.componentRenderDiagnostics).toEqual(componentRenderDiagnostics)
    expect(report.allocations).toEqual(allocations)
    expect(report.idleAnimations).toEqual(idleAnimations)
    expect(report.idleIpcMethods).toEqual(idleIpcMethods)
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
    expect(absent.idleAnimations).toBeNull()
    expect(absent.idleIpcMethods).toBeNull()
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
