import { EventEmitter } from 'node:events'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @vitest-environment node

import { expect, onTestFinished, test } from 'vitest'
import {
  observeReconcileRuntime,
  observeBuiltinBackendCompletion,
  requestIdHash,
} from '../e2e/desktop/modules/plugin-reconcile-runtime-observer.mjs'
import {
  acknowledgedPluginGeneration,
  assertRetainedPluginUnchanged,
  latestPluginSyncRequest,
  observedRetainedPluginSync,
  observePluginHttpTransport,
  observePluginSyncTransport,
  waitForRetainedPluginUnchanged,
} from '../e2e/desktop/modules/plugin-sync-observer.mjs'
import { waitForReconcileSchedule } from '../e2e/desktop/modules/plugin-reconcile-schedule.mjs'

const retainedBaseline = () => ({
  installed_plugin_id: 75,
  plugin_sync_generation: 27,
  checksum: 'sha256:retained',
  enabled: true,
  component_states: { 'skill:retained': true },
  runtime: { codex_link: '/unchanged', claude_link: '/unchanged-claude' },
  previous: null,
})
const retainedSync = (scope = 'plugins') => {
  const complete = {
    at: 100,
    id: '5',
    namespace: '/local-executor,',
    deviceId: 'cloud-device',
    scope,
    mode: scope === 'all' ? 'replace' : 'merge',
    pluginIds: ['74', '75'],
    removedIds: [],
    pluginSync: { version: 2, generation: 32, complete: true },
  }
  return { capabilities: [complete], acknowledgements: [{ ...complete, at: 110, success: true }] }
}

test.each(['plugins', 'all'])(
  'requires the matching successful %s ACK after manifest publication',
  scope => {
    const baseline = retainedBaseline()
    const current = { ...baseline, plugin_sync_generation: 32 }
    const observation = retainedSync(scope)
    const acknowledgement = observation.acknowledgements.pop()
    expect(observedRetainedPluginSync(observation, current, baseline, 'cloud-device')).toEqual({
      request: observation.capabilities[0],
      acknowledgement: undefined,
    })
    expect(() =>
      assertRetainedPluginUnchanged(current, baseline, observation, 'cloud-device')
    ).toThrow(/unrelated plugin runtime/)
    observation.acknowledgements.push(acknowledgement)
    expect(() =>
      assertRetainedPluginUnchanged(current, baseline, observation, 'cloud-device')
    ).not.toThrow()
  }
)

test.each(['changed', 'new-generation'])(
  're-reads the current retained entry after a pending ACK: %s',
  async change => {
    const baseline = retainedBaseline()
    let current = { ...baseline, plugin_sync_generation: 32 }
    const observation = retainedSync()
    observation.acknowledgements = []
    let readCount = 0
    let pendingObserved
    const pendingPoll = new Promise(resolve => {
      pendingObserved = resolve
    })
    let resumeRead
    const changedOnDisk = new Promise(resolve => {
      resumeRead = resolve
    })
    const settled = waitForRetainedPluginUnchanged(
      async () => {
        if (++readCount === 2) {
          pendingObserved()
          await changedOnDisk
        }
        return structuredClone(current)
      },
      baseline,
      observation,
      'cloud-device',
      1_000
    )
    const result = settled.then(
      value => ({ value }),
      error => ({ error })
    )
    await pendingPoll
    if (change === 'changed') current = { ...current, enabled: false }
    else {
      current = { ...current, plugin_sync_generation: 33 }
      observation.capabilities.push({
        ...observation.capabilities[0],
        id: '6',
        pluginSync: { version: 2, generation: 33, complete: true },
      })
    }
    // The former generation's ACK cannot approve a later current entry.
    observation.acknowledgements.push(retainedSync().acknowledgements[0])
    if (change === 'new-generation')
      observation.acknowledgements.push({
        ...observation.capabilities[1],
        at: 120,
        success: true,
      })
    resumeRead()
    const completed = await result
    if (change === 'changed') expect(completed.error?.message).toMatch(/unrelated plugin runtime/)
    else expect(completed.value).toEqual(current)
  }
)

