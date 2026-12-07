import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { stageCloudBuiltinPlugins } from '../../../../scripts/stage-cloud-builtin-plugins.mjs'
import { stopProcessGroup } from '../process-lifecycle.mjs'
import { CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID } from '../modules/shared.mjs'
import {
  accountPlugin,
  materializedPlugin,
  pluginApi,
  until,
} from '../modules/plugin-regression-fixture.mjs'
import {
  acknowledgedPluginGeneration,
  assertRetainedPluginUnchanged,
  latestPluginSyncRequest,
  observedRetainedPluginSync,
  observePluginSyncTransport,
} from '../modules/plugin-sync-observer.mjs'
import { startRealObjectStorage } from '../modules/real-object-storage.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import {
  builtinRegistrationSnapshot,
  builtinRegistrationDeadline,
  cloudRegistrationReadiness,
  completedBuiltinRegistration,
  verifyBuiltinLifecycle,
} from './plugin-periodic-reconcile-builtins.mjs'

const RECONCILE_ENV = {
  LOCAL_PLUGIN_RECONCILE_INTERVAL: '90',
  LOCAL_PLUGIN_RECONCILE_JITTER: '18',
  LOCAL_HEARTBEAT_INTERVAL: '1',
}
const MIN_RECONCILE_DELAY_MS = Number(RECONCILE_ENV.LOCAL_PLUGIN_RECONCILE_INTERVAL) * 1_000
const MAX_RECONCILE_DELAY_MS =
  MIN_RECONCILE_DELAY_MS + Number(RECONCILE_ENV.LOCAL_PLUGIN_RECONCILE_JITTER) * 1_000
const REGISTRATION_ACK_TIMEOUT_MS = 10_000
const SETUP_RECONCILE_MARGIN_MS = 30_000

function latestReconcileAt(observation, beforeAt) {
  return observation.reconciliations
    .filter(value => value.trigger === 'periodic' && value.at < beforeAt)
    .at(-1)?.at
}

export function assertReconcileSchedule(observation, registeredAt, request) {
  const ticks = observation.reconciliations.filter(
    value =>
      value.trigger === 'periodic' &&
      value.reconcile &&
      value.at >= registeredAt &&
      value.at <= request.at
  ).length
  assert.ok(ticks > 0, 'Recovery must have an observed periodic reconcile request')
  // Registration is observed before its ACK starts the timer. Successive HTTP
  // arrival times are not timer starts: variable transport latency can make
  // their difference shorter than the configured minimum interval.
  const elapsedMs = request.at - registeredAt
  assert.ok(
    elapsedMs >= ticks * MIN_RECONCILE_DELAY_MS &&
      elapsedMs <= ticks * MAX_RECONCILE_DELAY_MS + REGISTRATION_ACK_TIMEOUT_MS,
    `Periodic request ${ticks} did not use the configured ${MIN_RECONCILE_DELAY_MS}–${MAX_RECONCILE_DELAY_MS}ms schedule: ${elapsedMs}ms since registration`
  )
  return { ticks, elapsedMs }
}

// Fixture setup can cross a production timer tick on a loaded runner. Align the
// fault injection before the next tick instead of changing the timer interval.
async function waitForSafeReconcileWindow(target) {
  const { observation, baseline } = target
  while (true) {
    const scheduledAt = latestReconcileAt(observation, Date.now()) ?? baseline.registeredAt
    if (scheduledAt + MIN_RECONCILE_DELAY_MS - Date.now() > SETUP_RECONCILE_MARGIN_MS) {
      return scheduledAt
    }
    const reconciliationCount = observation.reconciliations.filter(
      value => value.trigger === 'periodic'
    ).length
    await until(
      () =>
        observation.reconciliations.filter(value => value.trigger === 'periodic').length >
        reconciliationCount,
      Boolean,
      `${target.kind} did not reach the next production reconcile window`,
      MAX_RECONCILE_DELAY_MS + REGISTRATION_ACK_TIMEOUT_MS
    )
  }
}

// A complete reconciliation advances ordering metadata for all managed plugins.
// Compare the unrelated plugin's actual identity, content, state and runtime.
function pluginRuntime(plugin) {
  return Object.fromEntries(
    [
      'managed',
      'name',
      'key',
      'marketplace',
      'installed_plugin_id',
      'cloud_plugin_id',
      'version',
      'checksum',
      'enabled',
      'component_states',
      'store_path',
      'runtime',
      'previous',
    ].map(key => [key, plugin[key]])
  )
}

function baselineSyncComplete(target, request) {
  const reconciliation = target.observation.reconciliations?.at(-1)
  return (
    !reconciliation ||
    (reconciliation.completedAt !== undefined && request?.at >= reconciliation.at)
  )
}

