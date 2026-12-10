// @vitest-environment node

import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { until } from '../e2e/desktop/modules/plugin-regression-fixture.mjs'
import {
  assertReconcileSchedule,
  bindReconcileRuntime,
  reconcilePeriodMs,
  settleReconcileBaselines,
  settleRetainedPluginBaseline,
  waitForReconcileSchedule,
} from '../e2e/desktop/modules/plugin-reconcile-schedule.mjs'
import {
  assertBuiltinLifecycleSnapshot,
  assertBuiltinOfflineSnapshot,
  builtinRegistrationDeadline,
  cloudRegistrationReadiness,
  completedBuiltinRegistration,
  registrationPluginAcknowledgement,
  pluginRequestDrained,
} from '../e2e/desktop/scenarios/plugin-periodic-reconcile-builtins.mjs'

function timerFixture(periodMs = 90_000, start = 0) {
  const context = { connection_id: 'connection', runtime_instance_id: 'runtime' }
  const point = at => ({ ...context, at_ms: at, elapsed_ms: at - start })
  const schedule = {
    ...point(start),
    schedule_id: 'schedule',
    period_ms: periodMs,
    next_due_ms: start + periodMs,
    next_due_elapsed_ms: periodMs,
    ticks: new Map(),
  }
  const connection = { schedule, workerId: null, sequenceId: null }
  const runtime = {
    schedules: new Map([['schedule', schedule]]),
    workers: new Map(),
    sequences: new Map(),
    phases: new Map(),
    connections: new Map([['connection', connection]]),
    async refresh() {},
  }
  const baseline = {
    registeredAt: start,
    scheduleId: 'schedule',
    connectionId: 'connection',
    periodMs,
  }
  const phase = (id, name, at, finishedAt) => {
    const value = {
      started: {
        ...point(at),
        sequence_id: id,
        phase: name,
        timeout_ms: name === 'builtin' ? 30_000 : 130_000,
      },
    }
    if (finishedAt !== undefined) value.finished = point(finishedAt)
    runtime.sequences.get(id).phases.set(name, value)
    runtime.phases.set(`${id}-${name}`, value)
    return value
  }
  const worker = (id, at, finishedAt, firstPhase = 'account') => {
    const value = { admitted: { ...point(at), worker_id: id } }
    if (finishedAt !== undefined) value.released = point(finishedAt)
    runtime.workers.set(id, value)
    runtime.sequences.set(id, {
      started: { ...point(at), trigger: 'periodic', worker_id: id },
      phases: new Map(),
    })
    connection.sequenceId = id
    connection.workerId = finishedAt === undefined ? id : null
    phase(id, firstPhase, at, finishedAt)
    return value
  }
  const release = (id, at) => {
    runtime.workers.get(id).released = point(at)
    if (connection.workerId === id) connection.workerId = null
    const current = runtime.sequences.get(id).phases
    const phase = current.get('account') ?? current.get('builtin')
    phase.finished = point(at)
  }
  const tick = (number, at, outcome, workerId = null) => {
    const prior = schedule.ticks.get(number - 1)
    const value = {
      ...point(at),
      tick: number,
      period_ms: periodMs,
      outcome,
      worker_id: workerId,
      admission_at_ms: at,
      admission_elapsed_ms: at - start,
      due_elapsed_ms: prior?.next_due_elapsed_ms ?? schedule.next_due_elapsed_ms,
      next_due_ms: at + periodMs,
      next_due_elapsed_ms: at - start + periodMs,
    }
    schedule.ticks.set(number, value)
    return value
  }
  return {
    runtime,
    baseline,
    schedule,
    worker,
    release,
    phase,
    tick,
    request: (id, at) => ({
      at,
      trigger: 'periodic',
      reconcile: true,
      requestIdFingerprint: `${id}-account`,
    }),
  }
}