test.each(['phase_started', 'tick', 'worker_released'])(
  'waits for a delayed matching %s log record without changing the Runtime schedule',
  async missing => {
    const directory = await mkdtemp(join(tmpdir(), 'reconcile-delayed-evidence-'))
    const path = join(directory, 'executor.log')
    const runtime = observeReconcileRuntime(path)
    onTestFinished(async () => {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    })
    const start = Date.now() - 180_000
    const context = { runtime_instance_id: 'runtime', connection_id: 'connection' }
    const event = (event, elapsed, fields) => ({
      ...context,
      event,
      at_ms: start + elapsed,
      elapsed_ms: elapsed,
      ...fields,
    })
    const scheduled = event('schedule', 0, {
      schedule_id: 'schedule',
      period_ms: 90_000,
      next_due_ms: start + 90_000,
      next_due_elapsed_ms: 90_000,
    })
    const tick = (number, worker_id) =>
      event('tick', number * 90_000, {
        schedule_id: 'schedule',
        tick: number,
        period_ms: 90_000,
        outcome: 'admitted',
        worker_id,
        admission_at_ms: start + number * 90_000,
        admission_elapsed_ms: number * 90_000,
        due_elapsed_ms: number * 90_000,
        next_due_ms: start + (number + 1) * 90_000,
        next_due_elapsed_ms: (number + 1) * 90_000,
      })
    const released = event('worker_released', 91_000, { worker_id: 'first' })
    const admitted = tick(2, 'second')
    const phase = event('phase_started', 180_000, {
      worker_id: 'second',
      sequence_id: 'second',
      phase: 'account',
      request_id: 'second-account',
      timeout_ms: 130_000,
    })
    const records = [
      scheduled,
      event('worker_admitted', 90_000, { worker_id: 'first' }),
      event('sequence_started', 90_000, {
        worker_id: 'first',
        sequence_id: 'first',
        trigger: 'periodic',
      }),
      tick(1, 'first'),
      released,
      event('worker_admitted', 180_000, { worker_id: 'second' }),
      event('sequence_started', 180_000, {
        worker_id: 'second',
        sequence_id: 'second',
        trigger: 'periodic',
      }),
      phase,
      admitted,
    ]
    const delayed = { phase_started: phase, tick: admitted, worker_released: released }[missing]
    const line = value =>
      `2026-12-07 16:00:00 plugin_reconcile_diagnostic ${JSON.stringify(value)}\n`
    await writeFile(
      path,
      records
        .filter(record => record !== delayed)
        .map(line)
        .join('')
    )
    const target = {
      kind: 'cloud',
      runtime,
      recoveryStartedAt: start + 150_000,
      baseline: { scheduleId: 'schedule', connectionId: 'connection', periodMs: 90_000 },
    }
    const request = {
      requestIdFingerprint: requestIdHash('second-account'),
      completedAt: Date.now(),
      statusCode: 200,
    }
    let readCount = 0
    let observedPending
    const pendingPoll = new Promise(resolve => {
      observedPending = resolve
    })
    const settled = waitForReconcileSchedule(
      target,
      () => {
        if (++readCount === 2) observedPending()
        return request
      },
      Date.now() + 1_000
    )
    await pendingPoll
    await appendFile(path, line(delayed))
    expect(await settled).toMatchObject({ request, ticks: 2, elapsedMs: 180_000 })
  }
)

test.each([undefined, '27', NaN])('rejects an unverifiable baseline generation: %s', generation => {
  const baseline = { ...retainedBaseline(), plugin_sync_generation: generation }
  const current = { ...baseline, plugin_sync_generation: 32 }
  expect(() =>
    assertRetainedPluginUnchanged(current, baseline, retainedSync(), 'cloud-device')
  ).toThrow(/unrelated plugin runtime/)
})

test.each([90, 105])(
  'accepts only the acknowledged 27-to-32 ordering change when baseline capture is %i',
  capturedAt => {
    const baseline = retainedBaseline()
    const observation = { ...retainedSync(), recoveryStartedAt: 200, capturedAt }
    expect(() =>
      assertRetainedPluginUnchanged(
        { ...baseline, plugin_sync_generation: 32 },
        baseline,
        observation,
        'cloud-device'
      )
    ).not.toThrow()
  }
)

test.each(['checksum', 'enabled', 'component_states', 'runtime', 'previous', 'unknownField'])(
  'still rejects an unrelated %s change with an acknowledged complete sync',
  field => {
    const baseline = retainedBaseline()
    const current = { ...baseline, plugin_sync_generation: 32, [field]: 'changed' }
    expect(() =>
      assertRetainedPluginUnchanged(current, baseline, retainedSync(), 'cloud-device')
    ).toThrow(/unrelated plugin runtime/)
  }
)

