import assert from 'node:assert/strict'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { stopProcessGroup } from '../process-lifecycle.mjs'
import { pluginApi, until } from '../modules/plugin-regression-fixture.mjs'
import { acknowledgedPluginGeneration } from '../modules/plugin-sync-observer.mjs'

const STATES = {
  auto: 'wework-docs',
  disabled: 'wework-image-generation-builtin',
  manual: 'wework-web-search-builtin',
  uninstalled: 'wework-plugin-developer',
}

const installationId = plugin => Number(plugin.metadata.labels.id)

export function builtinRegistrationDeadline(registration, windowMs) {
  assert.ok(
    Number.isFinite(registration?.acknowledgedAt),
    'Builtin registration must have its real successful ACK'
  )
  return registration.acknowledgedAt + windowMs
}

export function completedBuiltinRegistration(observation, registration, windowMs, runtime) {
  const deadline = builtinRegistrationDeadline(registration, windowMs)
  const index = observation.registrations.indexOf(registration)
  assert.ok(index >= 0, 'Builtin delivery has no selected observed registration')
  const epochEnd = observation.registrations[index + 1]?.at ?? Infinity
  const request = observation.reconciliations.find(
    value =>
      value.trigger === 'registration' &&
      value.at >= registration.acknowledgedAt &&
      value.at < epochEnd
  )
  if (!request?.completedAt) return null
  // A cold history cache resumes delivery asynchronously after this ordinary
  // registration request; a separate builtin HTTP request is never required.
  assert.equal(request.path, '/api/plugins/installed/sync-device')
  assert.equal(request.reconcile, true, 'Registration omitted automatic desired-state repair')
  assert.equal(
    observation.writes.some(
      value =>
        value.path === '/api/plugins/builtin/reconcile' &&
        value.trigger === 'registration' &&
        value.at >= registration.acknowledgedAt &&
        value.at < epochEnd
    ),
    false,
    'Registration duplicated builtin coordination through a second HTTP request'
  )
  assert.equal(request.statusCode, 200, 'Automatic registration package sync failed')
  assert.ok(request.completedAt < epochEnd, 'Builtin delivery crossed into another registration')
  assert.ok(request.completedAt < deadline, 'Builtin registration waited for a periodic timer')
  const schedule = runtime.forRegistration(registration)
  if (!schedule) return null
  assert.equal(schedule.runtime_instance_id, registration.runtimeInstanceId)
  assert.ok(
    schedule.at_ms >= registration.acknowledgedAt && schedule.at_ms < epochEnd,
    'The timer does not belong to the selected registration'
  )
  assert.ok(Number.isFinite(schedule.next_due_ms), 'Registration has no observed first timer due')
  return {
    registration,
    builtin: { entryPoint: request.path },
    request,
    deadline,
    firstPeriodicAt: schedule.next_due_ms,
  }
}

function registrationDeliveryBoundary(observation, window) {
  const { registration, request, deadline, firstPeriodicAt } = window
  const index = observation.registrations.indexOf(registration)
  if (
    index < 0 ||
    !(registration.deviceRecordId > 0) ||
    !registration.runtimeInstanceId ||
    registration.deviceRouteId !== request.deviceId ||
    request.trigger !== 'registration' ||
    !Number.isFinite(firstPeriodicAt)
  )
    return null
  const nextSync = observation.reconciliations.find(
    value =>
      value !== request &&
      value.deviceId === request.deviceId &&
      value.at >= registration.acknowledgedAt
  )
  return Math.min(
    deadline,
    firstPeriodicAt,
    observation.registrations[index + 1]?.at ?? Infinity,
    nextSync?.at ?? Infinity
  )
}