test.each(['/api/plugins/builtin/reconcile', '/api/plugins/installed/sync-device'])(
  'a cancelled forwarded request at %s stays undrained until its actual Backend task finishes',
  path => {
    const entry = {
      path,
      forwarded: true,
      cancelled: true,
      requestIdFingerprint: 'opaque-request',
    }
    const completion = { started: new Map(), finished: new Map() }
    expect(pluginRequestDrained(entry, completion, 42)).toBe(false)
    completion.started.set(entry.requestIdFingerprint, { userId: 1, deviceRecordId: 42 })
    expect(pluginRequestDrained(entry, completion, 42)).toBe(false)
    completion.finished.set(entry.requestIdFingerprint, { userId: 1, deviceRecordId: 42 })
    expect(pluginRequestDrained(entry, completion, 42)).toBe(true)
    expect(pluginRequestDrained({ ...entry, forwarded: false }, { finished: new Map() }, 42)).toBe(
      true
    )
    expect(() => pluginRequestDrained(entry, completion, 43)).toThrow('another Device')
  }
)

test('requires the restarted cloud registration ACK and a heartbeat from that connection', () => {
  const baseline = {
    registrationCount: 1,
    heartbeatCount: 1,
    spawnedAt: 100,
    deviceId: 'cloud-runtime',
    runtimeInstanceId: 'persistent-instance',
    deviceRecordId: 76,
  }
  const previous = {
    at: 10,
    acknowledgedAt: 11,
    deviceId: baseline.deviceId,
    runtimeInstanceId: baseline.runtimeInstanceId,
    deviceRecordId: baseline.deviceRecordId,
  }
  const observation = {
    registrations: [previous],
    heartbeats: [{ at: 90, deviceId: baseline.deviceId }],
  }
  expect(cloudRegistrationReadiness(observation, baseline)).toBeNull()
  const registration = { ...previous, at: 110, acknowledgedAt: undefined }
  observation.registrations.push(registration)
  expect(cloudRegistrationReadiness(observation, baseline)).toBeNull()
  observation.heartbeats.push({ at: 115, deviceId: baseline.deviceId })
  expect(cloudRegistrationReadiness(observation, baseline)).toBeNull()
  registration.acknowledgedAt = 120
  expect(cloudRegistrationReadiness(observation, baseline)).toBeNull()
  const heartbeat = { at: 121, deviceId: baseline.deviceId }
  observation.heartbeats.push(heartbeat)
  expect(cloudRegistrationReadiness(observation, baseline)).toEqual({ registration, heartbeat })
  expect(builtinRegistrationDeadline(registration, 90_000)).toBe(90_120)
  expect(() => builtinRegistrationDeadline({ at: 110 }, 90_000)).toThrow('real successful ACK')
  registration.deviceRecordId = 77
  expect(cloudRegistrationReadiness(observation, baseline)).toBeNull()
})

test.each(['account-failed', 'missing-repair', 'duplicate-builtin', 'late'])(
  'rejects an incomplete registration delivery chain: %s',
  fault => {
    const registration = { at: 100, acknowledgedAt: 120 }
    const request = {
      path: '/api/plugins/installed/sync-device',
      reconcile: true,
      trigger: 'registration',
      at: 121,
      completedAt: 150,
      statusCode: 200,
    }
    const observation = { registrations: [registration], writes: [], reconciliations: [request] }
    const runtime = registrationRuntime(registration)
    expect(completedBuiltinRegistration(observation, registration, 90_000, runtime)).toEqual({
      registration,
      builtin: { entryPoint: request.path },
      request,
      deadline: 90_120,
      firstPeriodicAt: 90_120,
    })
    if (fault === 'account-failed') request.statusCode = 503
    if (fault === 'missing-repair') request.reconcile = false
    if (fault === 'duplicate-builtin')
      observation.writes.push({
        path: '/api/plugins/builtin/reconcile',
        trigger: 'registration',
        at: 122,
      })
    if (fault === 'late') request.completedAt = 90_120
    expect(() => completedBuiltinRegistration(observation, registration, 90_000, runtime)).toThrow()
  }
)

test('uses actual Runtime ticks despite variable HTTP arrival latency', () => {
  const target = timerFixture()
  target.worker('first', 90_000, 91_000)
  target.tick(1, 90_000, 'admitted', 'first')
  target.worker('second', 180_000)
  const second = target.tick(2, 180_000, 'admitted', 'second')
  const request = target.request('second', 180_057)
  expect(request.at - 90_163).toBe(89_894)
  expect(assertReconcileSchedule(target, request)).toMatchObject({ ticks: 2, elapsedMs: 180_000 })
  for (const elapsed of [179_990, 226_001]) {
    second.elapsed_ms = elapsed
    expect(() => assertReconcileSchedule(target, request)).toThrow('observed due time')
  }
})

