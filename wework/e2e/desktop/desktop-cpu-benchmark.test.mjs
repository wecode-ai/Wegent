import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopCpuMetrics, readLinuxCpuCounters } from './desktop-cpu-benchmark.mjs'
import {
  captureOwnedProcessSnapshot,
  readNativeProcessIdentity,
  registeredWindowsProcessTree,
  verifyWindowsCrashRegistration,
} from './process-identity.mjs'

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
  const capture = (...rows) =>
    registeredWindowsProcessTree(registration, new Map(rows.map(row => [row.pid, row])))
  assert.deepEqual(capture(root, window, service, worker).processes, [
    root,
    window,
    service,
    worker,
  ])
  assert.throws(
    () => capture(root, window, { ...service, parentPid: 9 }),
    /crash target 3 outside application tree.*nativeParent=9/
  )
  assert.throws(
    () => capture(root, window, { ...service, startedAt: 501 }),
    /crash target 3 started after registration/
  )
  assert.throws(() => capture(root, { ...window, startedAt: 199 }, service), /changed identity/)
  assert.throws(
    () => capture(root, window),
    /crash target 3 absent from native snapshot.*source=host/
  )
  registration.processes.push(registration.processes[2])
  assert.throws(() => capture(root, window, service), /crash target 3 repeated/)
})