test.each([
  'unobserved',
  'partial',
  'missing-ack',
  'failed-ack',
  'wrong-device',
  'wrong-scope',
  'invalid-full-mode',
  'wrong-plugin',
  'removed-plugin',
  'wrong-id',
  'wrong-namespace',
  'wrong-ack-scope',
  'wrong-ack-plugin',
  'wrong-version',
  'wrong-ack-generation',
  'wrong-ack-complete',
  'ack-before-request',
  'older-generation',
])('requires complete transport evidence for an ordering change: %s', fault => {
  const baseline = retainedBaseline()
  const observation = retainedSync()
  const complete = observation.capabilities[0]
  const acknowledgement = observation.acknowledgements[0]
  if (fault === 'unobserved') observation.capabilities = []
  if (fault === 'partial') complete.pluginSync = { ...complete.pluginSync, complete: false }
  if (fault === 'missing-ack') observation.acknowledgements = []
  if (fault === 'failed-ack') acknowledgement.success = false
  if (fault === 'wrong-device') complete.deviceId = 'other-device'
  if (fault === 'wrong-scope') complete.scope = 'plugin_delta'
  if (fault === 'invalid-full-mode') {
    complete.scope = 'all'
    complete.mode = 'merge'
    acknowledgement.scope = 'all'
  }
  if (fault === 'wrong-plugin') complete.pluginIds = ['74']
  if (fault === 'removed-plugin') complete.removedIds = ['75']
  if (fault === 'wrong-id') acknowledgement.id = 'other'
  if (fault === 'wrong-namespace') acknowledgement.namespace = '/other,'
  if (fault === 'wrong-ack-scope') acknowledgement.scope = 'plugin_delta'
  if (fault === 'wrong-ack-plugin') acknowledgement.pluginIds = ['74']
  if (fault === 'wrong-version') complete.pluginSync = { ...complete.pluginSync, version: 1 }
  if (fault === 'wrong-ack-generation')
    acknowledgement.pluginSync = { ...complete.pluginSync, generation: 33 }
  if (fault === 'wrong-ack-complete')
    acknowledgement.pluginSync = { ...complete.pluginSync, complete: false }
  if (fault === 'ack-before-request') acknowledgement.at = 99
  const current = { ...baseline, plugin_sync_generation: fault === 'older-generation' ? 26 : 32 }
  expect(() =>
    assertRetainedPluginUnchanged(current, baseline, observation, 'cloud-device')
  ).toThrow(/unrelated plugin runtime/)
})

test('keeps exact equality without sync evidence even when the generation is unchanged', () => {
  const baseline = retainedBaseline()
  const observation = { capabilities: [], acknowledgements: [] }
  expect(() =>
    assertRetainedPluginUnchanged({ ...baseline }, baseline, observation, 'cloud-device')
  ).not.toThrow()
  expect(() =>
    assertRetainedPluginUnchanged(
      { ...baseline, enabled: false },
      baseline,
      observation,
      'cloud-device'
    )
  ).toThrow(/unrelated plugin runtime/)
})

const request = (generation, id = String(generation)) => ({
  at: generation * 100,
  id,
  namespace: '/local-executor,',
  pluginIds: ['71'],
  pluginSync: { version: 2, generation, complete: generation !== 7 },
})
const ack = request => ({ ...request, at: request.at + 10, success: true })

test.each([{ order: [14, 13, 15] }, { order: [14, 15, 13] }, { order: [13, 15, 14] }])(
  'settles only the highest received generation when frames arrive as $order',
  ({ order }) => {
    const requests = order.map((generation, index) => ({
      ...request(generation),
      at: index * 100,
      pluginSync: { version: 2, generation, complete: generation === 14 },
    }))
    const observation = { capabilities: requests, acknowledgements: requests.map(ack) }
    const latest = latestPluginSyncRequest(requests)
    expect(latest.pluginSync.generation).toBe(15)
    expect(
      acknowledgedPluginGeneration(observation, { plugin_sync_generation: 15 }, 71, latest)
    ).toEqual(ack(latest))
    for (const generation of [13, 14]) {
      expect(
        acknowledgedPluginGeneration(
          observation,
          { plugin_sync_generation: generation },
          71,
          latest
        )
      ).toBeNull()
    }
  }
)

test('does not invent a latest generation before observing a request', () => {
  expect(latestPluginSyncRequest([])).toBeUndefined()
})