export function registrationPluginAcknowledgement(observation, window, expected) {
  if (!expected?.id || !expected.checksum) return null
  const beforeAt = registrationDeliveryBoundary(observation, window)
  if (beforeAt === null) return null
  const { registration, request } = window
  const capability = observation.capabilities.find(value => {
    const plugin = value.pluginPackages?.[expected.id]
    const synchronous = value.scope === 'plugins'
    return (
      value.at >= (synchronous ? request.at : registration.acknowledgedAt) &&
      value.at < beforeAt &&
      (!synchronous || value.at <= request.completedAt) &&
      value.namespace === registration.namespace &&
      value.deviceId === request.deviceId &&
      (synchronous || (value.scope === 'all' && value.mode === 'replace')) &&
      value.pluginSync?.complete === true &&
      value.pluginIds.includes(String(expected.id)) &&
      ['pluginId', 'releaseId', 'version', 'checksum', 'enabled'].every(
        field => plugin?.[field] === expected[field]
      )
    )
  })
  if (!capability) return null
  // Keep both the exact frame ACK and its package generation inside this
  // registration epoch, even when deferred delivery follows the HTTP response.
  const acknowledgement = acknowledgedPluginGeneration(
    observation,
    { plugin_sync_generation: capability.pluginSync.generation },
    expected.id,
    {
      at: capability.at,
      beforeAt: capability.scope === 'plugins' ? Math.min(beforeAt, request.completedAt) : beforeAt,
      pluginSync: capability.pluginSync,
    }
  )
  return acknowledgement?.at < beforeAt && acknowledgement.scope === capability.scope
    ? acknowledgement
    : null
}

export function cloudRegistrationReadiness(observation, baseline) {
  if (
    observation.registrations.length <= baseline.registrationCount ||
    observation.heartbeats.length <= baseline.heartbeatCount
  )
    return null
  const registration = observation.registrations.at(-1)
  const heartbeat = observation.heartbeats.at(-1)
  return registration.at >= baseline.spawnedAt &&
    registration.deviceId === baseline.deviceId &&
    registration.runtimeInstanceId === baseline.runtimeInstanceId &&
    registration.deviceRecordId === baseline.deviceRecordId &&
    registration.acknowledgedAt !== undefined &&
    heartbeat.deviceId === baseline.deviceId &&
    heartbeat.at >= registration.acknowledgedAt
    ? { registration, heartbeat }
    : null
}

export function builtinRegistrationSnapshot(plugins) {
  return plugins.map(({ id, runtime, expectedChecksum, listing, persisted, acknowledgement }) => ({
    id,
    name: listing.name,
    expected: {
      version: listing.version,
      checksum: expectedChecksum,
      releaseId: listing.latestReleaseId,
    },
    runtime: runtime
      ? {
          installedId: runtime.installed_plugin_id,
          version: runtime.version,
          checksum: runtime.checksum,
          managed: runtime.managed,
          generation: runtime.plugin_sync_generation,
        }
      : null,
    receipt: persisted ?? null,
    acknowledgement: acknowledgement ?? null,
    checks: {
      managed: Boolean(runtime?.managed),
      version: runtime?.version === listing.version,
      expectedChecksum: Boolean(expectedChecksum),
      checksum: runtime?.checksum === expectedChecksum,
      acknowledged: acknowledgement?.success === true,
      installed: persisted?.state === 'installed',
      desiredRelease: persisted?.desired_release_id === listing.latestReleaseId,
      actualRelease: persisted?.actual_release_id === listing.latestReleaseId,
      noReceiptError: !persisted?.error_code,
    },
  }))
}

function accountState(plugin) {
  return {
    id: installationId(plugin),
    name: plugin.spec.source.pluginKey,
    kindName: plugin.metadata.name,
    namespace: plugin.metadata.namespace,
    pluginId: Number(plugin.spec.pluginId),
    releaseId: plugin.spec.releaseId,
    version: plugin.spec.version,
    checksum: plugin.spec.packageRef?.checksum,
    enabled: plugin.spec.enabled,
    updatePolicy: plugin.spec.updatePolicy,
  }
}

export function assertBuiltinLifecycleSnapshot(snapshot, expected) {
  assertBuiltinSnapshot(snapshot, expected, false)
}

