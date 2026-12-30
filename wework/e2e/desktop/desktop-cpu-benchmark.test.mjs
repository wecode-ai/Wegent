import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopCpuMetrics, readLinuxCpuCounters } from './desktop-cpu-benchmark.mjs'
import { readNativeProcessIdentity, registeredWindowsProcessTree } from './process-identity.mjs'

test('Windows crash ownership includes native descendants and rejects detached or reused registrations', () => {
  const registration = {
    applicationPid: 1,
    capturedAt: 500,
    processes: [
      { pid: 1, source: 'electron', kind: 'application', startedAt: 100.25 },
      { pid: 2, source: 'electron', kind: 'window', startedAt: 200.75 },
      { pid: 3, source: 'host', startedAt: null },
    ],
  }
  const root = { pid: 1, parentPid: 9, startedAt: 100 }
  const window = { pid: 2, parentPid: 1, startedAt: 200 }
  const service = { pid: 3, parentPid: 1, startedAt: 300 }
  const worker = { pid: 4, parentPid: 3, startedAt: 400 }
  const capture = (...rows) => registeredWindowsProcessTree(registration, rows)
  assert.deepEqual(capture(root, window, service, worker).processes, [
    root,
    window,
    service,
    worker,
  ])
  assert.throws(() => capture(root, window, { ...service, parentPid: 9 }), /crash target 3/)
  assert.throws(() => capture(root, window, { ...service, startedAt: 501 }), /crash target 3/)
  assert.throws(() => capture(root, { ...window, startedAt: 199 }, service), /changed identity/)
})

test('reads the exact Linux process instance and second-resolution start without a ps subprocess', () => {
  const pid = process.pid
  const stat = `${pid} (renderer ) worker) S 1 2 3 4 5 6 7 8 9 10 25 5 999 999 0 0 1 0 1277`
  const read = value =>
    readNativeProcessIdentity(pid, {
      platform: 'linux',
      clock: () => ({ bootSeconds: 1700000000, ticksPerSecond: 250 }),
      readFile: () => value,
      execute: () => assert.fail('Single-process identity must not depend on ps'),
    })
  assert.deepEqual(read(stat), {
    pid,
    parentPid: 1,
    processGroupId: 2,
    instanceToken: '1277',
    startedAt: 1700000005000,
    precisionMs: 1000,
  })
  assert.equal(read(stat.replace(') S ', ') Z ')), null)
  assert.throws(() => read(stat.replace('1277', '?')), /no readable kernel start identity/)
  assert.throws(
    () => read(stat.replace(String(pid), String(pid + 1))),
    /no readable kernel start identity/
  )
})

test('reports separate CPU-time deltas across all measured threads and renderers', () => {
  const stat = '42 (renderer ) worker) S 1 2 3 4 5 6 7 8 9 10 25 5 999 999 0 0 1 0 77'
  const renderer = readLinuxCpuCounters(42, stat)
  const otherRenderer = { pid: 43, startedAt: 78, ticks: 100 }
  const executor = { pid: 44, startedAt: 79, ticks: 40 }
  const before = { Renderer: [renderer, otherRenderer], Executor: [executor] }
  const after = {
    Renderer: [
      { ...otherRenderer, ticks: 101 },
      { ...renderer, ticks: 35 },
    ],
    Executor: [{ ...executor, ticks: 48 }],
  }

  assert.deepEqual(renderer, { pid: 42, startedAt: 77, ticks: 30 })
  assert.deepEqual(desktopCpuMetrics(before, after, 100, 90), [
    { name: 'Renderer CPU time', unit: 'ms', value: 60 },
    { name: 'Executor CPU time', unit: 'ms', value: 80 },
  ])
  assert.throws(
    () =>
      desktopCpuMetrics(before, { ...after, Executor: [{ ...executor, startedAt: 80 }] }, 100, 90),
    /Executor process identity changed/
  )
})

test('counts new renderers and rejects incomplete renderer samples', () => {
  const renderer = { pid: 42, startedAt: 77, ticks: 30 }
  const executor = { pid: 44, startedAt: 79, ticks: 40 }
  const newRenderer = { pid: 45, startedAt: 91, ticks: 7 }
  const before = { Renderer: [renderer], Executor: [executor] }
  const after = {
    Renderer: [{ ...renderer, ticks: 35 }, newRenderer],
    Executor: [executor],
  }

  assert.equal(desktopCpuMetrics(before, after, 100, 90)[0].value, 120)
  assert.throws(
    () => desktopCpuMetrics(before, after, 100, 92),
    /Renderer was missing from the initial sample/
  )
  assert.throws(
    () => desktopCpuMetrics(before, { ...after, Renderer: [newRenderer] }, 100, 90),
    /Renderer process disappeared during measurement/
  )
})