test('does not credit a later admitted tick when the first eligible tick skipped reconciliation', () => {
  const target = timerFixture()
  target.recoveryStartedAt = 60_000
  target.worker('first', 90_000, 91_000)
  target.tick(1, 90_000, 'admitted', 'first')
  target.worker('second', 180_000)
  target.tick(2, 180_000, 'admitted', 'second')
  expect(() => assertReconcileSchedule(target, target.request('second', 180_010))).toThrow(
    'first admitted'
  )
})

test('does not substitute a reconnect for the first successful builtin registration', () => {
  const registration = { at: 100, acknowledgedAt: 120 }
  const next = { at: 200, acknowledgedAt: 220 }
  const observation = {
    registrations: [registration, next],
    writes: [],
    reconciliations: [
      {
        path: '/api/plugins/installed/sync-device',
        reconcile: true,
        trigger: 'registration',
        at: 231,
        completedAt: 250,
        statusCode: 200,
      },
    ],
  }
  const runtime = registrationRuntime(registration)
  expect(completedBuiltinRegistration(observation, registration, 90_000, runtime)).toBeNull()
  observation.reconciliations.unshift({
    path: '/api/plugins/installed/sync-device',
    reconcile: true,
    trigger: 'registration',
    at: 151,
    completedAt: 201,
    statusCode: 200,
  })
  expect(() => completedBuiltinRegistration(observation, registration, 90_000, runtime)).toThrow(
    'another registration'
  )
  observation.reconciliations[0].completedAt = 180
  runtime.forRegistration = () => ({ at_ms: 220, next_due_ms: 90_220 })
  expect(() => completedBuiltinRegistration(observation, registration, 90_000, runtime)).toThrow(
    'selected registration'
  )
})

test('rejects a reconnect between registration selection and Runtime schedule binding', async () => {
  const selected = { acknowledgedAt: 120, runtimeInstanceId: 'runtime' }
  const target = timerFixture()
  target.observation = { registrations: [selected, { acknowledgedAt: 220 }] }
  target.baseline.registrationCount = 1
  await expect(bindReconcileRuntime(target, selected, 1_000)).rejects.toThrow(
    'replaced the selected registration'
  )
})

test('ignores later healthy timer admissions when validating the captured first repair', () => {
  const target = timerFixture()
  target.recoveryStartedAt = 60_000
  target.worker('first', 90_000, 91_000)
  target.tick(1, 90_000, 'admitted', 'first')
  target.worker('healthy', 180_000)
  target.tick(2, 180_000, 'admitted', 'healthy')
  expect(assertReconcileSchedule(target, target.request('first', 90_010))).toMatchObject({
    ticks: 1,
  })
})

test.each([
  ['runtime-electron-1158a1f5cfade9be8b5115d48295a30655c3123cefb884cae1213433cef09238', 92_000],
  ['runtime-74104ecab9931d65e22d24b1', 106_000],
])('matches the stable Executor period for the observed Runtime %s', (runtimeId, expected) => {
  expect(reconcilePeriodMs(runtimeId)).toBe(expected)
})

function skippedHistory(periodMs, releaseAt, firstHttpAt = periodMs) {
  const target = timerFixture(periodMs)
  const first = target.worker('first', periodMs, releaseAt)
  target.tick(1, periodMs, 'admitted', 'first')
  target.tick(2, periodMs * 2, 'busy')
  target.worker('second', periodMs * 3)
  target.tick(3, periodMs * 3, 'admitted', 'second')
  const firstRequest = target.request('first', firstHttpAt)
  const request = target.request('second', periodMs * 3 + 5_000)
  return { target, first, firstRequest, request }
}

test('rejects a missing free 214-second tick for the actual 107-second period', () => {
  const { target, first, request } = skippedHistory(107_000, 200_000)
  expect(() => assertReconcileSchedule(target, request)).toThrow('guard spanning that actual tick')
  first.released.elapsed_ms = 220_000
  expect(assertReconcileSchedule(target, request)).toMatchObject({ ticks: 3, elapsedMs: 321_000 })
})

test('accepts the real busy 180-second tick despite a five-second HTTP arrival delay', () => {
  const { target, firstRequest, request } = skippedHistory(90_000, 182_000, 95_000)
  expect(firstRequest.at).toBe(95_000)
  expect(assertReconcileSchedule(target, request)).toMatchObject({ ticks: 3, elapsedMs: 270_000 })
})