test('a missing Windows helper must be unregistered, gone from the OS and leave no descendants', async () => {
  const app = { pid: 1, source: 'electron', kind: 'application', startedAt: 100.25 }
  const helper = {
    pid: 2,
    source: 'electron',
    kind: 'utility',
    owner: { key: 'helpers' },
    startedAt: 200,
  }
  const host = { pid: 3, source: 'host', id: '3:a', owner: { id: 'workbench:a' }, startedAt: null }
  const rows = new Map([
    [1, { pid: 1, parentPid: 9, startedAt: 100 }],
    [3, { pid: 3, parentPid: 1, startedAt: 300 }],
  ])
  const capture = ({ initial = [app, helper, host], current = [app, host], alive = false } = {}) =>
    verifyWindowsCrashRegistration(
      { applicationPid: 1, capturedAt: 500, processes: initial },
      rows,
      async () => ({ applicationPid: 1, capturedAt: 600, processes: current }),
      pid => {
        assert.equal(pid, helper.pid)
        return alive
      }
    )
  const tree = await capture()
  assert.deepEqual(tree.processes, [...rows.values()])
  assert.deepEqual(tree.retiredHelperPids, [helper.pid])
  await assert.rejects(capture({ alive: true }), /exit not confirmed/)
  await assert.rejects(capture({ alive: null }), /exit not confirmed/)
  await assert.rejects(capture({ current: [app, helper, host] }), /registration changed/)
  for (const change of [
    { pid: 4 },
    { startedAt: 300 },
    { id: '3:b' },
    { owner: { id: 'workbench:b' } },
  ]) {
    await assert.rejects(
      capture({ current: [app, { ...host, ...change }] }),
      /registration changed/
    )
  }
  await assert.rejects(capture({ initial: [app, helper, helper, host] }), /absent from native/)
  await assert.rejects(
    capture({ initial: [app, { ...helper, source: 'host' }, host] }),
    /absent from native/
  )
  rows.set(4, { pid: 4, parentPid: helper.pid, startedAt: 400 })
  await assert.rejects(capture(), /missing parent 2/)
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

function linuxStat(pid, parent = 11, group = 11, start = 1000 + pid, state = 'S') {
  return `${pid} (worker )\nthread) ${state} ${parent} ${group} 3 4 5 6 7 8 9 10 25 5 999 999 0 0 1 0 ${start} 22 23`
}

function linuxSnapshot(samples, options = {}, entryErrors = new Map()) {
  let open = false
  try {
    return captureOwnedProcessSnapshot(
      { pid: 11, instanceToken: '1011' },
      {
        platform: 'linux',
        clock: () => ({ bootSeconds: 1700000000, ticksPerSecond: 100 }),
        execute: () => assert.fail('Linux tree capture must not spawn ps'),
        openDir: path => {
          assert.equal(path, '/proc')
          const entries = ['self', ...Object.keys(samples)].values()
          open = true
          return {
            readSync() {
              const { value: name } = entries.next()
              if (entryErrors.has(name)) throw entryErrors.get(name)
              return name && { name, isDirectory: () => true }
            },
            closeSync() {
              open = false
            },
          }
        },
        readFile: path => {
          const [, pid] = path.match(/^\/proc\/(\d+)\/stat$/)
          const stat = samples[pid].shift()
          if (stat instanceof Error) throw stat
          return stat
        },
        ...options,
      }
    )
  } finally {
    assert.equal(open, false, 'Interrupted captures must close /proc')
  }
}

test('Linux shutdown follows exited parents across groups and rechecks only live owned PIDs', () => {
  const root = linuxStat(11, 1)
  const service = linuxStat(33, 22, 33)
  const samples = {
    2: [linuxStat(2, 0, 0, 0)],
    11: [root, root],
    22: [linuxStat(22, 11, 11, 1022, 'Z')],
    33: [service, service],
    44: [linuxStat(44, 1)],
  }
  const { processes } = linuxSnapshot(samples)
  assert.deepEqual(
    processes.map(p => [p.pid, p.parentPid, p.processGroupId, p.instanceToken, p.exited]),
    [
      [11, 1, 11, '1011', undefined],
      [22, 11, 11, '1022', true],
      [33, 22, 33, '1033', undefined],
    ]
  )
  assert.equal(processes[2].startedAt, 1700000010000)
  for (const remaining of Object.values(samples)) assert.equal(remaining.length, 0)
})

test('Linux shutdown rejects same-second PID reuse, ownership changes and invalid identities', () => {
  const root = linuxStat(11, 1)
  const capture = next => linuxSnapshot({ 11: [root, root], 22: [linuxStat(22), next] })
  assert.throws(() => capture(linuxStat(22, 11, 11, 1023)), /changed identity/)
  assert.throws(() => capture(linuxStat(22, 12)), /changed ownership/)
  assert.throws(() => capture(linuxStat(22, 11, 12)), /changed ownership/)
  assert.throws(() => capture(linuxStat(22, 11, 0)), /kernel process group/)
  assert.throws(() => capture(linuxStat(22, 11, 11, '?')), /kernel start identity/)
  assert.throws(() => linuxSnapshot({ 11: [root, root], 22: [linuxStat(22, 11, 0)] }), /group/)
  const replacement = linuxStat(11, 1, 11, 1012)
  assert.throws(() => linuxSnapshot({ 11: [replacement, replacement] }), /changed identity/)
})

test('Linux shutdown distinguishes confirmed exits from unreadable or interrupted captures', t => {
  const error = code => Object.assign(new Error(code), { code })
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0)
    if (pid === 33) return true
    throw error(pid === 22 ? 'ESRCH' : 'EPERM')
  })
  const read = (pid, stat) =>
    readNativeProcessIdentity(pid, {
      platform: 'linux',
      clock: () => ({ bootSeconds: 1700000000, ticksPerSecond: 100 }),
      readFile: () => stat,
    })
  assert.equal(read(22, ''), null)
  assert.equal(read(22, linuxStat(22, 0, -1)), null)
  for (const pid of [33, 44]) {
    assert.throws(() => read(pid, ''), /kernel start identity/)
    assert.throws(() => read(pid, linuxStat(pid, 0, -1)), /kernel process group/)
  }
  assert.throws(() => read(22, linuxStat(22, 11, 11, '?')), /kernel start identity/)
  const root = linuxStat(11, 1)
  const tree = linuxSnapshot({
    11: [root, root],
    22: [linuxStat(22), error('ENOENT')],
    33: [linuxStat(33, 22), linuxStat(33, 22)],
  })
  assert.equal(tree.processes[1].exited, true)
  assert.equal(tree.processes[2].pid, 33)
  const duringListing = (pid, code) =>
    linuxSnapshot(
      { 11: [root, root], 22: [], 33: [linuxStat(33), linuxStat(33)] },
      {},
      new Map([
        [String(pid), Object.assign(error(code), { syscall: 'lstat', path: `/proc/${pid}` })],
      ])
    )
  assert.deepEqual(
    duringListing(22, 'ENOENT').processes.map(row => row.pid),
    [11, 33]
  )
  assert.throws(() => duringListing(22, 'EACCES'), { code: 'EACCES' })
  assert.throws(() => duringListing(11, 'ENOENT'), { code: 'ENOENT' })
  for (const code of ['EACCES', 'EINTR', 'ENOENT', 'ESRCH']) {
    assert.throws(() => linuxSnapshot({ 11: [error(code)] }), { code })
  }
  const clock = () => {
    throw error('EIO')
  }
  assert.throws(() => linuxSnapshot({}, { clock }), { code: 'EIO' })
})

test('Linux shutdown applies one deadline through the final identity check', () => {
  assert.throws(
    () =>
      linuxSnapshot(
        {},
        {
          enumerationStartedAt: 100,
          now: () => 1101,
          clock: () => assert.fail('An expired capture must not start another scan'),
        }
      ),
    { code: 'ETIMEDOUT' }
  )
  let time = 0
  const readFile = () => {
    time += 500
    return linuxStat(11, 1)
  }
  assert.throws(() => linuxSnapshot({ 11: [] }, { now: () => time, readFile }), {
    code: 'ETIMEDOUT',
  })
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