export function assertBuiltinOfflineSnapshot(snapshot, expected, retired) {
  assertBuiltinLifecycleSnapshot(retired.snapshot, expected)
  assert.ok(
    Number.isSafeInteger(retired.stoppedAt) &&
      retired.snapshot.verifiedAt <= retired.stoppedAt &&
      snapshot.observedAt >= retired.stoppedAt,
    'Offline receipt evidence must follow an acknowledged live snapshot and Runtime stop'
  )
  assertBuiltinSnapshot(snapshot, expected, true)
}

function assertBuiltinSnapshot(snapshot, expected, offline) {
  const active = expected.filter(plugin => !plugin.uninstalled)
  const accountsById = Map.groupBy(snapshot.accounts, plugin => plugin.pluginId)
  const runtimesById = Map.groupBy(snapshot.runtimes, plugin => plugin.pluginId)
  const kindsByName = Map.groupBy(snapshot.kinds, kind => kind.name)
  const receiptsById = new Map(
    snapshot.receipts.map(receipt => [Number(receipt.installed_kind_id), receipt])
  )
  assert.equal(
    snapshot.accounts.length,
    active.length,
    'Duplicate or missing builtin account installs'
  )
  assert.equal(
    snapshot.runtimes.length,
    active.length,
    'Duplicate or missing active builtin disk keys'
  )
  assert.equal(
    snapshot.kinds.length,
    expected.length,
    'Builtin account history lost an installation'
  )
  for (const plugin of expected) {
    const accounts = accountsById.get(plugin.pluginId) ?? []
    const runtimes = runtimesById.get(plugin.pluginId) ?? []
    const kinds = kindsByName.get(plugin.kindName) ?? []
    assert.equal(kinds.length, 1, `${plugin.name} has duplicate account history`)
    assert.equal(
      Number(kinds[0].id),
      plugin.id,
      `${plugin.name} changed account installation identity`
    )
    assert.equal(
      Boolean(kinds[0].is_active),
      !plugin.uninstalled,
      `${plugin.name} changed opt-out state`
    )
    if (plugin.uninstalled) {
      assert.equal(kinds[0].install_state, 'uninstalled', 'The uninstall tombstone was overwritten')
      assert.equal(accounts.length, 0, 'An uninstalled builtin returned to the account inventory')
      assert.equal(runtimes.length, 0, 'An uninstalled builtin returned to the active runtime')
      assert.equal(
        receiptsById.has(plugin.id),
        false,
        'An uninstalled builtin retained an unfinished device receipt'
      )
      continue
    }
    assert.equal(accounts.length, 1, `${plugin.name} has duplicate active account installs`)
    assert.equal(runtimes.length, 1, `${plugin.name} has duplicate active runtime keys`)
    for (const field of ['id', 'releaseId', 'version', 'enabled', 'updatePolicy', 'checksum'])
      assert.equal(accounts[0][field], plugin[field], `${plugin.name} changed ${field}`)
    const runtime = runtimes[0]
    assert.equal(runtime.key, plugin.runtimeKey, `${plugin.name} changed its active disk key`)
    assert.equal(runtime.installedId, plugin.id)
    assert.equal(runtime.version, plugin.version)
    assert.equal(runtime.checksum, plugin.checksum)
    assert.equal(runtime.enabled, plugin.enabled)
    assert.equal(
      runtime.generation,
      runtime.receivedGeneration,
      `${plugin.name} has a newer received sync still pending on disk`
    )
    assert.ok(
      runtime.acknowledgement?.success,
      `${plugin.name} has no matching successful real ACK`
    )
    const receipt = receiptsById.get(plugin.id)
    if (offline && receipt?.state === 'failed') {
      assert.equal(
        receipt.error_code,
        'PLUGIN_SYNC_FAILED',
        `${plugin.name} has an unrelated offline installation failure`
      )
    } else {
      assert.equal(
        receipt?.state,
        'installed',
        `${plugin.name} did not persist its installation ACK`
      )
      assert.ok(!receipt.error_code)
    }
    assert.equal(receipt.desired_release_id, plugin.releaseId)
    assert.equal(receipt.actual_release_id, plugin.releaseId)
  }
}