test.each(['early-release', 'overlapping-guard', 'manual-sequence', 'missing-tick'])(
  'rejects unproved timer skips: %s',
  fault => {
    const { target, first, request } = skippedHistory(90_000, 220_000)
    expect(assertReconcileSchedule(target, request).ticks).toBe(3)
    if (fault === 'early-release') first.released.elapsed_ms = 179_999
    if (fault === 'overlapping-guard') first.released.elapsed_ms = 270_001
    if (fault === 'manual-sequence')
      target.runtime.sequences.get('first').started.trigger = 'e2e-duplicate'
    if (fault === 'missing-tick') target.schedule.ticks.delete(2)
    expect(() => assertReconcileSchedule(target, request)).toThrow()
  }
)

test.each(['version', 'checksum', 'releaseId', 'pluginId', 'enabled', 'identity', 'late-ack'])(
  'binds registration delivery to the observed package and early ACK even after a later generation: %s',
  fault => {
    const expected = {
      id: 75,
      pluginId: 11,
      releaseId: 22,
      version: '2.0.0',
      checksum: 'sha256:expected',
      enabled: false,
    }
    const registration = {
      at: 80,
      acknowledgedAt: 90,
      deviceRecordId: 73,
      deviceRouteId: 'runtime-route',
      runtimeInstanceId: 'runtime-instance',
      namespace: '/local-executor,',
    }
    const request = {
      at: 100,
      completedAt: 200,
      deviceId: registration.deviceRouteId,
      trigger: 'registration',
    }
    const window = { registration, request, deadline: 400, firstPeriodicAt: 400 }
    const capability = {
      at: 110,
      id: '6',
      namespace: '/local-executor,',
      deviceId: request.deviceId,
      scope: 'plugins',
      pluginIds: ['75'],
      pluginPackages: { 75: { ...expected } },
      pluginSync: { version: 2, generation: 31, complete: true },
    }
    const acknowledgement = { ...capability, at: 120, success: true }
    const later = {
      ...capability,
      at: 300,
      id: '7',
      pluginSync: { version: 2, generation: 32, complete: true },
    }
    const observation = {
      registrations: [registration],
      reconciliations: [request],
      capabilities: [capability, later],
      acknowledgements: [acknowledgement, { ...later, at: 310, success: true }],
    }
    expect(registrationPluginAcknowledgement(observation, window, expected)).toBe(acknowledgement)
    if (fault === 'identity') capability.pluginIds = ['76']
    else if (fault === 'late-ack') acknowledgement.at = 201
    else capability.pluginPackages[75][fault] = 'different'
    expect(registrationPluginAcknowledgement(observation, window, expected)).toBeNull()
  }
)

function registrationRuntime(registration) {
  return {
    forRegistration: selected =>
      selected === registration
        ? {
            at_ms: registration.acknowledgedAt,
            runtime_instance_id: registration.runtimeInstanceId,
            next_due_ms: registration.acknowledgedAt + 90_000,
          }
        : null,
  }
}

function deferredRegistrationFixture() {
  const registration = {
    at: 80,
    acknowledgedAt: 90,
    deviceRecordId: 73,
    deviceRouteId: 'runtime-route',
    runtimeInstanceId: 'runtime-instance',
    namespace: '/local-executor,',
  }
  const request = {
    at: 100,
    completedAt: 200,
    deviceId: registration.deviceRouteId,
    trigger: 'registration',
  }
  const expected = {
    id: 75,
    pluginId: 11,
    releaseId: 22,
    version: '2.0.0',
    checksum: 'sha256:expected',
    enabled: false,
  }
  const capability = {
    at: 210,
    namespace: registration.namespace,
    id: '3',
    deviceId: request.deviceId,
    scope: 'all',
    mode: 'replace',
    pluginSync: { version: 2, generation: 31, complete: true },
    pluginIds: ['75'],
    pluginPackages: { 75: { ...expected } },
  }
  const acknowledgement = { ...capability, at: 220, success: true }
  return {
    expected,
    capability,
    acknowledgement,
    window: { registration, request, deadline: 400, firstPeriodicAt: 350 },
    observation: {
      registrations: [registration],
      reconciliations: [request],
      capabilities: [capability],
      acknowledgements: [acknowledgement],
    },
  }
}