// Waiting for another Runtime's safe window can cross this Runtime's timer.
// Refresh ordering metadata only after its observed generation is acknowledged.
export async function settleRetainedPluginBaseline(target, retained, timeoutMs) {
  return until(
    async () => {
      const plugin = await materializedPlugin(target.home, retained.installedId)
      assert.deepEqual(
        pluginRuntime(plugin),
        pluginRuntime(target.retainedBefore),
        'Reconcile window alignment altered the retained plugin runtime'
      )
      const request = latestPluginSyncRequest(
        target.observation.capabilities.filter(value =>
          value.pluginIds.includes(String(retained.installedId))
        )
      )
      return {
        plugin,
        request,
        acknowledgement: request
          ? acknowledgedPluginGeneration(target.observation, plugin, retained.installedId, request)
          : null,
      }
    },
    value =>
      // A timer request may already be in flight before its capability arrives.
      baselineSyncComplete(target, value.request) &&
      value.acknowledgement?.success === true &&
      value.plugin.plugin_sync_generation === value.request.pluginSync.generation,
    `${target.kind} retained plugin baseline did not settle after window alignment`,
    timeoutMs
  )
}

export async function settleReconcileBaselines(targets, retained, timeoutMs) {
  return until(
    async () => {
      await Promise.all(targets.map(waitForSafeReconcileWindow))
      const settled = await Promise.all(
        targets.map(target => settleRetainedPluginBaseline(target, retained, timeoutMs))
      )
      // Filesystem reads and ACK settlement can outlive an earlier safe window.
      // All targets must still be safe at the same fault-injection boundary.
      const now = Date.now()
      const scheduled = targets.map(
        target => latestReconcileAt(target.observation, now) ?? target.baseline.registeredAt
      )
      if (
        scheduled.some(
          (at, index) =>
            at + MIN_RECONCILE_DELAY_MS - now <= SETUP_RECONCILE_MARGIN_MS ||
            !baselineSyncComplete(targets[index], settled[index].request)
        )
      )
        return null
      for (const [index, target] of targets.entries()) {
        target.baseline.scheduledAt = scheduled[index]
      }
      return settled
    },
    Boolean,
    'Runtime baselines did not settle inside a shared safe reconcile window',
    MAX_RECONCILE_DELAY_MS + timeoutMs
  )
}

