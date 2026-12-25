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
  observePluginSyncTransport,
  waitForRetainedPluginUnchanged,
} from '../modules/plugin-sync-observer.mjs'
import {
  RECONCILE_ENV,
  MIN_RECONCILE_DELAY_MS,
  bindReconcileRuntime,
  scheduledReconcileAt,
  pluginRuntime,
  reconcilePeriodMs,
  settleReconcileBaselines,
  waitForReconcileSchedule,
} from '../modules/plugin-reconcile-schedule.mjs'
import { createReconcileKey, verifyLegacyReconcile } from '../modules/plugin-legacy-reconcile.mjs'
import { startRealObjectStorage } from '../modules/real-object-storage.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import {
  observeReconcileRuntime,
  observeBuiltinBackendCompletion,
} from '../modules/plugin-reconcile-runtime-observer.mjs'
import {
  builtinRegistrationSnapshot,
  builtinRegistrationDeadline,
  cloudRegistrationReadiness,
  completedBuiltinRegistration,
  registrationPluginAcknowledgement,
  verifyBuiltinLifecycle,
  retireBuiltinRuntime,
} from './plugin-periodic-reconcile-builtins.mjs'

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
  let remoteProxy
  let remoteObservation
  let missedInstalledId
  let builtinListings
  let builtinTarget
  const localRuntime = observeReconcileRuntime(join(resultDir, 'executor.log'))
  const cloudRuntime = observeReconcileRuntime(join(resultDir, 'cloud-executor-runtime.log'))
  const remoteRuntime = observeReconcileRuntime(
    join(resultDir, 'remote-docker-executor-runtime.log')
  )
  const backendCompletion = observeBuiltinBackendCompletion(
    join(resultDir, 'backend-rs-logs/info.log')
  )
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
    remoteDocker: remoteObservation,
    runtime: {
      app: localRuntime.snapshot(),
      cloud: cloudRuntime.snapshot(),
      remote: remoteRuntime.snapshot(),
    },
    backendCompletions: [...backendCompletion.finished.values()],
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
    const deadline = baseline.scheduledAt + baseline.periodMs + workbenchReadyTimeoutMs
    let lastProgressAt = 0
    while (Date.now() < deadline) {
      if (observation.gate.error) throw observation.gate.error
      await target.runtime.refresh()
      assert.equal(
        observation.registrations.length,
        baseline.registrationCount,
        'A reconnect replaced the periodic recovery path'
      )
      const current = await materializedPlugin(home, item.installedId)
      if (
        current?.enabled === false &&
        current.component_states?.[`skill:${item.slug}`] === false
      ) {
        const schedule = await waitForReconcileSchedule(
          target,
          () =>
            observation.reconciliations.find(
              value => value.trigger === 'periodic' && value.at >= target.recoveryStartedAt
            ),
          deadline
        )
        const { request } = schedule
        assert.equal(request.reconcile, true)
        assert.equal(request.trigger, 'periodic')
        assert.equal(request.deviceId, deviceRouteId, 'Periodic pull used a stale device route')
        assert.equal(
          observation.reconciliations.filter(
            value =>
              value.trigger === 'periodic' &&
              value.at >= target.recoveryStartedAt &&
              value.at <= request.completedAt
          ).length,
          1,
          'Recovery issued duplicate reconcile requests for its admitted Runtime tick'
        )
        return { current, ...schedule }
      }
      await waitForRetainedPluginUnchanged(
        () => materializedPlugin(home, retained.installedId),
        baseline.retained,
        observation,
        deviceRouteId,
        Math.min(10_000, Math.max(1, deadline - Date.now()))
      )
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

  async function configOnlyCloudTarget(deviceKey) {
    const original = await cloud.device(CLOUD_DEVICE_ID)
    assert.ok(original, 'The real cloud Executor has no owned Device fixture')
    const restart = {
      case: 'cloudConfig-only-registration-readiness',
      previousRegistration: cloudObservation.registrations.at(-1),
      registrationCountBeforeStop: cloudObservation.registrations.length,
    }
    evidence.push(restart)
    await retireBuiltinRuntime({ proxy: cloudProxy, device: original }, backendCompletion, () =>
      stopProcessGroup(cloud.remoteExecutor)
    )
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
      { ...cloud.remoteExecutorEnv, WEGENT_AUTH_TOKEN: deviceKey },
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
      runtime: cloudRuntime,
      registration: readiness.registration,
    }
  }

  async function verifyBuiltinRegistration(target) {
    const registration =
      target.registration ??
      target.observation.registrations.find(value => value.acknowledgedAt !== undefined)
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
        await target.runtime.refresh()
        const completed = completedBuiltinRegistration(
          target.observation,
          registration,
          MIN_RECONCILE_DELAY_MS,
          target.runtime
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
          const acknowledgement = registrationPluginAcknowledgement(target.observation, completed, {
            id,
            pluginId: Number(item.spec.pluginId),
            releaseId: listing.latestReleaseId,
            version: listing.version,
            checksum: item.spec.packageRef?.checksum,
            enabled: item.spec.enabled,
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
      workbenchReadyTimeoutMs
    )
    const { builtin } = completedBuiltinRegistration(
      target.observation,
      registration,
      MIN_RECONCILE_DELAY_MS,
      target.runtime
    )
    assert.equal(settled.request.deviceId, target.deviceRouteId)
    assert.ok(
      settled.request.completedAt < deadline,
      'Initial builtin installation waited for the production periodic timer'
    )
    const verifiedAt = Date.now()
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

  async function verifyUnchangedPeriodicSync(target) {
    // Use the pre-upgrade request shape after a complete registration ACK.
    // A dispatch would have to traverse this socket before HTTP completion.
    const { capabilities } = target.observation
    const start = capabilities.length
    const result = await pluginApi(
      cloud,
      `/plugins/installed/sync-device?device_id=${encodeURIComponent(target.deviceRouteId)}&reconcile=true&trigger=periodic`,
      'POST',
      { signal: AbortSignal.timeout(10_000) }
    )
    const deliveries = capabilities.slice(start).filter(frame => frame.scope === 'plugins')
    evidence.push({
      case: 'unchanged-periodic-request-without-runtime-hints',
      target: target.kind,
      unchanged: result.unchanged,
      deliveries,
    })
    assert.equal(result.deviceId, target.persistedDeviceId)
    assert.equal(result.reconciled, true)
    assert.equal(result.pendingCount, 0)
    assert.equal(result.sync.success, true)
    assert.equal(result.unchanged, true, 'The last successful cloud ACK was not reused')
    assert.deepEqual(deliveries, [], 'Unchanged periodic sync dispatched a plugin snapshot')
  }

  async function verifyRecovery(control, credential) {
    const remoteDevice = await cloud.device(REMOTE_DOCKER_DEVICE_ID)
    assert.equal(
      remoteDevice?.device_type,
      'remote',
      'The Docker fixture is not a real remote Device'
    )
    const remoteTarget = {
      kind: 'docker-remote-initial',
      device: remoteDevice,
      deviceRouteId: REMOTE_DOCKER_DEVICE_ID,
      persistedDeviceId: REMOTE_DOCKER_DEVICE_ID,
      home: dirname(cloud.remoteDockerCodexHome),
      observation: remoteObservation,
      proxy: remoteProxy,
      runtime: remoteRuntime,
    }
    await verifyBuiltinRegistration(remoteTarget)
    await verifyBuiltinRegistration({
      kind: 'cloud-initial',
      deviceRouteId: CLOUD_DEVICE_ID,
      persistedDeviceId: CLOUD_DEVICE_ID,
      home: dirname(cloud.remoteCodexHome),
      observation: cloudObservation,
      runtime: cloudRuntime,
    })
    const cloudTarget = await configOnlyCloudTarget(credential.key)
    builtinTarget = cloudTarget
    await verifyBuiltinRegistration(cloudTarget)
    await verifyUnchangedPeriodicSync(cloudTarget)
    await verifyLegacyReconcile(cloud, cloudTarget, credential, evidence)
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
        runtime: localRuntime,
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
      const registrationCount = target.observation.registrations.length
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
        periodMs: reconcilePeriodMs(registered.runtimeInstanceId),
        registeredDeviceId: registered.deviceId,
        registrationCount,
        heartbeatCount: target.observation.heartbeats.length,
        retained: target.retainedBefore,
        capturedAt: Date.now(),
      }
      await bindReconcileRuntime(target, registered, workbenchReadyTimeoutMs)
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
      target.baseline.scheduledAt = scheduledReconcileAt(target, target.recoveryStartedAt)
      evidence.push({
        case: 'real-runtime-state-change-notification-lost',
        target: target.kind,
        discarded: true,
        missed: target.missed,
      })
    }
    // Observe the first repair while the third Runtime retires. Both operations
    // must finish before newer builtin releases may be published.
    await Promise.all([
      ...targets.map(target => verifyTargetRecovery(target, item, retained, componentStates)),
      retireBuiltinRuntime(remoteTarget, backendCompletion, () =>
        cloud.stopRemoteDockerExecutorAndWaitOffline()
      ),
    ])
    assert.equal((await accountPlugin(cloud, item.slug)).spec.enabled, false)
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
            value.at <= recovered.request.completedAt &&
            value.pluginIds.includes(String(item.installedId)) &&
            value.pluginPackages?.[item.installedId]?.enabled === false &&
            value.scope === 'plugins' &&
            value.pluginSync?.complete === true
        ),
      'The timer request did not produce a real complete plugin snapshot'
    ).then(values =>
      values.find(
        value =>
          value.at >= recovered.request.at &&
          value.at <= recovered.request.completedAt &&
          value.pluginIds.includes(String(item.installedId)) &&
          value.pluginPackages?.[item.installedId]?.enabled === false &&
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
      remoteProxy = await new TransportFaultProxy(backendUrl).start()
      remoteObservation = observePluginSyncTransport(remoteProxy)
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_SOCKET_URL = proxy.url
    },
    prepareRemoteEnvironment({ appEnvironment: remoteEnvironment, dockerEnvironment }) {
      remoteEnvironment.WEGENT_BACKEND_URL = cloudProxy.url
      remoteEnvironment.WEGENT_SOCKET_URL = cloudProxy.url
      Object.assign(remoteEnvironment, RECONCILE_ENV)
      dockerEnvironment.WEGENT_BACKEND_URL = remoteProxy.url
      dockerEnvironment.WEGENT_SOCKET_URL = remoteProxy.url
    },
    setCloudEnvironment(value) {
      cloud = value
    },
    async verify(control) {
      const credential = await createReconcileKey(cloud)
      try {
        const desktopRepair = await verifyRecovery(control, credential)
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
          backendCompletion,
        })
      } finally {
        await pluginApi(cloud, `/api-keys/${credential.id}`, 'DELETE')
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
        await remoteProxy?.stop()
        await Promise.all([
          localRuntime.close(),
          cloudRuntime.close(),
          remoteRuntime.close(),
          backendCompletion.close(),
        ])
      } finally {
        await objectStorage.stop()
      }
    },
  }
}