test('accepts the exact ACK for a current full sync superseding the setup delta', () => {
  const initial = request(7)
  const current = request(8)
  const observation = {
    capabilities: [initial, current],
    acknowledgements: [ack(initial), ack(current)],
  }
  expect(
    acknowledgedPluginGeneration(observation, { plugin_sync_generation: 8 }, 71, initial)
  ).toEqual(ack(current))
  expect(
    acknowledgedPluginGeneration(observation, { plugin_sync_generation: 7 }, 71, initial)
  ).toEqual(ack(initial))
  // A later periodic delivery must not prove a completed registration HTTP request.
  for (const beforeAt of [current.at - 1, current.at + 5]) {
    expect(
      acknowledgedPluginGeneration(observation, { plugin_sync_generation: 8 }, 71, {
        ...initial,
        beforeAt,
      })
    ).toBeNull()
  }
  expect(
    acknowledgedPluginGeneration(observation, { plugin_sync_generation: 8 }, 71, {
      ...initial,
      beforeAt: ack(current).at,
    })
  ).toEqual(ack(current))
})

test.each(['missing', 'failed', 'namespace', 'id', 'version', 'generation', 'complete', 'plugin'])(
  'rejects a %s ACK for the generation currently on disk',
  fault => {
    const initial = request(7)
    const current = request(8)
    const acknowledgement = ack(current)
    if (fault === 'failed') acknowledgement.success = false
    if (fault === 'namespace') acknowledgement.namespace = '/other,'
    if (fault === 'id') acknowledgement.id = 'other'
    if (fault === 'version') acknowledgement.pluginSync = { ...current.pluginSync, version: 1 }
    if (fault === 'generation')
      acknowledgement.pluginSync = { ...current.pluginSync, generation: 9 }
    if (fault === 'complete')
      acknowledgement.pluginSync = { ...current.pluginSync, complete: false }
    if (fault === 'plugin') acknowledgement.pluginIds = ['72']
    const observation = {
      capabilities: [initial, current],
      acknowledgements: [ack(initial), ...(fault === 'missing' ? [] : [acknowledgement])],
    }
    expect(
      acknowledgedPluginGeneration(observation, { plugin_sync_generation: 8 }, 71, initial)
    ).toBeNull()
  }
)

test('rejects unobserved, older and unrelated generations even with successful ACKs', () => {
  const initial = request(7)
  const old = request(6)
  const unrelated = { ...request(8), pluginIds: ['72'] }
  const observation = {
    capabilities: [old, initial, unrelated],
    acknowledgements: [ack(old), ack(initial), ack(unrelated)],
  }
  for (const generation of [6, 8, 9]) {
    expect(
      acknowledgedPluginGeneration(observation, { plugin_sync_generation: generation }, 71, initial)
    ).toBeNull()
  }
})

test.each([
  ['combined', observePluginSyncTransport],
  ['HTTP', observePluginHttpTransport],
])(
  '%s observer records a reconciliation as complete only after its HTTP response finishes',
  (_name, observe) => {
    const response = new EventEmitter()
    response.statusCode = 200
    const proxy = {
      target: 'http://localhost',
      websockets: new Set(),
      holdNextCapabilitySync: () => ({ receive() {}, observeAcknowledgement() {} }),
      forward() {},
    }
    const observation = observe(proxy)
    proxy.forward(
      {
        method: 'POST',
        url: '/api/plugins/installed/sync-device?reconcile=true&trigger=registration',
      },
      response
    )
    expect(observation.reconciliations).toHaveLength(1)
    expect(observation.reconciliations[0].trigger).toBe('registration')
    expect(observation.reconciliations[0].completedAt).toBeUndefined()
    response.emit('finish')
    expect(observation.reconciliations[0].completedAt).toBeGreaterThanOrEqual(
      observation.reconciliations[0].at
    )
    expect(observation.reconciliations[0].statusCode).toBe(200)
    const builtinResponse = new EventEmitter()
    builtinResponse.statusCode = 200
    proxy.forward(
      { method: 'POST', url: '/api/plugins/builtin/reconcile?trigger=registration' },
      builtinResponse
    )
    const builtin = observation.writes.at(-1)
    expect(builtin.completedAt).toBeUndefined()
    builtinResponse.emit('finish')
    expect(builtin.completedAt).toBeGreaterThanOrEqual(builtin.at)
    expect(builtin.statusCode).toBe(200)
    const cancelled = new EventEmitter()
    proxy.forward(
      {
        method: 'POST',
        url: '/api/plugins/installed/sync-device?reconcile=true&trigger=periodic',
      },
      cancelled
    )
    cancelled.emit('close')
    const interrupted = observation.reconciliations.at(-1)
    expect(interrupted.completedAt).toBeUndefined()
    expect(interrupted.closedAt).toBeGreaterThanOrEqual(interrupted.at)
    expect(interrupted.statusCode).toBeUndefined()
  }
)