async function readSnapshot(cloud, target, expected, after, registrationWindow) {
  const ids = new Set(expected.map(plugin => plugin.pluginId))
  const byInstalledId = new Map(expected.map(plugin => [plugin.id, plugin]))
  const [inventory, text, [kinds, receipts]] = await Promise.all([
    pluginApi(cloud, '/plugins/installed'),
    readFile(join(target.home, 'capabilities/manifest-v2.json'), 'utf8'),
    cloud.executeDatabaseTransaction([
      {
        sql: `SELECT id, name, is_active, JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.installState')) AS install_state FROM kinds WHERE user_id=%s AND namespace=%s AND kind=%s AND name IN (${expected.map(() => '%s').join(',')})`,
        params: [1, 'default', 'InstalledPlugin', ...expected.map(plugin => plugin.kindName)],
      },
      {
        sql: `SELECT installed_kind_id, state, desired_release_id, actual_release_id, error_code FROM plugin_device_installations WHERE user_id=%s AND device_id=%s AND installed_kind_id IN (${expected.map(() => '%s').join(',')})`,
        params: [1, target.persistedDeviceId, ...expected.map(plugin => plugin.id)],
      },
    ]),
  ])
  const manifest = JSON.parse(text)
  const runtimes = Object.entries(manifest.plugins ?? {})
    .filter(([, plugin]) => ids.has(Number(plugin.cloud_plugin_id)))
    .map(([key, plugin]) => ({
      key,
      pluginId: Number(plugin.cloud_plugin_id),
      installedId: Number(plugin.installed_plugin_id),
      version: plugin.version,
      checksum: plugin.checksum,
      enabled: plugin.enabled,
      generation: plugin.plugin_sync_generation,
      receivedGeneration: target.observation.receivedPluginGeneration(plugin.installed_plugin_id),
      acknowledgement: registrationWindow
        ? registrationPluginAcknowledgement(
            target.observation,
            registrationWindow,
            byInstalledId.get(Number(plugin.installed_plugin_id))
          )
        : acknowledgedPluginGeneration(target.observation, plugin, plugin.installed_plugin_id, {
            at: after,
            pluginSync: { generation: 0 },
          }),
    }))
  return {
    observedAt: Date.now(),
    accounts: inventory.items
      .filter(plugin => ids.has(Number(plugin.spec.pluginId)))
      .map(accountState),
    runtimes,
    kinds,
    receipts,
  }
}

async function waitForSnapshot(cloud, target, expected, after, label, timeoutMs, window) {
  let lastError
  let snapshot
  try {
    await until(
      async () => {
        snapshot = await readSnapshot(cloud, target, expected, after, window)
        assert.equal(
          new Set(snapshot.accounts.map(plugin => plugin.pluginId)).size,
          snapshot.accounts.length,
          'Observed duplicate builtin account identities'
        )
        assert.equal(
          new Set(snapshot.runtimes.map(plugin => plugin.pluginId)).size,
          snapshot.runtimes.length,
          'Observed duplicate active builtin disk keys'
        )
        try {
          assertBuiltinLifecycleSnapshot(snapshot, expected)
          snapshot.verifiedAt = Date.now()
          return true
        } catch (error) {
          lastError = error
          return false
        }
      },
      Boolean,
      label,
      timeoutMs
    )
  } catch (error) {
    throw new Error(`${label}: ${lastError?.message ?? error.message}`, {
      cause: lastError ?? error,
    })
  }
  return snapshot
}

