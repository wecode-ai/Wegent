import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID } from './shared.mjs'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const fixture = join(repository, 'wework/e2e/desktop/fixtures/dws-account-auth.py')
const run = promisify(execFile)
const slug = 'dingtalk'
const RECONCILE_API_PROBE_INTERVAL_MS = 1_000

function readAfterReconciliation(marker, read) {
  let observed
  let nextProbeAt = 0
  return async () => {
    let size
    try {
      size = (await stat(marker)).size
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      size = 0
    }
    const now = Date.now()
    if (size === observed && now < nextProbeAt) return null
    observed = size
    // A committed enrollment may outlive a skipped or failed marker append.
    nextProbeAt = now + RECONCILE_API_PROBE_INTERVAL_MS
    return read()
  }
}

async function usePreparedFixture(resultDir, timeoutMs) {
  const preparedRoot = process.env.WEWORK_E2E_DWS_FIXTURE_DIR?.trim()
  if (!preparedRoot) return null
  const ready = join(preparedRoot, 'ready')
  const failed = join(preparedRoot, 'failed')
  const deadline = Date.now() + Math.max(timeoutMs, 10 * 60 * 1000)
  while (Date.now() < deadline) {
    try {
      await readFile(ready)
      break
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    try {
      const status = (await readFile(failed, 'utf8')).trim()
      throw new Error(`DWS fixture preparation failed with status ${status}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  try {
    await readFile(ready)
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('Timed out waiting for the prepared DWS E2E fixture')
    }
    throw error
  }
  const archive = join(resultDir, 'dws-native.zip')
  const sourceRoot = join(resultDir, 'dws-source')
  await mkdir(sourceRoot, { recursive: true })
  await Promise.all([
    copyFile(join(preparedRoot, 'dws-native.zip'), archive),
    copyFile(join(preparedRoot, 'store-helper'), join(sourceRoot, 'store-helper')),
  ])
  await chmod(join(sourceRoot, 'store-helper'), 0o755)
  return { archive, sourceRoot }
}

export async function connectCloudRuntimeRpc(cloud, timeoutMs) {
  const { io } = createRequire(
    new URL('../../../../packages/chat-core/package.json', import.meta.url)
  )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
  const socket = io(`${cloud.backendUrl}/wework-runtime`, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: cloud.authToken },
    autoConnect: false,
    forceNew: true,
    reconnection: false,
    timeout: timeoutMs,
  })
  await new Promise((resolvePromise, reject) => {
    socket.once('connect', resolvePromise)
    socket.once('connect_error', reject)
    socket.connect()
  })
  return {
    async call(method, params) {
      const ack = await socket.timeout(timeoutMs).emitWithAck('runtime:request', {
        type: 'request',
        id: randomUUID(),
        method,
        params,
        device_id: CLOUD_DEVICE_ID,
        timeout_seconds: timeoutMs / 1000,
      })
      assert.equal(ack.ok, true, `${method}: ${ack.error?.message}`)
      return ack.result
    },
    close() {
      socket.disconnect()
    },
  }
}

export async function verifyDwsCloudAccount({
  cloud,
  resultDir,
  executorHome,
  api,
  waitForValue,
  managedRoot,
  reconcileMarker,
  timeoutMs,
  invoke,
}) {
  const prepared = await usePreparedFixture(resultDir, timeoutMs)
  const archive = prepared?.archive ?? join(resultDir, 'dws-native.zip')
  if (!prepared) {
    await run('uv', ['run', '--no-project', 'python', fixture, 'build', '--output', archive], {
      cwd: repository,
      timeout: 15 * 60 * 1000,
    })
  }
  const sha256 = createHash('sha256')
    .update(await readFile(archive))
    .digest('hex')
  const release = await cloud.publishPluginRelease({
    slug,
    version: '1.0.0',
    prebuilt: { path: archive, sha256 },
  })
  const local = await cloud.waitForConnectedAppDevice()
  // Account grants use the canonical execution route, not the displayed device ID.
  const sourceDeviceId = local.execution_target_id
  assert.match(sourceDeviceId, /^app-record-[1-9][0-9]*$/)
  for (const device of [sourceDeviceId, CLOUD_DEVICE_ID]) {
    await api(`/plugins/marketplace/${release.pluginId}/install?device_id=${device}`, 'POST')
  }
  const installed = (await api('/plugins/installed')).items.find(
    item => item.spec.source.pluginKey === slug
  )
  const installedId = Number(installed?.metadata?.labels?.id)
  assert.ok(Number.isSafeInteger(installedId) && installedId > 0)
  await waitForValue(
    () => managedRoot(executorHome, installedId),
    Boolean,
    timeoutMs,
    'Local DWS package did not synchronize'
  )
  const cloudRoot = await waitForValue(
    () => managedRoot(dirname(cloud.remoteCodexHome), installedId),
    Boolean,
    timeoutMs,
    'Cloud DWS package did not synchronize'
  )
  // The upstream writer creates two synthetic accounts in an isolated encrypted store.
  // Enrollment must now travel through the real desktop migration, not a DB seed.
  const sourceRoot = prepared?.sourceRoot ?? join(resultDir, 'dws-source')
  const store = action =>
    run('uv', ['run', '--no-project', 'python', fixture, action, '--source-root', sourceRoot], {
      cwd: repository,
      timeout: 5 * 60 * 1000,
    })
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  const command = `python3 ${quote(join(cloudRoot, 'scripts/cli.py'))} account-status`
  // A completed desktop cycle can publish enrollment. Confirm its state through the API.
  assert.equal(JSON.parse((await store('seed')).stdout).verified, true)
  const connection = await waitForValue(
    readAfterReconciliation(reconcileMarker, async () =>
      (await api('/plugin-connections')).find(
        item => item.installed_plugin_id === installedId && item.device_ids.includes(sourceDeviceId)
      )
    ),
    Boolean,
    timeoutMs,
    'The native DWS source-store migration did not enroll and grant the source device'
  )
  assert.equal(connection.account_id, 'synthetic-corp:synthetic-user')
  assert.ok(connection.device_ids.includes(sourceDeviceId))
  assert.equal(JSON.parse((await store('check')).stdout).verified, true)
  await waitForValue(
    () => api('/plugin-connections'),
    list => {
      const devices = list.find(item => item.id === connection.id).device_ids
      return [CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID].every(device => devices.includes(device))
    },
    timeoutMs,
    'DWS automatic grants for both cloud and remote executors were not saved'
  )
  await invoke(command, 'synthetic-corp:synthetic-user')
  // Migrate the second pre-seeded DWS account so the cloud device holds two
  // concurrent DingTalk grants, then verify real plugin.auth.accounts
  // enumeration and explicit --profile execution end-to-end.
  const secondGrantMessage = 'Second DWS account did not enroll and grant to the cloud executor'
  assert.equal(JSON.parse((await store('select-other')).stdout).verified, true)
  const secondGrantDeadline = Date.now() + timeoutMs
  const otherEnrollment = await waitForValue(
    readAfterReconciliation(reconcileMarker, async () =>
      (await api('/plugin-connections')).find(
        item =>
          item.installed_plugin_id === installedId &&
          item.account_id === 'synthetic-corp:other-user' &&
          item.status === 'connected'
      )
    ),
    Boolean,
    timeoutMs,
    secondGrantMessage
  )
  // The cloud executor grants its own route independently of the desktop cycle marker.
  const otherConnection = otherEnrollment.device_ids.includes(CLOUD_DEVICE_ID)
    ? otherEnrollment
    : await waitForValue(
        async () => (await api('/plugin-connections')).find(item => item.id === otherEnrollment.id),
        item => item?.status === 'connected' && item.device_ids.includes(CLOUD_DEVICE_ID),
        Math.max(0, secondGrantDeadline - Date.now()),
        secondGrantMessage
      )
  await invoke(command, 'plugin_auth_account_selection_required')
  const cloudRuntime = await connectCloudRuntimeRpc(cloud, timeoutMs)
  try {
    const providerId = '@wegent/dsh-connection-dingtalk/dingtalk'
    const readiness = await waitForValue(
      () => cloudRuntime.call('runtime.connections.readiness', { providerId }),
      value => value?.status === 'identity_required' && value.candidates?.length === 2,
      timeoutMs,
      'Cloud DingTalk connection readiness did not enumerate both granted accounts'
    )
    assert.deepEqual(readiness.candidates.map(candidate => candidate.profile).sort(), [
      'synthetic-corp:other-user',
      'synthetic-corp:synthetic-user',
    ])
    const explicitReadiness = await cloudRuntime.call('runtime.connections.readiness', {
      providerId,
      profile: 'synthetic-corp:other-user',
    })
    assert.equal(explicitReadiness.status, 'ready')
    assert.equal(explicitReadiness.identity?.profile, 'synthetic-corp:other-user')
    const catalog = await cloudRuntime.call('runtime.connections.catalog', {})
    const dingtalkProvider = catalog.items.find(item => item.id === providerId)
    assert.ok(dingtalkProvider, 'Cloud DingTalk connection provider must exist in catalog')
    const dependency = dingtalkProvider.dependencies.find(item => item.alias === 'dingtalk')
    assert.ok(
      dependency?.resolved,
      'Cloud DingTalk dependency must resolve to the installed plugin'
    )
    const resolvedSource = {
      marketplaceId: dependency.resolved.marketplaceId,
      pluginId: dependency.resolved.pluginId,
    }
    const listedProfiles = await cloudRuntime.call('runtime.connections.cli', {
      providerId: dingtalkProvider.id,
      dependencyAlias: dependency.alias,
      source: resolvedSource,
      expectedVersion: dependency.resolved.version,
      operation: 'callTool',
      tool: 'listProfiles',
      arguments: {},
    })
    assert.equal(listedProfiles.currentProfile, null)
    assert.deepEqual(
      listedProfiles.profiles.map(entry => ({
        profile: entry.profile,
        isCurrent: entry.isCurrent,
        isOrgCurrent: entry.isOrgCurrent,
        status: entry.status,
      })),
      [
        {
          profile: 'synthetic-corp:other-user',
          isCurrent: false,
          isOrgCurrent: false,
          status: 'active',
        },
        {
          profile: 'synthetic-corp:synthetic-user',
          isCurrent: false,
          isOrgCurrent: false,
          status: 'active',
        },
      ]
    )
    const explicitStatus = await cloudRuntime.call('runtime.connections.cli', {
      providerId: dingtalkProvider.id,
      dependencyAlias: dependency.alias,
      source: resolvedSource,
      expectedVersion: dependency.resolved.version,
      operation: 'callTool',
      tool: 'authStatus',
      arguments: { profile: 'synthetic-corp:other-user' },
    })
    assert.deepEqual(explicitStatus, {
      success: true,
      authenticated: true,
      token_valid: true,
      user_id: 'other-user',
      corp_id: 'synthetic-corp',
    })
  } finally {
    cloudRuntime.close()
  }
  const latestOther = (await api('/plugin-connections')).find(
    item => item.id === otherConnection.id
  )
  await api(`/plugin-connections/${otherConnection.id}/devices/${CLOUD_DEVICE_ID}`, 'DELETE', {
    expected_revision: latestOther.revision,
  })
  await waitForValue(
    () => api('/plugin-connections'),
    list => !list.find(item => item.id === otherConnection.id).device_ids.includes(CLOUD_DEVICE_ID),
    timeoutMs,
    'Second DWS cloud grant was not revoked'
  )
  const latest = (await api('/plugin-connections')).find(item => item.id === connection.id)
  await api(`/plugin-connections/${connection.id}/devices/${CLOUD_DEVICE_ID}`, 'DELETE', {
    expected_revision: latest.revision,
  })
  await waitForValue(
    () => api('/plugin-connections'),
    list => !list.find(item => item.id === connection.id).device_ids.includes(CLOUD_DEVICE_ID),
    timeoutMs,
    'DWS cloud grant was not revoked'
  )
  await invoke(command, 'plugin_auth_device_not_granted')
  const reconciliationCount = () =>
    readFile(reconcileMarker, 'utf8')
      .then(contents => contents.split('\n').filter(Boolean).length)
      .catch(error => {
        if (error.code === 'ENOENT') return 0
        throw error
      })
  const initialReconciliations = await reconciliationCount()
  // Observe two completed native reconciliation cycles after manual revocation.
  const until = Date.now() + timeoutMs
  while ((await reconciliationCount()) < initialReconciliations + 2) {
    const current = (await api('/plugin-connections')).find(item => item.id === connection.id)
    assert.ok(
      !current.device_ids.includes(CLOUD_DEVICE_ID),
      'Automatic sync restored a revoked grant'
    )
    if (Date.now() >= until) {
      throw new Error('Automatic reconciliation did not complete two post-revocation cycles')
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  await invoke(command, 'plugin_auth_device_not_granted')
}