test.each(['before-http', 'after-http'])(
  'accepts the exact deferred registration snapshot and ACK %s',
  timing => {
    const fixture = deferredRegistrationFixture()
    if (timing === 'before-http') {
      fixture.capability.at = 95
      fixture.acknowledgement.at = 96
    }
    expect(
      registrationPluginAcknowledgement(fixture.observation, fixture.window, fixture.expected)
    ).toBe(fixture.acknowledgement)
  }
)

test.each([
  'namespace',
  'route',
  'generation',
  'ack-scope',
  'partial-snapshot',
  'merge',
  'before-registration',
  'timer-ack',
  'periodic-ack',
  'manual-sync-ack',
  'next-registration-ack',
])('rejects deferred delivery outside the exact registration boundary: %s', fault => {
  const fixture = deferredRegistrationFixture()
  const { observation, window, capability, acknowledgement } = fixture
  expect(registrationPluginAcknowledgement(observation, window, fixture.expected)).toBe(
    acknowledgement
  )
  if (fault === 'namespace') capability.namespace = '/other-runtime,'
  if (fault === 'route') capability.deviceId = 'other-route'
  if (fault === 'generation')
    acknowledgement.pluginSync = { ...capability.pluginSync, generation: 32 }
  if (fault === 'ack-scope') acknowledgement.scope = 'plugins'
  if (fault === 'partial-snapshot')
    capability.pluginSync = { ...capability.pluginSync, complete: false }
  if (fault === 'merge') capability.mode = 'merge'
  if (fault === 'before-registration') capability.at = 89
  if (fault === 'timer-ack') window.firstPeriodicAt = acknowledgement.at
  if (fault === 'periodic-ack' || fault === 'manual-sync-ack')
    observation.reconciliations.push({
      at: 215,
      deviceId: window.request.deviceId,
      trigger: fault === 'periodic-ack' ? 'periodic' : 'e2e-duplicate',
    })
  if (fault === 'next-registration-ack')
    observation.registrations.push({ ...window.registration, at: 215, acknowledgedAt: 216 })
  expect(registrationPluginAcknowledgement(observation, window, fixture.expected)).toBeNull()
})

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'plugin-reconcile-baseline-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'capabilities'))
  const retained = { installedId: 75 }
  const before = {
    managed: true,
    installed_plugin_id: 75,
    name: 'retained',
    checksum: 'sha256:unchanged',
    enabled: true,
    component_states: { 'skill:retained': true },
    runtime: { codex_link: '/unchanged/plugin' },
    plugin_sync_generation: 25,
  }
  const request = {
    at: 200,
    namespace: '/local-executor,',
    id: '6',
    pluginIds: ['74', '75'],
    pluginSync: { version: 2, generation: 31, complete: true },
  }
  const acknowledgement = { ...request, at: 210, success: true }
  const timer = timerFixture(90_000, 1000)
  const target = {
    ...timer,
    home,
    kind: 'app',
    retainedBefore: before,
    baseline: { ...timer.baseline, retained: before },
    observation: { capabilities: [request], acknowledgements: [acknowledgement] },
  }
  let writes = 0
  async function write(plugin) {
    const temporary = join(home, `capabilities/manifest-${++writes}.tmp`)
    await writeFile(temporary, JSON.stringify({ plugins: { retained: plugin } }))
    await rename(temporary, join(home, 'capabilities/manifest-v2.json'))
  }
  await write({ ...before, plugin_sync_generation: 31 })
  return { target, retained, before, acknowledgement, write, timer }
}

test('uses an acknowledged full sync that occurred while aligning another Runtime window', async () => {
  const { target, retained, before, acknowledgement } = await fixture()
  const settled = await settleRetainedPluginBaseline(target, retained, 1000)
  expect(target.baseline.retained.plugin_sync_generation).toBe(25)
  expect(settled.plugin).toEqual({ ...before, plugin_sync_generation: 31 })
  expect(settled.acknowledgement).toEqual(acknowledgement)
})

test('does not accept unacknowledged ordering metadata as the recovery baseline', async () => {
  const { target, retained } = await fixture()
  target.observation.acknowledgements = []
  await expect(settleRetainedPluginBaseline(target, retained, 1)).rejects.toThrow(
    'retained plugin baseline did not settle'
  )
})