// Only the selected real Socket.IO change frame is withheld. MySQL, APIs,
// Electron, IPC, Executor, package storage and the timer remain real.
export async function createDesktopScenario({
  captureScreenshot,
  executorHome,
  resultDir,
  workbenchReadyTimeoutMs,
}) {
  const builtinResources = await stageCloudBuiltinPlugins(
    fileURLToPath(new URL('../../../../', import.meta.url)),
    join(resultDir, 'cloud-builtin-resources')
  )
  const builtinNames = new Set(
    JSON.parse(await readFile(join(builtinResources, 'build.json'), 'utf8')).plugins.map(
      plugin => plugin.name
    )
  )
  const objectStorage = await startRealObjectStorage(resultDir, workbenchReadyTimeoutMs)
  const appEnvironment = { ...RECONCILE_ENV }
  const evidence = []
  let cloud
  let proxy
  let observation
  let cloudProxy
  let cloudObservation
  let missedInstalledId
  let builtinListings
  let builtinTarget
  const diagnostics = () => ({
    objectStorage: 'MinIO',
    evidence,
    capabilities: observation?.capabilities,
    acknowledgements: observation?.acknowledgements,
    registrations: observation?.registrations,
    heartbeats: observation?.heartbeats,
    reconciliations: observation?.reconciliations,
    requests: proxy?.requests,
    heldChange: observation?.gate.held,
    cloud: cloudObservation,
  })

  async function update(item, deviceId, body) {
    const response = await fetch(
      `${cloud.backendUrl}/api/plugins/installed/${item.installedId}?device_id=${encodeURIComponent(deviceId)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(workbenchReadyTimeoutMs),
      }
    )
    assert.ok(response.ok, `Real plugin runtime-state update failed: HTTP ${response.status}`)
    return response.json()
  }

  async function install(slug, deviceRouteId) {
    const release = await cloud.publishPluginRelease({
      slug,
      version: '1.0.0',
      skills: { [slug]: `Use ${slug} for periodic recovery verification` },
    })
    await pluginApi(
      cloud,
      `/plugins/marketplace/${release.pluginId}/install?device_id=${encodeURIComponent(deviceRouteId)}`,
      'POST'
    )
    const installed = await accountPlugin(cloud, slug)
    assert.ok(installed, 'Real periodic-recovery fixture has no account installation')
    return { ...release, slug, installedId: Number(installed.metadata.labels.id) }
  }

  async function settledSetup(targets, operate, existing) {
    const previous = existing
      ? await cloud.queryDatabase(
          'SELECT device_id, CAST(last_sync_at AS CHAR) AS last_sync_at FROM plugin_device_installations WHERE user_id = %s AND installed_kind_id = %s',
          [1, existing.installedId]
        )
      : []
    const offsets = targets.map(target => target.observation.capabilities.length)
    const fixture = await operate()
    await Promise.all(
      targets.map(async (target, index) => {
        await until(
          () =>
            target.observation.capabilities
              .slice(offsets[index])
              .filter(
                value =>
                  value.scope === 'plugin_delta' &&
                  value.pluginIds.includes(String(fixture.installedId))
              ),
          values => values.length > 0,
          `${target.kind} did not receive its actual setup delta`,
          workbenchReadyTimeoutMs
        )
        const before = previous.find(row => row.device_id === target.persistedDeviceId)
        const settled = await until(
          async () => {
            // Full syncs and newer deltas can advance the installed generation
            // while setup is settling. Match the current request on every poll.
            const requests = target.observation.capabilities
              .slice(offsets[index])
              .filter(value => value.pluginIds.includes(String(fixture.installedId)))
            const generations = requests.map(request => request.pluginSync.generation)
            assert.equal(
              new Set(generations).size,
              requests.length,
              `${target.kind} received duplicate setup syncs for the same generation`
            )
            // Full snapshots can overtake an allocated delta. Settle against
            // the highest intent, never an older frame that happened to arrive last.
            const request = latestPluginSyncRequest(requests)
            const plugin = await materializedPlugin(target.home, fixture.installedId)
            return {
              request,
              acknowledgement: acknowledgedPluginGeneration(
                target.observation,
                plugin,
                fixture.installedId,
                request
              ),
              plugin,
              rows: await cloud.queryDatabase(
                'SELECT state, desired_release_id, actual_release_id, error_code, CAST(last_sync_at AS CHAR) AS last_sync_at FROM plugin_device_installations WHERE user_id = %s AND installed_kind_id = %s AND device_id = %s',
                [1, fixture.installedId, target.persistedDeviceId]
              ),
            }
          },
          value =>
            value.acknowledgement?.success === true &&
            value.plugin?.plugin_sync_generation === value.request.pluginSync.generation &&
            value.rows.length === 1 &&
            value.rows[0].state === 'installed' &&
            value.rows[0].desired_release_id === fixture.releaseId &&
            value.rows[0].actual_release_id === fixture.releaseId &&
            !value.rows[0].error_code &&
            (!before || value.rows[0].last_sync_at !== before.last_sync_at),
          `${target.kind} setup ACK, Runtime generation and persisted result did not settle`,
          workbenchReadyTimeoutMs
        )
        assert.deepEqual(settled.acknowledgement.pluginSync, settled.request.pluginSync)
        evidence.push({
          case: 'setup-delta-acknowledged-and-persisted-before-baseline',
          target: target.kind,
          installedId: fixture.installedId,
          generation: settled.request.pluginSync.generation,
          scope: settled.request.scope,
          currentGeneration: settled.plugin.plugin_sync_generation,
          currentGenerationAcknowledgement: settled.acknowledgement,
          persisted: settled.rows,
        })
      })
    )
    return fixture
  }

  async function waitForAutomaticRecovery({ target, item, baseline, retained }) {
    const { observation, home, deviceRouteId } = target
    const deadline = baseline.scheduledAt + MAX_RECONCILE_DELAY_MS + workbenchReadyTimeoutMs
    let lastProgressAt = 0
    while (Date.now() < deadline) {
      if (observation.gate.error) throw observation.gate.error
      assert.equal(
        observation.registrations.length,
        baseline.registrationCount,
        'A reconnect replaced the periodic recovery path'
      )
      const requests = observation.reconciliations.filter(
        value => value.trigger === 'periodic' && value.at >= target.recoveryStartedAt
      )
      assert.ok(requests.length <= 1, 'Recovery issued duplicate reconcile requests')
      const current = await materializedPlugin(home, item.installedId)
      if (
        current?.enabled === false &&
        current.component_states?.[`skill:${item.slug}`] === false
      ) {
        assert.equal(requests.length, 1, 'Runtime recovered without its production reconcile timer')
        const request = requests[0]
        assert.equal(request.reconcile, true)
        assert.equal(request.trigger, 'periodic')
        assert.equal(request.deviceId, deviceRouteId, 'Periodic pull used a stale device route')
        const schedule = assertReconcileSchedule(observation, baseline.registeredAt, request)
        return { current, request, ...schedule }
      }
      const unchanged = await materializedPlugin(home, retained.installedId)
      const sync = observedRetainedPluginSync(
        observation,
        unchanged,
        baseline.retained,
        deviceRouteId
      )
      if (sync && !sync.acknowledgement) {
        // Manifest publication precedes the real transport ACK. Wait for that
        // exact ACK instead of rejecting an otherwise valid in-flight snapshot.
        await until(
          () =>
            observedRetainedPluginSync(observation, unchanged, baseline.retained, deviceRouteId),
          value => Boolean(value?.acknowledgement),
          'The retained plugin ordering change had no successful complete-sync ACK'
        )
      }
      assertRetainedPluginUnchanged(unchanged, baseline.retained, observation, deviceRouteId)
      if (Date.now() - lastProgressAt >= 30_000) {
        lastProgressAt = Date.now()
        console.log(
          `[plugin-periodic-reconcile:${target.kind}] waiting for production timer: ` +
            `${Math.floor((Date.now() - baseline.registeredAt) / 1000)}s; ` +
            `heartbeats=${observation.heartbeats.length - baseline.heartbeatCount}`
        )
      }
      await new Promise(resolve => setTimeout(resolve, 2_000))
    }
    throw new Error('The production plugin reconcile timer did not recover the missed change')
  }

  async function configOnlyCloudTarget() {
    const original = await cloud.device(CLOUD_DEVICE_ID)
    assert.ok(original, 'The real cloud Executor has no owned Device fixture')
    const restart = {
      case: 'cloudConfig-only-registration-readiness',
      previousRegistration: cloudObservation.registrations.at(-1),
      registrationCountBeforeStop: cloudObservation.registrations.length,
    }
    evidence.push(restart)
    await stopProcessGroup(cloud.remoteExecutor)
    await cloud.waitForDeviceStatus(CLOUD_DEVICE_ID, 'offline', cloud.remoteExecutorLogPath)
    const logicalId = 'plugin-periodic-cloud-logical'
    const changed = await cloud.executeDatabase(
      'UPDATE kinds SET name = %s, `json` = JSON_SET(JSON_REMOVE(`json`, %s), %s, %s, %s, JSON_OBJECT(%s, %s, %s, %s)) WHERE user_id = %s AND namespace = %s AND kind = %s AND id = %s AND name = %s',
      [
        logicalId,
        '$.spec.deviceId',
        '$.metadata.name',
        logicalId,
        '$.spec.cloudConfig',
        'deviceId',
        CLOUD_DEVICE_ID,
        'sandboxId',
        logicalId,
        1,
        'default',
        'Device',
        original.id,
        CLOUD_DEVICE_ID,
      ]
    )
    assert.equal(changed.affected, 1, 'Cloud identity fixture must update exactly its owned row')
    cloud.remoteExecutorEnv.WEGENT_BACKEND_URL = cloudProxy.url
    cloud.remoteExecutorEnv.WEGENT_SOCKET_URL = cloudProxy.url
    Object.assign(cloud.remoteExecutorEnv, RECONCILE_ENV)
    restart.baseline = {
      registrationCount: cloudObservation.registrations.length,
      heartbeatCount: cloudObservation.heartbeats.length,
      spawnedAt: Date.now(),
      deviceId: CLOUD_DEVICE_ID,
      runtimeInstanceId: original.runtime_instance_id,
      deviceRecordId: Number(original.id),
    }
    cloud.remoteExecutor = await cloud.spawnExecutor(
      cloud.remoteExecutorEnv,
      cloud.remoteExecutorLogPath
    )
    // The shared devices API currently looks up this legacy cloud shape by its
    // logical name. Keep that unrelated status path outside this plugin test.
    // Executor emits its first liveness heartbeat only after a successful
    // registration ACK, so observing a request alone cannot satisfy readiness.
    const readiness = await until(
      () => cloudRegistrationReadiness(cloudObservation, restart.baseline),
      Boolean,
      'The cloudConfig-only Runtime did not heartbeat after its real registration ACK',
      workbenchReadyTimeoutMs
    )
    restart.readiness = readiness
    assert.ok(cloudProxy.websockets.size > 0, 'The registered cloud Runtime has no real socket')
    const rows = await cloud.queryDatabase(
      'SELECT id, name AS device_id, JSON_CONTAINS_PATH(`json`, %s, %s) AS has_device_id, JSON_UNQUOTE(JSON_EXTRACT(`json`, %s)) AS socket_id, JSON_UNQUOTE(JSON_EXTRACT(`json`, %s)) AS runtime_instance_id FROM kinds WHERE user_id = %s AND namespace = %s AND kind = %s AND is_active = TRUE AND id = %s',
      [
        'one',
        '$.spec.deviceId',
        '$.spec.cloudConfig.deviceId',
        '$.spec.runtimeInstanceId',
        1,
        'default',
        'Device',
        original.id,
      ]
    )
    assert.equal(rows.length, 1)
    const [registered] = rows
    assert.equal(registered.device_id, logicalId)
    assert.equal(registered.runtime_instance_id, original.runtime_instance_id)
    assert.equal(rows[0].has_device_id, 0)
    assert.equal(rows[0].socket_id, CLOUD_DEVICE_ID)
    evidence.push({
      case: 'real-cloud-registration-uses-only-cloudConfig-identity',
      readinessSource: 'registered-socket-heartbeat-and-owned-device-row',
      readiness,
      rows,
    })
    return {
      kind: 'cloudConfig-only',
      device: registered,
      deviceRouteId: CLOUD_DEVICE_ID,
      persistedDeviceId: logicalId,
      home: dirname(cloud.remoteCodexHome),
      proxy: cloudProxy,
      observation: cloudObservation,
    }
  }

  async function verifyBuiltinRegistration(target) {
    const registration = target.observation.registrations.at(-1)
    assert.ok(registration, 'Cloud builtin installation requires an observed real registration')
    const deadline = builtinRegistrationDeadline(registration, MIN_RECONCILE_DELAY_MS)
    const progress = {
      case: 'builtin-registration-last-state',
      target: target.kind,
      deviceRouteId: target.deviceRouteId,
      persistedDeviceId: target.persistedDeviceId,
      registration,
      expectedCount: builtinNames.size,
    }
    evidence.push(progress)
    const settled = await until(
      async () => {
        progress.at = Date.now()
        progress.stage = 'waiting-registration-sync'
        const completed = completedBuiltinRegistration(
          target.observation,
          registration,
          MIN_RECONCILE_DELAY_MS
        )
        const request = completed?.request
        progress.request = request ?? null
        if (!request?.completedAt) return null
        progress.stage = 'waiting-account-installs'
        const account = (await pluginApi(cloud, '/plugins/installed')).items.filter(item =>
          builtinNames.has(item.spec.source.pluginKey)
        )
        progress.accountCount = account.length
        if (account.length !== builtinNames.size) return null
        progress.stage = 'reading-runtime-and-receipts'
        const manifest = JSON.parse(
          await readFile(join(target.home, 'capabilities/manifest-v2.json'), 'utf8')
        )
        const runtimes = new Map(
          Object.values(manifest.plugins ?? {}).map(plugin => [plugin.installed_plugin_id, plugin])
        )
        progress.runtimeInstalledIds = [...runtimes.keys()]
        const ids = account.map(item => Number(item.metadata.labels.id))
        const rows = await cloud.queryDatabase(
          `SELECT installed_kind_id, state, desired_release_id, actual_release_id, error_code FROM plugin_device_installations WHERE user_id = %s AND device_id = %s AND installed_kind_id IN (${ids.map(() => '%s').join(',')})`,
          [1, target.persistedDeviceId, ...ids]
        )
        const byId = new Map(rows.map(row => [Number(row.installed_kind_id), row]))
        const plugins = account.map(item => {
          const id = Number(item.metadata.labels.id)
          const runtime = runtimes.get(id)
          const listing = builtinListings.find(value => value.name === item.spec.source.pluginKey)
          const persisted = byId.get(id)
          const acknowledgement = acknowledgedPluginGeneration(target.observation, runtime, id, {
            at: request.at,
            beforeAt: request.completedAt,
            pluginSync: { generation: 0 },
          })
          return {
            id,
            runtime,
            expectedChecksum: item.spec.packageRef?.checksum,
            listing,
            persisted,
            acknowledgement,
          }
        })
        progress.stage = 'waiting-installed-and-acknowledged'
        progress.plugins = builtinRegistrationSnapshot(plugins)
        return {
          request,
          plugins,
          ready: plugins.every(
            ({ runtime, expectedChecksum, listing, persisted, acknowledgement }) =>
              runtime?.managed &&
              runtime.version === listing.version &&
              Boolean(expectedChecksum) &&
              runtime.checksum === expectedChecksum &&
              acknowledgement?.success === true &&
              persisted?.state === 'installed' &&
              persisted.desired_release_id === listing.latestReleaseId &&
              persisted.actual_release_id === listing.latestReleaseId &&
              !persisted.error_code
          ),
        }
      },
      value => value?.ready,
      `${target.kind} registration did not install and acknowledge every official builtin`,
      Math.min(workbenchReadyTimeoutMs, Math.max(1, deadline - Date.now()))
    )
    const { builtin } = completedBuiltinRegistration(
      target.observation,
      registration,
      MIN_RECONCILE_DELAY_MS
    )
    assert.equal(settled.request.deviceId, target.deviceRouteId)
    assert.ok(
      settled.request.completedAt < deadline,
      'Initial builtin installation waited for the production periodic timer'
    )
    const verifiedAt = Date.now()
    assert.ok(
      verifiedAt < deadline,
      'Builtin receipts were not verified before the first periodic tick'
    )
    evidence.push({
      case: 'registration-installs-official-builtins-before-first-periodic-tick',
      target: target.kind,
      registration,
      deadline,
      verifiedAt,
      builtin,
      request: settled.request,
      plugins: settled.plugins,
    })
  }

  async function verifyRecovery(control) {
    await verifyBuiltinRegistration({
      kind: 'cloud-initial',
      deviceRouteId: CLOUD_DEVICE_ID,
      persistedDeviceId: CLOUD_DEVICE_ID,
      home: dirname(cloud.remoteCodexHome),
      observation: cloudObservation,
    })
    const cloudTarget = await configOnlyCloudTarget()
    builtinTarget = cloudTarget
    await verifyBuiltinRegistration(cloudTarget)
    const local = await cloud.waitForConnectedAppDevice()
    const deviceRouteId = local.socket_device_id || local.execution_target_id
    assert.match(deviceRouteId, /^app-record-\d+$/, 'The App has no exact Runtime record route')
    const targets = [
      {
        kind: 'app',
        device: local,
        deviceRouteId,
        persistedDeviceId: deviceRouteId,
        home: executorHome,
        proxy,
        observation,
      },
      cloudTarget,
    ]
    // Do not open the plugin workspace: its user-facing catalog refresh and
    // initial auto-sync must not become a competing recovery trigger.
    const item = await settledSetup(targets, () =>
      install('periodic-reconcile-changed-plugin', deviceRouteId)
    )
    const retained = await settledSetup(targets, () =>
      install('periodic-reconcile-retained-plugin', deviceRouteId)
    )
    for (const fixture of [item, retained]) {
      await settledSetup(
        targets,
        async () => {
          // An explicit state write gives both Runtimes a fresh identifiable
          // delta, including the foreground App's normal same-release path.
          await update(fixture, deviceRouteId, { updatePolicy: 'manual', enabled: true })
          return fixture
        },
        fixture
      )
    }
    for (const target of targets) {
      await until(
        async () => ({
          changed: await materializedPlugin(target.home, item.installedId),
          retained: await materializedPlugin(target.home, retained.installedId),
        }),
        value => value.changed?.enabled === true && value.retained?.enabled === true,
        `${target.kind} did not materialize both real plugin fixtures`,
        workbenchReadyTimeoutMs
      )
      assert.ok(target.proxy.websockets.size > 0, `${target.kind} bypassed its real fault proxy`)
      const registered = target.observation.registrations.at(-1)
      assert.ok(registered, `${target.kind} registration was not observed`)
      assert.equal(registered.runtimeInstanceId, target.device.runtime_instance_id)
      assert.equal(
        registered.deviceId,
        target.kind === 'app' ? target.device.device_id : CLOUD_DEVICE_ID
      )
      await until(
        () => target.observation.heartbeats.at(-1),
        value => value?.deviceId === registered.deviceId && value.at >= registered.at,
        `${target.kind} did not heartbeat after its real registration ACK before baseline`,
        workbenchReadyTimeoutMs
      )
      target.before = JSON.parse(
        await readFile(join(target.home, 'capabilities/manifest-v2.json'), 'utf8')
      )
      target.retainedBefore = await materializedPlugin(target.home, retained.installedId)
      target.retainedSkillPath = join(
        target.retainedBefore.runtime.codex_link,
        'skills',
        retained.slug,
        'SKILL.md'
      )
      target.retainedSkill = await readFile(target.retainedSkillPath)
      target.baseline = {
        registeredAt: registered.at,
        registeredDeviceId: registered.deviceId,
        registrationCount: target.observation.registrations.length,
        heartbeatCount: target.observation.heartbeats.length,
        retained: target.retainedBefore,
        capturedAt: Date.now(),
      }
    }
    const settledBaselines = await settleReconcileBaselines(
      targets,
      retained,
      workbenchReadyTimeoutMs
    )
    for (const [index, target] of targets.entries()) {
      const settled = settledBaselines[index]
      target.baseline.retained = settled.plugin
      evidence.push({
        case: 'retained-plugin-baseline-acknowledged-after-window-alignment',
        target: target.kind,
        generation: settled.plugin.plugin_sync_generation,
        acknowledgement: settled.acknowledgement,
      })
    }
    missedInstalledId = item.installedId
    const componentStates = { [`skill:${item.slug}`]: false }
    // A third real Runtime completes the account mutation. Both observed
    // Runtimes lose their own delta; neither reconnects nor manually refreshes.
    await update(item, REMOTE_DOCKER_DEVICE_ID, { enabled: false, componentStates })
    for (const target of targets) {
      const held = await until(
        () => {
          if (target.observation.gate.error) throw target.observation.gate.error
          return target.observation.gate.held
        },
        Boolean,
        `The account change did not dispatch a real delta to ${target.kind}`
      )
      assert.equal(held.scope, 'plugin_delta')
      assert.equal(held.pluginSync.complete, false)
      target.missed = target.observation.capabilities.find(
        value => value.pluginSync?.generation === held.pluginSync.generation
      )
      assert.deepEqual(target.missed.pluginIds, [String(item.installedId)])
      assert.deepEqual(target.missed.removedIds, [])
      assert.deepEqual(target.missed.skills, [])
      assert.deepEqual(target.missed.mcps, [])
      target.observation.gate.discard()
      assert.equal((await materializedPlugin(target.home, item.installedId)).enabled, true)
      target.recoveryStartedAt = Date.now()
      target.baseline.scheduledAt =
        latestReconcileAt(target.observation, target.recoveryStartedAt) ??
        target.baseline.registeredAt
      evidence.push({
        case: 'real-runtime-state-change-notification-lost',
        target: target.kind,
        discarded: true,
        missed: target.missed,
      })
    }
    assert.equal((await accountPlugin(cloud, item.slug)).spec.enabled, false)
    await Promise.all(
      targets.map(target => verifyTargetRecovery(target, item, retained, componentStates))
    )
    await captureScreenshot(control, 'plugin-periodic-reconcile.png', 'body')
    return { target: targets[0], plugin: retained }
  }

  async function verifyTargetRecovery(target, item, retained, componentStates) {
    const { observation, deviceRouteId, persistedDeviceId, baseline, retainedBefore } = target
    const recovered = await waitForAutomaticRecovery({ target, item, baseline, retained })
    const complete = await until(
      () => observation.capabilities,
      values =>
        values.some(
          value =>
            value.at >= recovered.request.at &&
            value.scope === 'plugins' &&
            value.pluginSync?.complete === true
        ),
      'The timer request did not produce a real complete plugin snapshot'
    ).then(values =>
      values.find(
        value =>
          value.at >= recovered.request.at &&
          value.scope === 'plugins' &&
          value.pluginSync?.complete
      )
    )
    assert.deepEqual(complete.skills, [])
    assert.deepEqual(complete.mcps, [])
    assert.equal(complete.deviceId, deviceRouteId)
    assert.ok(complete.pluginSync.generation > target.missed.pluginSync.generation)
    const acknowledged = await until(
      () =>
        observation.acknowledgements.find(
          value =>
            value.at >= complete.at &&
            value.id === complete.id &&
            value.namespace === complete.namespace &&
            value.pluginSync?.generation === complete.pluginSync.generation
        ),
      Boolean,
      'The real Executor did not acknowledge automatic plugin reconciliation'
    )
    assert.equal(acknowledged.success, true)
    assert.equal(acknowledged.scope, 'plugins')
    assert.deepEqual(acknowledged.pluginSync, complete.pluginSync)
    const persisted = await until(
      () =>
        cloud.queryDatabase(
          'SELECT state, desired_release_id, actual_release_id, error_code FROM plugin_device_installations WHERE user_id = %s AND installed_kind_id = %s AND device_id = %s',
          [1, item.installedId, persistedDeviceId]
        ),
      rows =>
        rows.length === 1 &&
        rows[0].state === 'installed' &&
        rows[0].desired_release_id === item.releaseId &&
        rows[0].actual_release_id === item.releaseId &&
        !rows[0].error_code,
      `Automatic reconciliation did not persist its canonical ${target.kind} acknowledgement`
    )
    const after = JSON.parse(
      await readFile(join(target.home, 'capabilities/manifest-v2.json'), 'utf8')
    )
    assert.deepEqual(
      pluginRuntime(await materializedPlugin(target.home, retained.installedId)),
      pluginRuntime(retainedBefore)
    )
    assertRetainedPluginUnchanged(
      await materializedPlugin(target.home, retained.installedId),
      retainedBefore,
      observation,
      deviceRouteId
    )
    assert.deepEqual(await readFile(target.retainedSkillPath), target.retainedSkill)
    assert.deepEqual(after.skills, target.before.skills)
    assert.deepEqual(after.mcps, target.before.mcps)
    assert.equal(recovered.current.version, '1.0.0', 'State recovery changed the plugin release')
    assert.deepEqual(recovered.current.component_states, componentStates)
    const finalHeartbeat = await until(
      () => observation.heartbeats.at(-1),
      value => value?.deviceId === baseline.registeredDeviceId && value.at >= acknowledged.at,
      `${target.kind} did not heartbeat on its registered socket after plugin reconciliation`,
      workbenchReadyTimeoutMs
    )
    assert.ok(target.proxy.websockets.size > 0, `${target.kind} lost its real registered socket`)
    assert.equal(
      observation.registrations.length,
      baseline.registrationCount,
      'A reconnect replaced the periodic recovery path'
    )
    const heartbeats = observation.heartbeats.slice(baseline.heartbeatCount)
    assert.ok(heartbeats.length >= 10, 'Holding one plugin notification blocked Runtime liveness')
    assert.ok(heartbeats.at(-1).at >= recovered.request.at - 60_000)
    const liveness = [baseline.capturedAt, ...heartbeats.map(value => value.at), Date.now()]
    const longestHeartbeatGapMs = Math.max(
      ...liveness.slice(1).map((at, index) => at - liveness[index])
    )
    assert.ok(
      longestHeartbeatGapMs < 60_000,
      'Missed plugin delivery interrupted Runtime heartbeats'
    )
    const currentDevices = await cloud.queryDatabase(
      'SELECT name AS device_id, JSON_UNQUOTE(JSON_EXTRACT(`json`, %s)) AS runtime_instance_id FROM kinds WHERE user_id = %s AND namespace = %s AND kind = %s AND is_active = TRUE AND id = %s',
      ['$.spec.runtimeInstanceId', 1, 'default', 'Device', target.device.id]
    )
    assert.equal(currentDevices.length, 1)
    assert.equal(currentDevices[0].runtime_instance_id, target.device.runtime_instance_id)
    assert.equal(currentDevices[0].device_id, target.device.device_id)
    if (target.kind === 'app') {
      const currentDevice = (await cloud.devices()).find(device => device.id === target.device.id)
      assert.equal(currentDevice?.status, 'online')
      assert.equal(currentDevice?.runtime_instance_id, target.device.runtime_instance_id)
      assert.equal(currentDevice?.device_id, target.device.device_id)
    }
    evidence.push({
      case: 'production-timer-recovers-missed-plugin-state-without-reconnect-or-refresh',
      target: target.kind,
      deviceRouteId,
      persistedDeviceId,
      runtimeInstanceId: target.device.runtime_instance_id,
      elapsedMs: recovered.elapsedMs,
      request: recovered.request,
      acknowledged,
      persisted,
      heartbeats: heartbeats.length,
      longestHeartbeatGapMs,
      finalHeartbeat,
      unchangedPluginId: retained.installedId,
    })
  }

  return {
    requiresCloudEnvironment: true,
    backendEnv: {
      ...objectStorage.backendEnv,
      BUILTIN_CLOUD_PLUGINS_DIR: builtinResources,
      PLUGIN_LOCAL_SYNC_ENABLED: 'false',
    },
    appEnvironment,
    async prepareCloud({ backendUrl, authToken }) {
      const source = { backendUrl, authToken }
      builtinListings = await until(
        async () =>
          (await pluginApi(source, '/plugins/marketplace')).items.filter(
            item =>
              builtinNames.has(item.name) &&
              item.ownerUserId === 0 &&
              item.manifest?.weworkBuiltin === true &&
              item.latestReleaseId > 0
          ),
        items => items.length === builtinNames.size,
        'The real Backend publisher did not make every official builtin release ready',
        workbenchReadyTimeoutMs
      )
      const installed = (await pluginApi(source, '/plugins/installed')).items.filter(item =>
        builtinNames.has(item.spec.source.pluginKey)
      )
      assert.equal(installed.length, 0, 'Builtin account installs existed before the first Runtime')
      evidence.push({
        case: 'official-builtins-published-before-first-device',
        plugins: builtinListings,
      })
      proxy = await new TransportFaultProxy(backendUrl).start()
      observation = observePluginSyncTransport(proxy, {
        holdCapability: payload =>
          missedInstalledId !== undefined &&
          payload.scope === 'plugin_delta' &&
          payload.plugins?.some(
            plugin =>
              Number(plugin.installed_plugin_id) === missedInstalledId && plugin.enabled === false
          ),
      })
      cloudProxy = await new TransportFaultProxy(backendUrl).start()
      cloudObservation = observePluginSyncTransport(cloudProxy, {
        holdCapability: payload =>
          missedInstalledId !== undefined &&
          payload.scope === 'plugin_delta' &&
          payload.plugins?.some(
            plugin =>
              Number(plugin.installed_plugin_id) === missedInstalledId && plugin.enabled === false
          ),
      })
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_SOCKET_URL = proxy.url
    },
    prepareRemoteEnvironment({ appEnvironment: remoteEnvironment }) {
      remoteEnvironment.WEGENT_BACKEND_URL = cloudProxy.url
      remoteEnvironment.WEGENT_SOCKET_URL = cloudProxy.url
      Object.assign(remoteEnvironment, RECONCILE_ENV)
    },
    setCloudEnvironment(value) {
      cloud = value
    },
    async verify(control) {
      try {
        const desktopRepair = await verifyRecovery(control)
        await verifyBuiltinLifecycle({
          cloud,
          target: builtinTarget,
          resources: builtinResources,
          listings: builtinListings,
          desktopObservation: observation,
          desktopRepair,
          control,
          resultDir,
          evidence,
          timeoutMs: workbenchReadyTimeoutMs,
          registrationWindowMs: MIN_RECONCILE_DELAY_MS,
        })
      } finally {
        await writeFile(
          join(resultDir, 'plugin-periodic-reconcile-evidence.json'),
          JSON.stringify(diagnostics(), null, 2)
        )
      }
    },
    diagnostics,
    async cleanup() {
      try {
        await proxy?.stop()
        await cloudProxy?.stop()
      } finally {
        await objectStorage.stop()
      }
    },
  }
}
