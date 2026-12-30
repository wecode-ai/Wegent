import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { delimiter, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { CLOUD_DEVICE_ID } from './shared.mjs'
import { holdPluginWriteLease } from './plugin-write-lease.mjs'
import { observePluginHttpTransport } from './plugin-sync-observer.mjs'
import {
  installFixture,
  materializedPlugin,
  pluginApi,
  until,
} from './plugin-regression-fixture.mjs'

const run = promisify(execFile)
const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

export async function verifyPluginRegistrationCoordination({
  cloud,
  control,
  localDeviceId,
  deviceProxy,
  evidence,
  timeoutMs,
}) {
  const remoteHome = dirname(cloud.remoteCodexHome)
  const manifest = async () =>
    JSON.parse(await readFile(resolve(remoteHome, 'capabilities/manifest-v2.json'), 'utf8'))
  const seed = async generation => {
    const { stdout } = await run(
      'uv',
      [
        'run',
        '--no-sync',
        'python',
        resolve(repoDir, 'wework/e2e/desktop/support/registration-capabilities.py'),
      ],
      {
        cwd: resolve(repoDir, 'backend'),
        env: {
          ...process.env,
          PYTHONPATH: [resolve(repoDir, 'backend'), repoDir, process.env.PYTHONPATH]
            .filter(Boolean)
            .join(delimiter),
          WEWORK_E2E_DATABASE_URL: cloud.databaseUrl,
          WEWORK_E2E_CAPABILITY_GENERATION: generation,
        },
      }
    )
    return JSON.parse(stdout)
  }
  const hasCapabilities = (value, item) =>
    Boolean(value.skills?.[item.name]?.managed && value.mcps?.[item.name]?.managed)
  // Keep this single-plugin registration fixture independent of published defaults.
  // Normal opt-outs remain inside the measured workload and survive every reconnect.
  const defaults = (await pluginApi(cloud, '/plugins/installed')).items.filter(
    plugin => plugin.spec.sourcePayload?.builtinCloud === true
  )
  const defaultIds = defaults.map(plugin => Number(plugin.metadata.labels.id))
  for (const id of defaultIds) await pluginApi(cloud, `/plugins/installed/${id}`, 'DELETE')
  await until(
    async () => ({
      manifest: await manifest(),
      removals: defaultIds.length
        ? await cloud.queryDatabase(
            `SELECT installed_kind_id FROM plugin_device_installations WHERE user_id = %s AND installed_kind_id IN (${defaultIds.map(() => '%s').join(',')})`,
            [1, ...defaultIds]
          )
        : [],
    }),
    value => Object.keys(value.manifest.plugins ?? {}).length === 0 && value.removals.length === 0,
    'Published cloud defaults did not finish the isolated registration fixture opt-out',
    timeoutMs
  )
  evidence.push({
    case: 'registration-fixture-opts-out-of-published-cloud-defaults',
    installedIds: defaultIds,
  })
  const item = await installFixture(
    cloud,
    control,
    'registration-coordination-plugin',
    localDeviceId,
    timeoutMs
  )
  const old = await seed('old')
  await cloud.restartCloudExecutor()
  await until(
    async () => ({
      manifest: await manifest(),
      plugin: await materializedPlugin(remoteHome, item.installedId),
    }),
    value => hasCapabilities(value.manifest, old) && Boolean(value.plugin),
    'Initial real registration did not install Skills, MCP and plugin',
    timeoutMs
  )
  const fresh = await seed('new')
  await cloud.executeDatabase(
    'UPDATE kinds SET is_active = 0 WHERE user_id = %s AND namespace = %s AND id IN (%s, %s)',
    [1, 'default', old.installedSkillId, old.mcpId]
  )
  const rows = () =>
    cloud.queryDatabase(
      'SELECT state, actual_release_id, desired_release_id, last_sync_at FROM plugin_device_installations WHERE user_id = %s AND installed_kind_id = %s AND device_id = %s',
      [1, item.installedId, CLOUD_DEVICE_ID]
    )
  const lease = await holdPluginWriteLease(cloud, item)
  try {
    // Seed an unconfirmed install under the real lease so heartbeat ACKs cannot
    // race the fixture setup. Only a later full registration may confirm it.
    const changed = await cloud.executeDatabase(
      'UPDATE plugin_device_installations SET state = %s, actual_release_id = 0 WHERE user_id = %s AND installed_kind_id = %s AND device_id = %s',
      ['pending', 1, item.installedId, CLOUD_DEVICE_ID]
    )
    assert.equal(changed.affected, 1)
    const before = await rows()
    assert.equal(before.length, 1)
    const logOffset = (await readFile(cloud.remoteExecutorLogPath, 'utf8')).length
    const revision = (await manifest()).revision
    await cloud.restartCloudExecutor()
    await lease.waitFor('contended')
    await until(
      manifest,
      value => value.revision > revision && hasCapabilities(value, fresh),
      'Contended registration did not merge fresh Skills/MCP',
      timeoutMs
    )
    const merged = await manifest()
    // Registration can originate in either backend. Check what the real
    // Executor received after the coordinated reconnect.
    const mergeLog = await until(
      async () => {
        const log = (await readFile(cloud.remoteExecutorLogPath, 'utf8')).slice(logOffset)
        return log
          .split('device capability sync started mode=')
          .find(
            entry =>
              entry.startsWith('merge\n') &&
              entry.includes(`name=${fresh.name} status=synced`) &&
              /device capability sync finished .*ok=true/.test(entry)
          )
      },
      Boolean,
      'Executor did not complete the registration merge for the fresh capabilities',
      timeoutMs
    )
    assert.match(mergeLog, /capability_sync_completed .*plugin_count=0\b/)
    assert.ok(hasCapabilities(merged, old), 'Merge prematurely removed obsolete Skills/MCP')
    assert.ok(
      await materializedPlugin(remoteHome, item.installedId),
      'Merge removed the existing local plugin'
    )
    assert.deepEqual(
      await rows(),
      before,
      'Merge-only sync wrote a plugin installation acknowledgement'
    )
    evidence.push({
      case: 'contended-registration-merges-skills-mcp-and-preserves-plugin-without-ack',
      revision: merged.revision,
    })
  } finally {
    await lease.release()
  }
  await cloud.restartCloudExecutor()
  await until(
    async () => ({ manifest: await manifest(), rows: await rows() }),
    value =>
      hasCapabilities(value.manifest, fresh) &&
      !value.manifest.skills?.[old.name] &&
      !value.manifest.mcps?.[old.name] &&
      value.rows[0]?.state === 'installed' &&
      value.rows[0]?.actual_release_id === item.releaseId,
    'Uncontended reconnect did not replace obsolete capabilities and confirm the plugin',
    timeoutMs
  )
  assert.ok(await materializedPlugin(remoteHome, item.installedId))
  evidence.push({
    case: 'registration-recovery-replaces-obsolete-capabilities-and-converges-plugin-state',
  })
  await verifySupersededEmptyRegistration({
    cloud,
    deviceProxy,
    item,
    old,
    fresh,
    manifest,
    hasCapabilities,
    remoteHome,
    evidence,
    timeoutMs,
  })
}

async function verifySupersededEmptyRegistration({
  cloud,
  deviceProxy,
  item,
  old,
  fresh,
  manifest,
  hasCapabilities,
  remoteHome,
  evidence,
  timeoutMs,
}) {
  await pluginApi(cloud, `/plugins/installed/${item.installedId}`, 'DELETE')
  await until(
    async () => ({
      manifest: await manifest(),
      rows: await cloud.queryDatabase(
        'SELECT state FROM plugin_device_installations WHERE user_id = %s AND installed_kind_id = %s AND device_id = %s',
        [1, item.installedId, CLOUD_DEVICE_ID]
      ),
    }),
    value => Object.keys(value.manifest.plugins ?? {}).length === 0 && value.rows.length === 0,
    'The empty-snapshot fixture still has a managed plugin or pending removal',
    timeoutMs
  )
  // Reuse the real downloadable fixtures; neither edit triggers a capability push.
  await cloud.executeDatabase(
    'UPDATE kinds SET is_active = 1 WHERE user_id = %s AND namespace = %s AND id IN (%s, %s)',
    [1, 'default', old.installedSkillId, old.mcpId]
  )
  await cloud.executeDatabase(
    'UPDATE kinds SET is_active = 0 WHERE user_id = %s AND namespace = %s AND id IN (%s, %s)',
    [1, 'default', fresh.installedSkillId, fresh.mcpId]
  )
  assert.ok(!hasCapabilities(await manifest(), old), 'The desired fixture is already installed')
  const gate = deviceProxy.holdNextCapabilitySync(
    payload =>
      (payload.scope ?? 'all') === 'all' &&
      payload.plugin_sync?.version === 2 &&
      payload.plugin_sync.complete === true &&
      payload.plugins?.length === 0 &&
      payload.skills?.some(skill => skill.name === old.name) &&
      payload.mcps?.some(mcp => mcp.name === old.name)
  )
  const backendUrl = cloud.remoteExecutorEnv.WEGENT_BACKEND_URL
  const forward = deviceProxy.forward
  let observation
  try {
    await cloud.restartCloudExecutor({
      beforeSpawn() {
        // Observe only this restart, after the previous Executor has stopped.
        observation = observePluginHttpTransport(deviceProxy)
        cloud.remoteExecutorEnv.WEGENT_BACKEND_URL = deviceProxy.url
      },
    })
    const held = await until(
      () => {
        if (gate.error) throw gate.error
        return gate.held
      },
      Boolean,
      'The real registration full-all snapshot was not held before Executor delivery',
      timeoutMs
    )
    // Registration also schedules an account-plugin reconciliation. Let its
    // real HTTP response settle while the full-all snapshot stays held, so the
    // explicit overtake below is the last completed plugin-only generation.
    const registration = await until(
      () => observation.reconciliations[0],
      value => Boolean(value?.completedAt),
      'The restarted Executor did not complete its automatic registration reconciliation'
    )
    assert.equal(registration.deviceId, CLOUD_DEVICE_ID)
    assert.equal(registration.trigger, 'registration')
    assert.equal(registration.reconcile, true)
    assert.equal(registration.statusCode, 200)
    const reconciliation = await pluginApi(
      cloud,
      `/plugins/installed/sync-device?device_id=${encodeURIComponent(CLOUD_DEVICE_ID)}&reconcile=true`,
      'POST'
    )
    const acknowledged = reconciliation.sync.results[0]
    assert.equal(acknowledged.success, true)
    assert.equal(acknowledged.scope, 'plugins')
    assert.deepEqual(acknowledged.plugins, [])
    assert.equal(acknowledged.plugin_sync.complete, true)
    assert.ok(acknowledged.plugin_sync.generation > held.pluginSync.generation)
    const beforeRelease = await manifest()
    assert.equal(beforeRelease.plugin_sync.complete_generation, acknowledged.plugin_sync.generation)
    assert.ok(!hasCapabilities(beforeRelease, old), 'The held snapshot reached the Executor early')
    gate.release()
    const settled = await until(
      () => {
        if (gate.error) throw gate.error
        return manifest()
      },
      value =>
        gate.acknowledgement &&
        hasCapabilities(value, old) &&
        !value.skills?.[fresh.name] &&
        !value.mcps?.[fresh.name] &&
        value.plugin_sync?.full_generation === held.pluginSync.generation &&
        value.plugin_sync?.complete_generation === acknowledged.plugin_sync.generation,
      'An overtaking empty plugin snapshot dropped the registered Skills/MCP full snapshot',
      timeoutMs
    )
    assert.equal(gate.acknowledgement.success, true)
    assert.equal(gate.acknowledgement.scope, 'all')
    assert.deepEqual(gate.acknowledgement.pluginSync, held.pluginSync)
    assert.ok(
      gate.acknowledgement.skills.some(
        skill => skill.name === old.name && skill.status === 'synced'
      )
    )
    for (const field of ['claude_link', 'codex_link']) {
      const target = resolve(remoteHome, settled.skills[old.name].runtime[field], 'SKILL.md')
      assert.ok((await readFile(target, 'utf8')).includes(old.name))
    }
    assert.deepEqual(settled.mcps[old.name].server, {
      type: 'stdio',
      command: 'node',
      args: ['--version'],
    })
    assert.deepEqual(settled.plugins, {})
    evidence.push({
      case: 'empty-plugin-snapshot-overtakes-registration-without-dropping-independent-capabilities',
      registrationGeneration: held.pluginSync.generation,
      automaticReconciliation: registration,
      pluginGeneration: acknowledged.plugin_sync.generation,
      acknowledgement: gate.acknowledgement,
    })
  } finally {
    gate.release()
    cloud.remoteExecutorEnv.WEGENT_BACKEND_URL = backendUrl
    deviceProxy.forward = forward
  }
}
