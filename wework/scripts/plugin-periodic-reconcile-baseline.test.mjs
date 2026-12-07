// @vitest-environment node

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import {
  assertReconcileSchedule,
  reconcilePeriodMs,
  settleReconcileBaselines,
  settleRetainedPluginBaseline,
} from '../e2e/desktop/modules/plugin-reconcile-schedule.mjs'
import {
  assertBuiltinLifecycleSnapshot,
  builtinRegistrationDeadline,
  cloudRegistrationReadiness,
  completedBuiltinRegistration,
  registrationPluginAcknowledgement,
} from '../e2e/desktop/scenarios/plugin-periodic-reconcile-builtins.mjs'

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

test.each([
  'builtin-failed',
  'account-failed',
  'builtin-pending',
  'account-before-builtin',
  'late',
])('rejects an incomplete registration delivery chain: %s', fault => {
  const registration = { at: 100, acknowledgedAt: 120 }
  const builtin = {
    path: '/api/plugins/builtin/reconcile',
    trigger: 'registration',
    at: 121,
    completedAt: 130,
    statusCode: 200,
  }
  const request = { trigger: 'registration', at: 131, completedAt: 150, statusCode: 200 }
  const observation = { writes: [builtin], reconciliations: [request] }
  expect(completedBuiltinRegistration(observation, registration, 90_000)).toEqual({
    registration,
    builtin,
    request,
    deadline: 90_120,
  })
  if (fault === 'builtin-failed') builtin.statusCode = 503
  if (fault === 'account-failed') request.statusCode = 503
  if (fault === 'builtin-pending') delete builtin.completedAt
  if (fault === 'account-before-builtin') request.at = 129
  if (fault === 'late') request.completedAt = 90_120
  expect(() => completedBuiltinRegistration(observation, registration, 90_000)).toThrow()
})

test('measures periodic scheduling from registration despite variable request latency', () => {
  const registeredAt = 1_795_007_158_095
  const reconciliations = [
    { at: 1_795_007_248_258, reconcile: true, trigger: 'periodic' },
    { at: 1_795_007_338_152, reconcile: true, trigger: 'periodic' },
  ].map(request => ({
    ...request,
    path: '/api/plugins/installed/sync-device',
    deviceId: 'runtime-route',
  }))
  reconciliations.unshift({ at: registeredAt + 25, reconcile: true, trigger: 'registration' })
  expect(reconciliations[2].at - reconciliations[1].at).toBe(89_894)
  expect(
    assertReconcileSchedule({ reconciliations }, registeredAt, reconciliations[2], 90_000)
  ).toEqual({
    ticks: 2,
    elapsedMs: 180_057,
  })
  for (const at of [registeredAt + 179_999, registeredAt + 226_001]) {
    const request = { ...reconciliations[2], at }
    expect(() =>
      assertReconcileSchedule(
        { reconciliations: [reconciliations[0], reconciliations[1], request] },
        registeredAt,
        request,
        90_000
      )
    ).toThrow('did not use the configured')
  }
})

test.each([
  ['runtime-electron-1158a1f5cfade9be8b5115d48295a30655c3123cefb884cae1213433cef09238', 92_000],
  ['runtime-74104ecab9931d65e22d24b1', 106_000],
])('matches the stable Executor period for the observed Runtime %s', (runtimeId, expected) => {
  expect(reconcilePeriodMs(runtimeId)).toBe(expected)
})

test('rejects a missing free 214-second tick for the actual 107-second period', () => {
  const first = {
    at: 107_000,
    completedAt: 200_000,
    path: '/api/plugins/installed/sync-device',
    deviceId: 'runtime-route',
    reconcile: true,
    trigger: 'periodic',
  }
  const request = { ...first, at: 321_000 }
  delete request.completedAt
  const observation = { reconciliations: [first, request] }
  expect(() => assertReconcileSchedule(observation, 0, request, 107_000)).toThrow('did not use')
  first.completedAt = 220_000
  expect(assertReconcileSchedule(observation, 0, request, 107_000)).toEqual({
    ticks: 3,
    elapsedMs: 321_000,
  })
})