test('observes immutable package identity without retaining download credentials or configuration', () => {
  const proxy = {
    target: 'http://localhost',
    websockets: new Set(),
    holdNextCapabilitySync: () => ({ receive() {}, observeAcknowledgement() {} }),
    forward() {},
  }
  const observation = observePluginSyncTransport(proxy)
  observation.gate.receive(
    `42/local-executor,7${JSON.stringify([
      'device:sync_capabilities',
      {
        scope: 'plugins',
        plugin_sync: { version: 2, generation: 32, complete: true },
        plugins: [
          {
            installed_plugin_id: 75,
            cloud_plugin_id: 11,
            release_id: 22,
            version: '2.0.0',
            checksum: 'sha256:expected',
            enabled: false,
            download_path: '/download?token=private-fixture-value',
            config: { secret: 'private-fixture-value' },
          },
        ],
      },
    ])}`
  )
  expect(observation.capabilities[0].pluginPackages).toEqual({
    75: {
      pluginId: 11,
      releaseId: 22,
      version: '2.0.0',
      checksum: 'sha256:expected',
      enabled: false,
    },
  })
  expect(JSON.stringify(observation)).not.toContain('private-fixture-value')
  expect(observation.receivedPluginGeneration(75)).toBe(32)
  observation.gate.receive(
    '42/local-executor,8["device:sync_capabilities",{"plugin_sync":{"version":2,"generation":31,"complete":false},"plugins":[{"installed_plugin_id":75}]}]'
  )
  observation.gate.receive(
    '42/local-executor,9["device:sync_capabilities",{"plugin_sync":{"version":2,"generation":33,"complete":false},"plugins":[{"installed_plugin_id":77}],"removed_plugins":[{"id":76}]}]'
  )
  expect(observation.receivedPluginGeneration(75)).toBe(32)
  expect(observation.receivedPluginGeneration(76)).toBe(33)
  expect(observation.receivedPluginGeneration(77)).toBe(33)
  expect(observation.receivedPluginGeneration(78)).toBeUndefined()
})

test('binds a real registration record key only to its matching Socket ACK', () => {
  const proxy = {
    target: 'http://localhost',
    websockets: new Set(),
    holdNextCapabilitySync: () => ({ receive() {}, observeAcknowledgement() {} }),
    forward() {},
  }
  const observation = observePluginSyncTransport(proxy)
  observation.gate.observeAcknowledgement(
    '42/local-executor,7["device:register",{"device_id":"cloud-route","runtime_instance_id":"runtime-1","authToken":"private-fixture-value"}]'
  )
  observation.gate.receive(
    '43/local-executor,8[{"success":true,"device_route_id":"other-route","device_record_id":88}]'
  )
  expect(observation.registrations[0].deviceRecordId).toBeUndefined()
  observation.gate.receive(
    '43/local-executor,7[{"success":true,"device_route_id":"cloud-route","device_record_id":99}]'
  )
  expect(observation.registrations[0]).toMatchObject({
    namespace: '/local-executor,',
    id: '7',
    deviceRouteId: 'cloud-route',
    deviceRecordId: 99,
  })
  expect(observation.registrations[0].acknowledgedAt).toBeGreaterThanOrEqual(
    observation.registrations[0].at
  )
  expect(JSON.stringify(observation)).not.toContain('private-fixture-value')
})