async function repeatedReconciliation(cloud, target, expected, evidence, label, timeoutMs) {
  const registration = target.observation.registrations.at(-1)
  assert.ok(
    registration?.deviceRecordId > 0,
    'No indexed Device record in the real registration ACK'
  )
  assert.equal(registration.deviceRecordId, Number(target.device.id))
  for (let pass = 1; pass <= 2; pass += 1) {
    const startedAt = Date.now()
    const response = await fetch(
      `${target.proxy.url}/api/plugins/builtin/reconcile?trigger=e2e-duplicate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: target.deviceRouteId,
          deviceRecordId: registration.deviceRecordId,
        }),
        signal: AbortSignal.timeout(30_000),
      }
    )
    assert.equal(response.status, 200, 'An idempotent builtin coordination request failed')
    const counts = await response.json()
    assert.deepEqual(counts, { createdCount: 0, updatedCount: 0, skippedCount: expected.length })
    await pluginApi(
      cloud,
      `/plugins/installed/sync-device?device_id=${encodeURIComponent(target.deviceRouteId)}&reconcile=true&trigger=e2e-duplicate`,
      'POST'
    )
    const snapshot = await waitForSnapshot(
      cloud,
      target,
      expected,
      startedAt,
      `${label} pass ${pass}`,
      timeoutMs
    )
    evidence.push({
      case: label,
      pass,
      deviceRecordId: registration.deviceRecordId,
      counts,
      snapshot,
    })
  }
}

async function nextReleaseSource(resources, resultDir, plugin) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(plugin.version)
  assert.ok(match, `The builtin fixture needs a plain SemVer version: ${plugin.name}`)
  const version = `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
  const directory = join(resultDir, 'builtin-lifecycle-releases', `${plugin.name}-${version}`)
  await cp(join(resources, 'wework-personal/plugins', plugin.name), directory, { recursive: true })
  for (const format of ['.codex-plugin', '.claude-plugin']) {
    const path = join(directory, format, 'plugin.json')
    let manifest
    try {
      manifest = JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    await writeFile(path, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
  }
  return { slug: plugin.name, version, packageRoot: directory, visibility: 'public' }
}

async function reconnectCloud(cloud, target, timeoutMs, registrationWindowMs) {
  const previous = target.observation.registrations.at(-1)
  const count = target.observation.registrations.length
  await stopProcessGroup(cloud.remoteExecutor)
  cloud.remoteExecutor = await cloud.spawnExecutor(
    cloud.remoteExecutorEnv,
    cloud.remoteExecutorLogPath
  )
  const registration = await until(
    () => target.observation.registrations.slice(count).find(value => value.deviceRecordId > 0),
    Boolean,
    'The cloud reconnect did not return a real indexed registration ACK',
    timeoutMs
  )
  assert.equal(registration.runtimeInstanceId, previous.runtimeInstanceId)
  assert.equal(registration.deviceRecordId, Number(target.device.id))
  assert.equal(registration.deviceRouteId, target.deviceRouteId)
  const deadline = builtinRegistrationDeadline(registration, registrationWindowMs)
  return until(
    async () => {
      await target.runtime.refresh()
      return completedBuiltinRegistration(
        target.observation,
        registration,
        registrationWindowMs,
        target.runtime
      )
    },
    Boolean,
    'Automatic registration did not complete its ordinary plugin sync after reconnect',
    Math.min(timeoutMs, Math.max(1, deadline - Date.now()))
  )
}

async function changeState(cloud, target, plugin, update) {
  const response = await fetch(
    `${cloud.backendUrl}/api/plugins/installed/${plugin.id}?device_id=${encodeURIComponent(target.deviceRouteId)}`,
    {
      method: update ? 'PUT' : 'DELETE',
      headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
      ...(update ? { body: JSON.stringify(update) } : {}),
      signal: AbortSignal.timeout(180_000),
    }
  )
  assert.ok(response.ok, `Builtin state change failed: ${plugin.name} HTTP ${response.status}`)
}

function desktopRepairRequests(target, plugin, startedAt, completedAt) {
  const request = target.observation.reconciliations.find(
    value =>
      value.path === `/api/plugins/installed/${plugin.installedId}/sync-device` &&
      value.deviceId === target.deviceRouteId &&
      value.at >= startedAt &&
      value.completedAt <= completedAt &&
      value.statusCode === 200
  )
  assert.ok(request, 'No successful ordinary individual sync occurred during the desktop pass')
  const catalogRead = target.proxy.requests.find(
    value =>
      value.path === '/api/plugins/marketplace' &&
      value.method === 'GET' &&
      Date.parse(value.receivedAt) >= startedAt &&
      Date.parse(value.completedAt) <= completedAt &&
      value.responseCompleted &&
      value.status === 200
  )
  assert.ok(catalogRead, 'The desktop repair pass did not read its real pending marketplace')
  return { request, catalogRead }
}

async function verifyDesktopRepair(cloud, control, { target, plugin }, timeoutMs) {
  const startedAt = Date.now()
  const changed = await cloud.executeDatabase(
    "UPDATE plugin_device_installations SET state='pending', actual_release_id=0, error_code='', error_message='', attempt_count=0 WHERE user_id=%s AND device_id=%s AND installed_kind_id=%s",
    [1, target.persistedDeviceId, plugin.installedId]
  )
  assert.equal(changed.affected, 1, 'The ordinary desktop repair fixture has no exact receipt')
  const pass = JSON.parse(
    await control.command('runPluginAutoUpdatePass', 'body', {
      value: `${target.proxy.url}/api`,
      timeoutMs: Math.min(timeoutMs, 30_000),
    })
  )
  const completedAt = Date.now()
  assert.equal(pass.localSyncAvailable, false, 'The checkpoint must exercise individual repair')
  assert.equal(pass.result?.failedCount, 0, 'The real desktop repair pass failed')
  assert.equal(pass.result.updatedCount, 0, 'The pending repair unexpectedly advanced a release')
  const requests = desktopRepairRequests(target, plugin, startedAt, completedAt)
  const [receipt] = await cloud.queryDatabase(
    'SELECT state, desired_release_id, actual_release_id FROM plugin_device_installations WHERE user_id=%s AND device_id=%s AND installed_kind_id=%s',
    [1, target.persistedDeviceId, plugin.installedId]
  )
  assert.equal(receipt?.state, 'installed')
  assert.equal(receipt.actual_release_id, plugin.releaseId)
  assert.equal(receipt.desired_release_id, plugin.releaseId)
  return {
    installedPluginId: plugin.installedId,
    startedAt,
    completedAt,
    pass,
    ...requests,
    receipt,
  }
}

function pausePluginRequests(proxy) {
  const previous = proxy.rule
  const inFlight = proxy.requests.filter(
    entry =>
      entry.path.startsWith('/api/plugins/') &&
      !entry.responseCompleted &&
      (!entry.cancelled || (entry.forwarded && isBuiltinWrite(entry)))
  )
  const held = []
  proxy.rule = (entry, request) => {
    if (!entry.path.startsWith('/api/plugins/')) return previous(entry, request)
    held.push(entry)
    return 'pause-request'
  }
  return {
    inFlight,
    restore() {
      proxy.rule = previous
      for (const entry of held) entry.cancel?.()
    },
  }
}

export function pluginRequestDrained(entry, completion, deviceRecordId) {
  if (entry.responseCompleted) return true
  if (!entry.forwarded) return Boolean(entry.cancelled)
  if (!isBuiltinWrite(entry)) return Boolean(entry.cancelled)
  const finished = completion.finished.get(entry.requestIdFingerprint)
  if (!finished) return false
  assert.equal(finished.userId, 1, 'A Backend completion belonged to another account')
  assert.equal(
    finished.deviceRecordId,
    Number(deviceRecordId),
    'A Backend completion belonged to another Device'
  )
  return true
}

function isBuiltinWrite(entry) {
  return (
    entry.path === '/api/plugins/builtin/reconcile' ||
    entry.path === '/api/plugins/installed/sync-device'
  )
}

export async function retireBuiltinRuntime(target, completion, stop) {
  const remote = pausePluginRequests(target.proxy)
  const deliveryWasPaused = target.proxy.paused
  const socketsWereDisconnected = target.proxy.webSocketsDisconnected
  try {
    await until(
      async () => {
        await completion.refresh()
        return remote.inFlight.every(entry =>
          pluginRequestDrained(entry, completion, target.device.id)
        )
      },
      Boolean,
      'Forwarded builtin work has no matched Backend completion; the Runtime cannot be retired before publication',
      30_000
    )
    // Freeze incoming Socket.IO work while already delivered batches can still ACK.
    target.proxy.pauseDeviceDelivery(true)
    await stop()
    // A paused upstream can remain half-open after the Runtime exits.
    target.proxy.disconnectWebSockets(true)
    await until(
      () => target.proxy.websockets.size,
      count => count === 0,
      'The retired Runtime socket must close before downstream delivery resumes',
      10_000
    )
  } finally {
    target.proxy.disconnectWebSockets(socketsWereDisconnected)
    target.proxy.pauseDeviceDelivery(deliveryWasPaused)
    remote.restore()
  }
}

export async function verifyBuiltinLifecycle({
  cloud,
  target,
  resources,
  listings,
  desktopObservation,
  desktopRepair,
  control,
  resultDir,
  evidence,
  timeoutMs,
  registrationWindowMs,
  backendCompletion,
}) {
  const official = new Map(listings.map(plugin => [Number(plugin.id), plugin]))
  const expected = (await pluginApi(cloud, '/plugins/installed')).items
    .filter(plugin => official.has(Number(plugin.spec.pluginId)))
    .map(accountState)
  assert.equal(expected.length, listings.length, 'The lifecycle fixture lost a default builtin')
  const byName = new Map(expected.map(plugin => [plugin.name, plugin]))
  const baseline = await readSnapshot(cloud, target, expected, 0)
  const baselineRuntimes = new Map(baseline.runtimes.map(plugin => [plugin.pluginId, plugin]))
  for (const plugin of expected) {
    const runtime = baselineRuntimes.get(plugin.pluginId)
    assert.ok(runtime, `${plugin.name} has no initial builtin runtime key`)
    plugin.runtimeKey = runtime.key
  }
  assertBuiltinLifecycleSnapshot(baseline, expected)
  evidence.push({
    case: 'builtin-lifecycle-initial-account-and-disk-identities',
    snapshot: baseline,
  })
  for (const name of Object.values(STATES))
    assert.ok(byName.has(name), `Missing builtin lifecycle fixture: ${name}`)
  await changeState(cloud, target, byName.get(STATES.disabled), { enabled: false })
  byName.get(STATES.disabled).enabled = false
  await changeState(cloud, target, byName.get(STATES.manual), { updatePolicy: 'manual' })
  byName.get(STATES.manual).updatePolicy = 'manual'
  await changeState(cloud, target, byName.get(STATES.uninstalled))
  byName.get(STATES.uninstalled).uninstalled = true
  await repeatedReconciliation(
    cloud,
    target,
    expected,
    evidence,
    'builtin-same-release-preserves-state-and-identities',
    timeoutMs
  )

  const beforePublication = expected.map(plugin => ({ ...plugin }))
  let retiredSnapshot
  await retireBuiltinRuntime(target, backendCompletion, async () => {
    // HTTP completion does not drain Socket.IO batches already received by the Runtime.
    retiredSnapshot = await waitForSnapshot(
      cloud,
      target,
      beforePublication,
      0,
      'The Runtime cannot retire before its latest received plugin sync is acknowledged',
      Math.min(timeoutMs, 30_000)
    )
    await stopProcessGroup(cloud.remoteExecutor)
  })
  const retired = { snapshot: retiredSnapshot, stoppedAt: Date.now() }
  evidence.push({ case: 'builtin-runtime-stopped-after-persisted-installation-acks', ...retired })
  const sources = await Promise.all(
    Object.values(STATES).map(name => nextReleaseSource(resources, resultDir, byName.get(name)))
  )
  const publications = await cloud.publishPluginSources(
    [...sources, sources[0]].map(source => source.packageRoot),
    ['--visibility', 'public']
  )
  assert.equal(publications.length, sources.length + 1)
  const releases = sources.map((source, index) => ({ source, published: publications[index] }))
  for (const { source, published } of releases) {
    const name = source.slug
    assert.equal(
      published.pluginId,
      byName.get(name).pluginId,
      'Official publication created another plugin identity'
    )
    assert.notEqual(published.releaseId, byName.get(name).releaseId)
    if (name === STATES.auto || name === STATES.disabled) {
      Object.assign(byName.get(name), {
        releaseId: published.releaseId,
        version: published.version,
        checksum: `sha256:${published.sha256}`,
      })
    }
  }
  const duplicate = publications.at(-1)
  assert.equal(
    duplicate.sha256,
    releases[0].published.sha256,
    'Repeated publication changed immutable package bytes'
  )
  assert.equal(duplicate.releaseId, releases[0].published.releaseId)
  assert.equal(duplicate.created, false, 'Same-byte publication created another official release')
  evidence.push({
    case: 'four-official-builtin-releases-published-with-idempotent-byte-identity',
    releases: releases.map(({ published }) => published),
    duplicate,
  })
  await until(
    async () =>
      new Map(
        (await pluginApi(cloud, '/plugins/marketplace')).items.map(plugin => [
          Number(plugin.id),
          plugin,
        ])
      ),
    catalog =>
      releases.every(({ published }) => {
        const plugin = catalog.get(published.pluginId)
        return (
          plugin?.ownerUserId === 0 &&
          plugin.manifest?.weworkBuiltin === true &&
          plugin.latestReleaseId === published.releaseId
        )
      }),
    'The formal publisher did not expose all four ready official builtin updates',
    timeoutMs
  )

  const beforeRegistration = await readSnapshot(cloud, target, beforePublication, 0)
  evidence.push({
    case: 'published-builtin-updates-have-not-upgraded-account-or-stopped-runtime',
    snapshot: beforeRegistration,
  })
  assertBuiltinOfflineSnapshot(beforeRegistration, beforePublication, retired)
  const automatic = await reconnectCloud(cloud, target, timeoutMs, registrationWindowMs)
  const snapshot = await waitForSnapshot(
    cloud,
    target,
    expected,
    automatic.request.at,
    'Automatic builtin update did not preserve disabled/manual/uninstalled choices',
    timeoutMs,
    automatic
  )
  evidence.push({
    case: 'automatic-builtin-registration-upgrade-preserves-user-choices',
    ...automatic,
    snapshot,
  })
  await repeatedReconciliation(
    cloud,
    target,
    expected,
    evidence,
    'builtin-new-release-preserves-state-and-identities',
    timeoutMs
  )
  const repair = await verifyDesktopRepair(cloud, control, desktopRepair, timeoutMs)
  const installedIds = new Set(expected.map(plugin => String(plugin.id)))
  const desktopSyncRequests = desktopObservation.writes.filter(request => {
    const match = /^\/api\/plugins\/installed\/(\d+)\/sync-device$/.exec(request.path)
    return request.method === 'POST' && match && installedIds.has(match[1])
  })
  evidence.push({
    case: 'cloud-builtins-do-not-trigger-desktop-individual-sync',
    configuration: { pluginLocalSyncEnabled: false },
    desktopRepair: repair,
    installedPluginIds: [...installedIds],
    individualSyncRequestCount: desktopSyncRequests.length,
    requests: desktopSyncRequests,
  })
  assert.equal(
    desktopSyncRequests.length,
    0,
    'Cloud builtin installs triggered unnecessary individual sync requests from the desktop'
  )
}