test.each(['completedAt', 'closedAt'])(
  'permits a skipped tick only while a real automatic sequence was in flight until %s',
  completed => {
    const first = {
      at: 119_000,
      [completed]: 220_000,
      path: '/api/plugins/installed/sync-device',
      deviceId: 'runtime-route',
      reconcile: true,
      trigger: 'periodic',
    }
    const request = { ...first, at: 299_000 }
    delete request[completed]
    const observation = {
      reconciliations: [first, request],
      writes: [90_000, 270_000].map(at => ({
        at,
        completedAt: at + 29_000,
        path: '/api/plugins/builtin/reconcile',
        trigger: 'periodic',
      })),
    }
    expect(assertReconcileSchedule(observation, 0, request, 90_000)).toEqual({
      ticks: 3,
      elapsedMs: 270_000,
    })
    first[completed] = 179_999
    expect(() => assertReconcileSchedule(observation, 0, request, 90_000)).toThrow('did not use')
    first[completed] = 270_001
    expect(() => assertReconcileSchedule(observation, 0, request, 90_000)).toThrow('bounded HTTP')
    first[completed] = 220_000
    first.trigger = 'e2e-duplicate'
    expect(() => assertReconcileSchedule(observation, 0, request, 90_000)).toThrow('did not use')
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
    const request = { at: 100, completedAt: 200, deviceId: 'runtime-route' }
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
      capabilities: [capability, later],
      acknowledgements: [acknowledgement, { ...later, at: 310, success: true }],
    }
    expect(registrationPluginAcknowledgement(observation, request, expected)).toBe(acknowledgement)
    if (fault === 'identity') capability.pluginIds = ['76']
    else if (fault === 'late-ack') acknowledgement.at = 201
    else capability.pluginPackages[75][fault] = 'different'
    expect(registrationPluginAcknowledgement(observation, request, expected)).toBeNull()
  }
)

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
  const target = {
    home,
    kind: 'app',
    retainedBefore: before,
    baseline: { retained: before, periodMs: 90_000 },
    observation: { capabilities: [request], acknowledgements: [acknowledgement] },
  }
  async function write(plugin) {
    await writeFile(
      join(home, 'capabilities/manifest-v2.json'),
      JSON.stringify({ plugins: { retained: plugin } })
    )
  }
  await write({ ...before, plugin_sync_generation: 31 })
  return { target, retained, before, acknowledgement, write }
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

test('settles a busy skipped tick before choosing the next safe window', async () => {
  const { target, retained, before, write } = await fixture()
  let now = 169_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  target.baseline.registeredAt = 0
  target.baseline.periodMs = 107_000
  target.observation.writes = [
    {
      path: '/api/plugins/builtin/reconcile',
      trigger: 'periodic',
      at: 107_000,
      completedAt: 107_001,
    },
  ]
  const account = { at: 107_001, trigger: 'periodic' }
  target.observation.reconciliations = [account]
  const timer = setTimeout(async () => {
    now = 237_000
    account.completedAt = now
    const request = {
      ...target.observation.capabilities[0],
      at: 236_000,
      id: 'busy-tick-sync',
      pluginSync: { version: 2, generation: 32, complete: true },
    }
    target.observation.capabilities.push(request)
    target.observation.acknowledgements.push({ ...request, at: 236_001, success: true })
    await write({ ...before, plugin_sync_generation: 32 })
  }, 100)
  onTestFinished(() => clearTimeout(timer))
  const settled = await settleReconcileBaselines([target], retained, 1000)
  expect(settled[0].plugin.plugin_sync_generation).toBe(32)
  expect(target.baseline.scheduledAt).toBe(214_000)
})

test('reserves the setup margin from builtin admission despite a 29-second account lag', async () => {
  const { target, retained, before, write } = await fixture()
  let now = 65_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  target.baseline.registeredAt = -88_000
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
  const nextBuiltin = {
    path: '/api/plugins/builtin/reconcile',
    trigger: 'periodic',
    at: 92_000,
  }
  const admission = setTimeout(() => {
    now = 92_001
    target.observation.writes.push(nextBuiltin)
  }, 100)
  const timer = setTimeout(async () => {
    now = 124_000
    nextBuiltin.completedAt = 120_999
    target.observation.reconciliations.push({
      at: 121_000,
      completedAt: 122_000,
      trigger: 'periodic',
    })
    const request = {
      ...target.observation.capabilities[0],
      at: 121_100,
      id: 'next-admitted-tick',
      pluginSync: { version: 2, generation: 32, complete: true },
    }
    target.observation.capabilities.push(request)
    target.observation.acknowledgements.push({ ...request, at: 121_200, success: true })
    await write({ ...before, plugin_sync_generation: 32 })
  }, 200)
  onTestFinished(() => clearTimeout(admission))
  onTestFinished(() => clearTimeout(timer))
  const settled = await settleReconcileBaselines([target], retained, 1000)
  expect(settled[0].plugin.plugin_sync_generation).toBe(32)
  expect(target.baseline.scheduledAt).toBe(92_000)
})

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
    const pending = settleRetainedPluginBaseline(target, retained, 1000).then(value => {
      settled = true
      return value
    })
    // The old on-disk generation has a valid ACK, but predates the timer request.
    await new Promise(resolve => setTimeout(resolve, 150))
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
    await new Promise(resolve => setTimeout(resolve, 150))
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
  ['duplicate account', value => value.accounts.push({ ...value.accounts[0] })],
  ['duplicate disk key', value => value.runtimes.push({ ...value.runtimes[0], key: 'duplicate' })],
  ['reactivated uninstall', value => (value.kinds[3].is_active = true)],
  ['advanced manual release', value => (value.accounts[2].releaseId = 22)],
  ['re-enabled plugin', value => (value.accounts[1].enabled = true)],
  ['unpersisted actual release', value => (value.receipts[0].actual_release_id = 21)],
  ['missing real ACK', value => (value.runtimes[0].acknowledgement = null)],
  ['changed installation identity', value => (value.accounts[0].id = 99)],
])('rejects a false-positive builtin lifecycle result: %s', (_case, change) => {
  const { snapshot, expected } = builtinLifecycleFixture()
  change(snapshot)
  expect(() => assertBuiltinLifecycleSnapshot(snapshot, expected)).toThrow()
})