test('incremental Runtime evidence binds real phases and ignores duplicate or partial log lines', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reconcile-runtime-observer-'))
  const path = join(directory, 'executor.log')
  const runtime = observeReconcileRuntime(path)
  onTestFinished(async () => {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  })
  const context = { runtime_instance_id: 'runtime', connection_id: 'connection' }
  const event = (kind, at, fields) => ({
    ...context,
    event: kind,
    at_ms: at,
    elapsed_ms: at - 100,
    ...fields,
  })
  const line = value => `2026-12-07 16:00:00 plugin_reconcile_diagnostic ${JSON.stringify(value)}\n`
  const schedule = event('schedule', 102, {
    schedule_id: 'schedule',
    period_ms: 90_000,
    next_due_ms: 90_102,
    next_due_elapsed_ms: 90_002,
  })
  const encoded = line(schedule)
  await writeFile(path, encoded.slice(0, 40))
  await runtime.refresh()
  expect(runtime.schedules.size).toBe(0)
  await appendFile(path, encoded.slice(40) + `2026-12-07T16:00:00.000Z [stdout] ${encoded}`)
  await runtime.refresh()
  expect(runtime.schedules.size).toBe(1)
  expect(
    runtime.forRegistration({ runtimeInstanceId: 'runtime', acknowledgedAt: 101 }).schedule_id
  ).toBe('schedule')
  const admitted = event('worker_admitted', 103, { worker_id: 'worker' })
  const sequence = event('sequence_started', 104, {
    worker_id: 'worker',
    sequence_id: 'sequence',
    trigger: 'registration',
  })
  const phase = (kind, at, name) =>
    event(kind, at, {
      worker_id: 'worker',
      sequence_id: 'sequence',
      phase: name,
      request_id: `sequence-${name}`,
      timeout_ms: name === 'builtin' ? 30_000 : 130_000,
    })
  await appendFile(
    path,
    [
      admitted,
      sequence,
      phase('phase_started', 105, 'builtin'),
      phase('phase_finished', 106, 'builtin'),
      phase('phase_started', 107, 'account'),
      phase('phase_finished', 108, 'account'),
      event('worker_released', 109, { worker_id: 'worker', cancelled: false }),
      admitted,
      sequence,
    ]
      .map(line)
      .join('') + `ignored authorization=private-fixture-value ${'x'.repeat(140_000)}\n`
  )
  await runtime.refresh()
  expect(runtime.phases.size).toBe(2)
  expect(runtime.phases.get(requestIdHash('sequence-builtin')).finished.at_ms).toBe(106)
  expect(runtime.phases.get(requestIdHash('sequence-account')).finished.at_ms).toBe(108)
  expect(runtime.connections.get('connection').workerId).toBeNull()
  expect(runtime.connections.get('connection').schedules).toHaveLength(1)
  const tick = event('tick', 90_102, {
    schedule_id: 'schedule',
    tick: 1,
    period_ms: 90_000,
    due_elapsed_ms: 90_002,
    next_due_elapsed_ms: 180_002,
    next_due_ms: 180_102,
    admission_elapsed_ms: 90_003,
    outcome: 'admitted',
    worker_id: 'second-worker',
  })
  await appendFile(
    path,
    [
      tick,
      event('worker_admitted', 90_103, { worker_id: 'second-worker' }),
      event('sequence_started', 90_104, {
        worker_id: 'second-worker',
        sequence_id: 'second-sequence',
        trigger: 'periodic',
      }),
      event('phase_started', 90_105, {
        worker_id: 'second-worker',
        sequence_id: 'second-sequence',
        phase: 'account',
        request_id: 'second-sequence-account',
        timeout_ms: 130_000,
      }),
      event('worker_released', 90_106, { worker_id: 'second-worker', cancelled: true }),
      tick,
      sequence,
    ]
      .map(line)
      .join('')
  )
  await runtime.refresh()
  expect(runtime.schedules.get('schedule').ticks.size).toBe(1)
  expect(runtime.workers.get('second-worker').released.cancelled).toBe(true)
  expect(runtime.connections.get('connection').workerId).toBeNull()
  expect(runtime.connections.get('connection').sequenceId).toBe('second-sequence')
  expect(JSON.stringify(runtime.snapshot())).not.toContain('private-fixture-value')
})

test('Backend completion observation requires the matching detached task finish line', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reconcile-backend-observer-'))
  const path = join(directory, 'info.log')
  const observer = observeBuiltinBackendCompletion(path)
  onTestFinished(async () => {
    await observer.close()
    await rm(directory, { recursive: true, force: true })
  })
  const hash = requestIdHash('unique-builtin-phase')
  await writeFile(
    path,
    `2026-12-07 16:00:00 [INFO] builtin_cloud_reconcile_start request_id_hash=${hash} user_id=1 device_record_id=42\n`
  )
  await observer.refresh()
  expect(observer.started.has(hash)).toBe(true)
  expect(observer.finished.has(hash)).toBe(false)
  const finish = `2026-12-07 16:00:01 [INFO] builtin_cloud_reconcile_finish request_id_hash=${hash} user_id=1 device_record_id=42 success=true elapsed_ms=1000`
  await appendFile(path, finish)
  await observer.refresh()
  expect(observer.finished.has(hash)).toBe(false)
  await appendFile(path, '\n')
  await observer.refresh()
  expect(observer.finished.get(hash)).toEqual({
    requestIdHash: hash,
    userId: 1,
    deviceRecordId: 42,
    success: true,
  })
})