test('revalidates every timer window after asynchronous baseline settlement', async () => {
  const first = await fixture()
  const second = await fixture()
  const targets = [first.target, second.target]
  let now = 1000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  for (const target of targets) {
    target.baseline.registeredAt = now
    target.baseline.scheduledAt = now
    target.observation.reconciliations = []
  }
  const capabilities = second.target.observation.capabilities
  let advanced = false
  Object.defineProperty(second.target.observation, 'capabilities', {
    get() {
      if (!advanced) {
        advanced = true
        now = 61_001
        const timer = setTimeout(async () => {
          now = 91_001
          for (const item of [first, second]) {
            const { target } = item
            target.worker('timer-sync', 91_000, 91_001)
            target.tick(1, 91_000, 'admitted', 'timer-sync')
            target.observation.reconciliations.push({
              at: 91_000,
              completedAt: 91_001,
              trigger: 'periodic',
            })
            const request = {
              ...capabilities[0],
              at: 91_000,
              id: 'timer-sync',
              pluginSync: { version: 2, generation: 32, complete: true },
            }
            target.observation.capabilities.push(request)
            target.observation.acknowledgements.push({ ...request, at: 91_001, success: true })
            await item.write({ ...item.before, plugin_sync_generation: 32 })
          }
        }, 100)
        onTestFinished(() => clearTimeout(timer))
      }
      return capabilities
    },
  })
  const settled = await settleReconcileBaselines(targets, first.retained, 1000)
  expect(settled).toHaveLength(2)
  for (const target of targets) expect(target.baseline.scheduledAt).toBe(91_000)
})

test('settles the actual busy tick before choosing the next safe window', async () => {
  const { target, retained, before, write } = await fixture()
  Object.assign(target, timerFixture(107_000))
  target.baseline.retained = before
  target.worker('busy', 107_000)
  target.tick(1, 107_000, 'admitted', 'busy')
  let now = 169_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  const account = { at: 107_001, trigger: 'periodic' }
  target.observation.reconciliations = [account]
  const busyTick = setTimeout(() => {
    target.tick(2, 214_000, 'busy')
    now = 214_000
  }, 100)
  const completion = setTimeout(async () => {
    await write({ ...before, plugin_sync_generation: 32 })
    const request = {
      ...target.observation.capabilities[0],
      at: 236_000,
      id: 'busy-tick-sync',
      pluginSync: { version: 2, generation: 32, complete: true },
    }
    target.observation.capabilities.push(request)
    target.observation.acknowledgements.push({ ...request, at: 236_001, success: true })
    account.completedAt = 237_000
    target.release('busy', 237_000)
    now = 237_000
  }, 200)
  onTestFinished(() => {
    clearTimeout(busyTick)
    clearTimeout(completion)
  })
  const settled = await settleReconcileBaselines([target], retained, 1000)
  expect(settled[0].plugin.plugin_sync_generation).toBe(32)
  expect(target.baseline.scheduledAt).toBe(214_000)
})

test.each([122_000, 160_000])(
  'budgets newly admitted builtin/account phases and retains a shared safe window, completing at %i',
  async accountFinishedAt => {
    const { target, retained, before, write } = await fixture()
    Object.assign(target, timerFixture(90_000, -88_000))
    target.baseline.retained = before
    target.worker('initial', 2_000, 32_000)
    target.tick(1, 2_000, 'admitted', 'initial')
    let now = 65_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    onTestFinished(() => clock.mockRestore())
    target.observation.writes = [
      {
        path: '/api/plugins/builtin/reconcile',
        trigger: 'periodic',
        at: 2_000,
        completedAt: 30_999,
      },
    ]
    target.observation.reconciliations = [{ at: 31_000, completedAt: 32_000, trigger: 'periodic' }]
    target.observation.capabilities[0].at = 31_100
    target.observation.acknowledgements[0].at = 31_200
    const nextBuiltin = { path: '/api/plugins/builtin/reconcile', trigger: 'periodic', at: 92_000 }
    const accountObserved = Promise.withResolvers()
    const sequenceCompleted = Promise.withResolvers()
    const admission = setTimeout(() => {
      target.worker('next', 92_000, undefined, 'builtin')
      target.tick(2, 92_000, 'admitted', 'next')
      target.observation.writes.push(nextBuiltin)
      now = 92_001
    }, 100)
    const accountStart = setTimeout(() => {
      nextBuiltin.completedAt = 120_999
      target.runtime.sequences.get('next').phases.get('builtin').finished = { at_ms: 120_999 }
      const account = target.phase('next', 'account', 121_000)
      Object.defineProperty(account.started, 'timeout_ms', {
        get() {
          accountObserved.resolve()
          return 130_000
        },
      })
      now = 121_001
    }, 200)
    const completion = setTimeout(async () => {
      await accountObserved.promise
      await write({ ...before, plugin_sync_generation: 32 })
      target.release('next', accountFinishedAt)
      target.observation.reconciliations.push({
        at: 121_000,
        completedAt: accountFinishedAt,
        trigger: 'periodic',
      })
      const request = {
        ...target.observation.capabilities[0],
        at: 121_100,
        id: 'next-sync',
        pluginSync: { version: 2, generation: 32, complete: true },
      }
      target.observation.capabilities.push(request)
      target.observation.acknowledgements.push({ ...request, at: 121_200, success: true })
      now = accountFinishedAt + 1
      sequenceCompleted.resolve()
    }, 300)
    const following = setTimeout(async () => {
      if (accountFinishedAt < 160_000) return
      await sequenceCompleted.promise
      await write({ ...before, plugin_sync_generation: 33 })
      target.worker('following', 182_000, 183_000)
      target.tick(3, 182_000, 'admitted', 'following')
      target.observation.reconciliations.push({
        at: 182_000,
        completedAt: 183_000,
        trigger: 'periodic',
      })
      const request = {
        ...target.observation.capabilities[0],
        at: 182_100,
        id: 'following-sync',
        pluginSync: { version: 2, generation: 33, complete: true },
      }
      target.observation.capabilities.push(request)
      target.observation.acknowledgements.push({ ...request, at: 182_200, success: true })
      now = 183_001
    }, 400)
    onTestFinished(() => {
      clearTimeout(admission)
      clearTimeout(accountStart)
      clearTimeout(completion)
      clearTimeout(following)
    })
    const settled = await settleReconcileBaselines([target], retained, 1000)
    expect(settled[0].plugin.plugin_sync_generation).toBe(accountFinishedAt < 160_000 ? 32 : 33)
    expect(target.baseline.scheduledAt).toBe(accountFinishedAt < 160_000 ? 92_000 : 182_000)
  }
)

test.each(['checksum', 'enabled', 'component_states', 'runtime'])(
  'still rejects changes to the retained plugin %s before fault injection',
  async field => {
    const { target, retained, before, write } = await fixture()
    const changed = {
      checksum: 'sha256:changed',
      enabled: false,
      component_states: { 'skill:retained': false },
      runtime: { codex_link: '/changed/plugin' },
    }
    await write({ ...before, plugin_sync_generation: 31, [field]: changed[field] })
    await expect(settleRetainedPluginBaseline(target, retained, 1000)).rejects.toThrow(
      'Reconcile window alignment altered the retained plugin runtime'
    )
  }
)

test.each(['periodic', 'registration'])(
  'waits for an in-flight %s request to be acknowledged before baseline',
  async trigger => {
    const { target, retained, before, write } = await fixture()
    target.observation.reconciliations = [{ at: 220, trigger }]
    let settled = false
    const polls = []
    const pending = settleRetainedPluginBaseline(target, retained, 1000, poll => {
      polls.push(poll)
    }).then(value => {
      settled = true
      return value
    })
    // The old on-disk generation has a valid ACK, but predates the timer request.
    const old = await until(
      () => polls.find(poll => poll.generation === 31),
      Boolean,
      'The baseline helper never evaluated the old acknowledged generation',
      1000
    )
    expect(old.complete).toBe(false)
    expect(old.accepted).toBe(false)
    expect(settled).toBe(false)
    const request = {
      ...target.observation.capabilities[0],
      at: 230,
      id: '7',
      pluginSync: { version: 2, generation: 32, complete: true },
    }
    target.observation.capabilities.push(request)
    target.observation.acknowledgements.push({ ...request, at: 240, success: true })
    await write({ ...before, plugin_sync_generation: 32 })
    const current = await until(
      () => polls.find(poll => poll.generation === 32 && poll.acknowledgement?.success),
      Boolean,
      'The baseline helper never evaluated generation 32 with its ACK before HTTP completion',
      1000
    )
    expect(target.observation.reconciliations[0].completedAt).toBeUndefined()
    expect(current.complete).toBe(false)
    expect(current.accepted).toBe(false)
    expect(settled).toBe(false)
    target.observation.reconciliations[0].completedAt = 245
    expect((await pending).plugin.plugin_sync_generation).toBe(32)
  }
)

function builtinLifecycleFixture() {
  const expected = ['auto', 'disabled', 'manual', 'uninstalled'].map((name, index) => ({
    name,
    kindName: `official-${name}`,
    runtimeKey: `${name}@official`,
    id: index + 1,
    pluginId: index + 11,
    releaseId: index === 2 ? 21 : 22,
    version: index === 2 ? '1.0.0' : '2.0.0',
    checksum: `sha256:package-${index}`,
    enabled: index !== 1,
    updatePolicy: index === 2 ? 'manual' : 'auto',
    uninstalled: index === 3,
  }))
  const active = expected.filter(plugin => !plugin.uninstalled)
  return {
    expected,
    snapshot: {
      accounts: active.map(plugin => ({ ...plugin })),
      runtimes: active.map(plugin => ({
        ...plugin,
        key: `${plugin.name}@official`,
        installedId: plugin.id,
        generation: 56,
        receivedGeneration: 56,
        acknowledgement: { success: true },
      })),
      kinds: expected.map(plugin => ({
        id: plugin.id,
        name: plugin.kindName,
        is_active: !plugin.uninstalled,
        install_state: plugin.uninstalled ? 'uninstalled' : 'installed',
      })),
      receipts: active.map(plugin => ({
        installed_kind_id: plugin.id,
        state: 'installed',
        desired_release_id: plugin.releaseId,
        actual_release_id: plugin.releaseId,
      })),
    },
  }
}

test('accepts a builtin auto upgrade while retaining disabled, manual and uninstalled choices', () => {
  const { snapshot, expected } = builtinLifecycleFixture()
  expect(() => assertBuiltinLifecycleSnapshot(snapshot, expected)).not.toThrow()
})

test.each([
  ['PLUGIN_SYNC_FAILED', true],
  ['PACKAGE_CORRUPT', false],
  ['', false],
])('requires a prior installed snapshot for an offline receipt failure: %s', (errorCode, valid) => {
  const { snapshot, expected } = builtinLifecycleFixture()
  snapshot.verifiedAt = 1000
  const retired = { snapshot: structuredClone(snapshot), stoppedAt: 1100 }
  snapshot.observedAt = 1200
  snapshot.receipts[0].state = 'failed'
  snapshot.receipts[0].error_code = errorCode
  const verify = () => assertBuiltinOfflineSnapshot(snapshot, expected, retired)
  if (valid) {
    expect(verify).not.toThrow()
    snapshot.receipts[0].actual_release_id += 1
    expect(verify).toThrow()
    snapshot.receipts[0].actual_release_id -= 1
    retired.snapshot.runtimes[0].acknowledgement = null
    expect(verify).toThrow()
  } else {
    expect(verify).toThrow()
  }
})

test.each([
  ['duplicate account', value => value.accounts.push({ ...value.accounts[0] })],
  ['duplicate disk key', value => value.runtimes.push({ ...value.runtimes[0], key: 'duplicate' })],
  ['reactivated uninstall', value => (value.kinds[3].is_active = true)],
  ['advanced manual release', value => (value.accounts[2].releaseId = 22)],
  ['re-enabled plugin', value => (value.accounts[1].enabled = true)],
  ['unpersisted actual release', value => (value.receipts[0].actual_release_id = 21)],
  ['missing real ACK', value => (value.runtimes[0].acknowledgement = null)],
  ['new received snapshot is still pending', value => (value.runtimes[0].receivedGeneration = 58)],
  ['changed installation identity', value => (value.accounts[0].id = 99)],
])('rejects a false-positive builtin lifecycle result: %s', (_case, change) => {
  const { snapshot, expected } = builtinLifecycleFixture()
  change(snapshot)
  expect(() => assertBuiltinLifecycleSnapshot(snapshot, expected)).toThrow()
})
