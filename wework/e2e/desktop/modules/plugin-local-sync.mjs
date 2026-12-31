import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID } from './shared.mjs'
import { personalPluginRequest, preparePersonalDraft } from './plugin-personal-sharing.mjs'
import { holdInstalledPluginRow, holdPluginCoordinationFault } from './plugin-write-lease.mjs'
import { verifyPluginDuplicateDelivery } from './plugin-duplicate-delivery.mjs'
import { verifyPluginReconciliationBusy } from './plugin-reconciliation-busy.mjs'
import { verifyPluginHttpReinstall } from './plugin-http-reinstall.mjs'
import { verifyPluginLocalConfirmation } from './plugin-local-confirmation.mjs'
import {
  accountPlugin,
  materializedPlugin,
  pluginApi,
  requestPluginExecutor,
  until,
} from './plugin-regression-fixture.mjs'

// Runs at the end of the existing CI-covered write-coordination checkpoint.
// Real Backend, MySQL, Redis, package storage and Executor; Socket and HTTP
// transport faults exercise recovery. No additional desktop service or build.
export async function verifyPluginLocalSync({
  cloud,
  control,
  apiProxy,
  executorHome,
  localDeviceId,
  deviceId,
  evidence,
  packageProxy,
  resultDir,
  timeoutMs,
  captureScreenshot,
}) {
  const flags = { ...cloud.backendEnv }
  const current = await requestPluginExecutor(control, 'executor.backend.status')
  assert.equal(current.payload.result.backend_url, apiProxy.url)
  const slug = 'local-http-no-registration'
  const release = await cloud.publishPluginRelease({
    slug,
    version: '1.0.0',
    skills: { [slug]: slug },
  })
  const rows = await cloud.queryDatabase(
    "SELECT id FROM kinds WHERE user_id = %s AND kind = 'Device' AND namespace = 'default' AND (name = %s OR JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.deviceId')) = %s OR JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.appDeviceId')) = %s)",
    [1, localDeviceId, localDeviceId, deviceId]
  )
  assert.ok(rows.length > 0, 'The isolated local registration was not identified')
  try {
    await cloud.stopBackend()
    cloud.backendEnv = {
      ...flags,
      PLUGIN_LOCAL_SYNC_ENABLED: 'true',
    }
    await cloud.launchBackend()
    await verifyPluginHttpReinstall({ cloud, control, apiProxy, executorHome, timeoutMs, evidence })
    await verifyPluginDuplicateDelivery({
      cloud,
      control,
      apiProxy,
      packageProxy,
      executorHome,
      resultDir,
      timeoutMs,
      evidence,
    })
    await verifyPluginReconciliationBusy({
      cloud,
      control,
      apiProxy,
      executorHome,
      resultDir,
      timeoutMs,
      evidence,
      captureScreenshot,
    })
    await verifyPluginLocalConfirmation({
      cloud,
      control,
      apiProxy,
      executorHome,
      timeoutMs,
      evidence,
    })
    apiProxy.rule = request => null
    const request = params =>
      requestPluginExecutor(control, 'executor.plugins.local_sync', {
        backend_url: apiProxy.url,
        auth_token: cloud.authToken,
        ...params,
      })
    const invoke = async params => {
      const response = await request(params)
      assert.equal(response.status, 200)
      assert.equal(response.payload.error, undefined, JSON.stringify(response.payload.error))
      return response.payload.result
    }
    const capabilities = await invoke({ probeOnly: true })
    assert.equal(capabilities.enabled, true)
    const scope = createHash('sha256')
      .update(`${apiProxy.url}:${capabilities.accountId}`)
      .digest('hex')
    // This checkpoint configures WEGENT_CODEX_HOME as executorHome/codex.
    const journal = async () =>
      JSON.parse(
        await readFile(resolve(executorHome, 'codex', 'plugin-local-sync', `${scope}.json`), 'utf8')
      )
    await verifySharingRevocation({
      cloud,
      apiProxy,
      executorHome,
      request,
      invoke,
      journal,
      evidence,
      userId: capabilities.accountId,
    })
    apiProxy.disconnectWebSockets(true)
    for (const row of rows)
      await cloud.executeDatabase('UPDATE kinds SET is_active = 0 WHERE user_id = 1 AND id = %s', [
        row.id,
      ])
    assert.equal((await invoke({ probeOnly: true })).enabled, true)
    const installed = await invoke({ action: 'install', targetId: release.pluginId })
    assert.equal(installed.localCompleted, true)
    const id = Number(installed.operation.plugin.metadata.labels.id)
    assert.ok(await materializedPlugin(executorHome, id), 'HTTP install did not publish real files')
    assert.equal(
      (await requestPluginExecutor(control, 'executor.backend.status')).payload.result.connected,
      false
    )
    // Keep an older uninstall in the real Native journal without letting it
    // reach Backend. The next update must supersede even its first arrival.
    let blockRemoval = true
    apiProxy.rule = request => {
      if (
        blockRemoval &&
        request.method === 'DELETE' &&
        request.path === `/api/plugins/installed/${id}`
      )
        return 'disconnect'
      return null
    }
    const pendingRemoval = await requestPluginExecutor(control, 'executor.plugins.local_sync', {
      backend_url: apiProxy.url,
      auth_token: cloud.authToken,
      action: 'uninstall',
      targetId: id,
    })
    assert.equal(pendingRemoval.payload.error?.code, 'plugin_local_http_unavailable')
    const obsolete = pending(await journal(), 'uninstall', id)
    assert.ok(obsolete)
    assert.ok(await materializedPlugin(executorHome, id))
    const upgraded = await cloud.publishPluginRelease({
      slug,
      version: '2.0.0',
      skills: { [slug]: `${slug} updated` },
    })
    assert.equal(
      (await invoke({ action: 'update', targetId: id, payload: { releaseId: upgraded.releaseId } }))
        .localCompleted,
      true
    )
    assert.equal((await materializedPlugin(executorHome, id)).version, '2.0.0')
    blockRemoval = false
    const recovered = await requestPluginExecutor(control, 'executor.plugins.local_sync', {
      backend_url: apiProxy.url,
      auth_token: cloud.authToken,
    })
    assert.equal(recovered.payload.result?.localCompleted, true)
    await until(
      () => apiProxy.requests,
      entries =>
        entries.some(
          entry =>
            entry.method === 'DELETE' &&
            entry.path === `/api/plugins/installed/${id}` &&
            entry.status === 409
        ),
      'The obsolete uninstall never reached the real ordering guard'
    )
    await until(
      journal,
      state =>
        state.supersededOperations?.some(entry => entry.operationId === obsolete.operationId),
      'The obsolete pending uninstall was not retired'
    )
    assert.equal((await accountPlugin(cloud, slug)).spec.releaseId, upgraded.releaseId)
    assert.equal((await materializedPlugin(executorHome, id)).version, '2.0.0')
    await verifyRejectedRecovery({ request, invoke, apiProxy, journal })
    await verifyUncertainRecovery({ request, invoke, apiProxy, journal, cloud, id })
    assert.equal((await invoke({ action: 'uninstall', targetId: id })).localCompleted, true)
    assert.equal(await materializedPlugin(executorHome, id), null)
    assert.equal(await accountPlugin(cloud, slug), undefined)
    evidence.push({
      case: 'plugin-local-http-without-registration',
      install: true,
      update: true,
      uninstall: true,
      noReceiptRequests: true,
      olderUnsubmittedUninstallFenced: true,
      rejectedPendingDoesNotBlockReconciliation: true,
      uncertainAcceptanceRetainsOriginalOperation: true,
      failedFullDoesNotBlockPendingRecovery: true,
    })
  } finally {
    apiProxy.rule = () => null
    apiProxy.disconnectWebSockets(false)
    for (const row of rows)
      await cloud.executeDatabase('UPDATE kinds SET is_active = 1 WHERE user_id = 1 AND id = %s', [
        row.id,
      ])
    await cloud.stopBackend()
    cloud.backendEnv = flags
    await cloud.launchBackend()
  }
}

const noFault = entry => null
const pending = (state, action, target) =>
  state.pending.find(entry => entry.action === action && entry.targetId === target)

async function verifyRejectedRecovery({ request, invoke, apiProxy, journal }) {
  const missing = 999999999
  let disconnected = true
  apiProxy.rule = entry =>
    entry.method === 'POST' &&
    entry.path === `/api/plugins/marketplace/${missing}/install` &&
    disconnected
      ? 'disconnect'
      : noFault(entry)
  const failed = await request({ action: 'install', targetId: missing })
  assert.equal(failed.payload.error?.code, 'plugin_local_http_unavailable')
  const original = pending(await journal(), 'install', missing)
  assert.ok(original, 'A transport failure discarded its pending intent')
  const attempts = () =>
    apiProxy.requests.filter(
      entry =>
        entry.method === 'POST' && entry.path === `/api/plugins/marketplace/${missing}/install`
    ).length
  const before = attempts()
  assert.equal((await invoke({ full: true })).localCompleted, true)
  await until(
    async () => ({ state: await journal(), attempts: attempts() }),
    observed =>
      observed.attempts > before &&
      pending(observed.state, 'install', missing)?.lastErrorCode ===
        'plugin_local_http_unavailable',
    'Unknown work did not remain recoverable independently of full reconciliation'
  )
  const retained = pending(await journal(), 'install', missing)
  assert.equal(retained.operationId, original.operationId)
  assert.equal(retained.intentOrder, original.intentOrder)
  disconnected = false
  assert.equal((await invoke({ full: true })).localCompleted, true)
  await until(
    journal,
    state =>
      !pending(state, 'install', missing) &&
      state.rejectedOperations?.some(
        entry => entry.request.operationId === original.operationId && entry.httpStatus === 404
      ),
    'The real Backend rejection was not archived'
  )
}

async function verifyUncertainRecovery({ request, invoke, apiProxy, journal, cloud, id }) {
  const slug = 'local-http-failed-full'
  const release = await cloud.publishPluginRelease({
    slug,
    version: '1.0.0',
    skills: { [slug]: 'Verify recovery despite an unrelated package download failure' },
  })
  await pluginApi(cloud, `/plugins/marketplace/${release.pluginId}/install`, 'POST')
  const blockedId = Number((await accountPlugin(cloud, slug)).metadata.labels.id)
  assert.ok(blockedId > 0)
  let blockDownload = true
  let drop = true
  const path = `/api/plugins/installed/${id}`
  apiProxy.rule = entry => {
    if (
      blockDownload &&
      entry.method === 'GET' &&
      entry.path === `/api/plugins/installed/${blockedId}/download`
    )
      return 'disconnect'
    if (entry.method !== 'PUT' || entry.path !== path) return noFault(entry)
    if (drop) {
      drop = false
      return 'drop-before-headers'
    }
    return 'hold-response'
  }
  const failed = await request({ action: 'update', targetId: id, payload: { enabled: false } })
  assert.equal(failed.payload.error?.code, 'plugin_local_http_unavailable')
  const original = pending(await journal(), 'update', id)
  assert.ok(original, 'A lost acceptance response discarded its operation')
  const failedFull = await request({ full: true })
  assert.equal(failedFull.payload.error?.code, 'plugin_local_apply_failed')
  const held = await until(
    () => apiProxy.requests,
    entries =>
      entries.find(
        entry =>
          entry.method === 'PUT' &&
          entry.path === path &&
          entry.fault === 'hold-response' &&
          typeof entry.release === 'function'
      ),
    'Idempotent recovery did not reach Backend'
  )
  // until returns the observed collection; select its real held HTTP reply.
  const response = held.find(
    entry =>
      entry.method === 'PUT' &&
      entry.path === path &&
      entry.fault === 'hold-response' &&
      typeof entry.release === 'function'
  )
  const retained = pending(await journal(), 'update', id)
  assert.equal(retained.operationId, original.operationId)
  assert.equal(retained.intentOrder, original.intentOrder)
  assert.notEqual(retained.accepted, true)
  assert.equal(await response.release(), true)
  await until(
    journal,
    state => pending(state, 'update', id)?.accepted === true,
    'The original operation was not confirmed after response recovery'
  )
  const rows = await cloud.queryDatabase(
    "SELECT json FROM kinds WHERE user_id=1 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'"
  )
  const accountState = typeof rows[0].json === 'string' ? JSON.parse(rows[0].json) : rows[0].json
  const slots = Object.values(accountState.spec.localIntents).flatMap(Object.values)
  assert.equal(slots.filter(slot => slot.operationId === original.operationId).length, 1)
  const ledger = await cloud.queryDatabase(
    "SELECT COUNT(*) AS n FROM kinds WHERE namespace='plugin-local-sync'"
  )
  assert.equal(Number(ledger[0].n), 0)
  assert.ok(!apiProxy.requests.some(entry => entry.path === '/api/plugins/local-sync/receipts'))
  blockDownload = false
  assert.equal((await invoke({ full: true })).localCompleted, true)
  assert.ok(!(await journal()).pending.some(entry => entry.operationId === original.operationId))
  assert.equal((await invoke({ action: 'uninstall', targetId: blockedId })).localCompleted, true)
  apiProxy.rule = noFault
}

// Hold only the fixture row. Do not release it until both real writes overlap.
async function revokeDuringWrite(
  { cloud, id, userId, sharedPluginId },
  write,
  revoke,
  waitForOverlap
) {
  const row = await holdInstalledPluginRow(cloud, id, userId, sharedPluginId)
  const editor = async () => {
    const blocked = await row.waitFor('blocked')
    const [access] = await Promise.all([revoke(), waitForOverlap(blocked).finally(row.release)])
    assert.equal(access.revocationPendingCount, 1)
    assert.equal(access.scope, 'private')
  }
  try {
    const [result] = await Promise.all([write(), editor()])
    return result
  } finally {
    await row.release()
  }
}

async function publishSharedPlugin(cloud, userId) {
  const credentials = { user_name: 'plugin-share-author', password: randomUUID() + 'A1!' }
  await personalPluginRequest(cloud, '/admin/users', 'POST', {
    ...credentials,
    role: 'user',
    auth_source: 'password',
  })
  const login = await personalPluginRequest(cloud, '/auth/login', 'POST', credentials)
  const targets = [{ entityType: 'user', entityId: String(userId) }]
  const slug = 'personal-revocation-race'
  const { request: author, initialized } = await preparePersonalDraft(
    { backendUrl: cloud.backendUrl, authToken: login.access_token },
    slug,
    targets
  )
  const { pluginId, submissionId } = initialized
  const path = `/plugins/marketplace/${pluginId}/access`
  const published = await author(`/plugins/submissions/${submissionId}/complete`, 'POST')
  assert.equal(published.submission.status, 'approved')
  const revoke = () => author(path, 'PUT', { scope: 'private', targets: [] })
  const grant = () => author(path, 'PUT', { scope: 'restricted', targets })
  const install = { action: 'install', targetId: pluginId }
  return { slug, pluginId, install, revoke, grant }
}

async function verifyReceiptRevocation({ cloud, apiProxy, userId, id, invoke, slug, revoke }) {
  // The remote devices share this account's lease. Drain both initial
  // acknowledgements first, while delivery to the desktop is paused.
  const remoteReceipts = () =>
    cloud.queryDatabase(
      `SELECT (state='installed' AND actual_release_id=desired_release_id AND actual_release_id>0) AS installed
       FROM plugin_device_installations
       WHERE user_id=%s AND installed_kind_id=%s AND device_id IN (%s,%s)`,
      [userId, id, CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID]
    )
  await until(
    remoteReceipts,
    rows => rows.length === 2 && rows.every(row => Number(row.installed) === 1),
    'Remote device receipts did not finish before the sharing edit'
  )
  const read = async () => {
    const [row] = await cloud.queryDatabase(
      `SELECT name, is_active, json->>'$.spec.revision' AS revision,
         json->>'$.spec.writeRevision' AS writes FROM kinds
         WHERE id=%s AND user_id=%s AND namespace='default' AND kind='InstalledPlugin'`,
      [id, userId]
    )
    return row
  }
  const before = await read()
  const observer = await holdPluginCoordinationFault(cloud, 'observe-lease', userId, before.name)
  try {
    const start = apiProxy.requests.length
    let offset
    const receipt = await revokeDuringWrite(
      { cloud, id, userId },
      () => invoke({ installedPluginId: id }),
      async () => {
        await observer.waitFor('lease-set', 2000)
        const completion = apiProxy.requests
          .slice(start)
          .find(
            entry => entry.method === 'POST' && entry.path === '/api/plugins/local-sync/complete'
          )
        assert.ok(
          completion && !completion.status,
          'The Native receipt must be blocked before revocation'
        )
        offset = observer.events.length
        return revoke()
      },
      () =>
        until(
          () => offset !== undefined && observer.events.includes('lease-set', offset),
          Boolean,
          'Revocation did not contend with the device receipt',
          2000
        )
    )
    assert.equal(receipt.localCompleted, true)
  } finally {
    await observer.release()
  }
  const after = await read()
  assert.equal(Number(after.is_active), 0)
  assert.equal(Number(after.revision), Number(before.revision) + 1)
  // Other connected devices may acknowledge removal before this read.
  assert.ok(
    Number(after.writes) >= Number(before.writes) + 2,
    'Both the receipt and revocation must advance writeRevision'
  )
  assert.equal(await accountPlugin(cloud, slug), undefined)
  // A late removal receipt can otherwise be the first writer blocked by
  // the next fixture, which must observe the installer's transaction.
  await until(
    remoteReceipts,
    rows => rows.length === 0,
    'Remote devices did not acknowledge revocation before reinstall'
  )
}

function waitForSharingEdit(cloud, transactionId) {
  return until(
    () =>
      cloud.queryDatabase(
        `SELECT 1 FROM performance_schema.data_lock_waits AS w
           JOIN performance_schema.data_locks AS l ON l.ENGINE_LOCK_ID=w.BLOCKING_ENGINE_LOCK_ID
           WHERE w.BLOCKING_ENGINE_TRANSACTION_ID=%s AND l.OBJECT_SCHEMA=%s
           AND l.OBJECT_NAME='plugins' AND l.INDEX_NAME='PRIMARY'`,
        [transactionId, cloud.databaseName]
      ),
    rows => rows.length > 0,
    'The installer did not fence the concurrent sharing edit',
    3000
  )
}

async function verifyInstallRevocation(
  { cloud, userId, id, apiProxy, request, invoke, journal, executorHome },
  { slug, pluginId, install, revoke, grant }
) {
  const originalRule = apiProxy.rule
  // Lose the committed install response, then let Native recover that exact
  // operation after revocation and reauthorization. A fresh install is still allowed.
  assert.match(String(pluginId), /^[1-9]\d*$/, 'Expected a marketplace plugin ID')
  const installPath = `/api/plugins/marketplace/${pluginId}/install`
  const matches = entry => entry.method === 'POST' && entry.path === installPath
  let dropped
  apiProxy.rule = entry => {
    if (!matches(entry)) return originalRule(entry)
    if (dropped) return 'disconnect'
    dropped = entry
    return 'drop-before-headers'
  }
  const lost = await revokeDuringWrite(
    { cloud, id, userId, sharedPluginId: pluginId },
    () => request(install),
    () => {
      assert.ok(
        dropped?.forwarded && !dropped.status && !dropped.cancelled,
        'The installation request must be in flight when its row write blocks'
      )
      return revoke()
    },
    blocked => waitForSharingEdit(cloud, blocked.requestingTransactionId)
  )
  assert.equal(lost.payload.error?.code, 'plugin_local_http_unavailable')
  assert.equal(dropped.status, 200)
  assert.equal(dropped.committedResponseDropped, true)
  const old = pending(await journal(), 'install', pluginId)
  assert.ok(old, 'Lost install response must leave a recoverable operation')
  assert.equal(await accountPlugin(cloud, slug), undefined)
  await grant()
  const replay = apiProxy.requests.length
  apiProxy.rule = originalRule
  assert.equal((await invoke({ full: true })).localCompleted, true)
  await until(
    journal,
    state =>
      !pending(state, 'install', pluginId) &&
      state.supersededOperations?.some(item => item.operationId === old.operationId),
    'Native did not retire the revoked installation'
  )
  assert.ok(apiProxy.requests.slice(replay).some(entry => matches(entry) && entry.status === 409))
  assert.equal(await accountPlugin(cloud, slug), undefined)
  assert.equal(await materializedPlugin(executorHome, id), null)
  const fresh = await invoke(install)
  assert.equal(fresh.localCompleted, true)
  assert.equal(Number((await accountPlugin(cloud, slug)).metadata.labels.id), id)
  assert.equal((await materializedPlugin(executorHome, id)).version, '1.0.0')
  assert.equal((await invoke({ action: 'uninstall', targetId: id })).localCompleted, true)
}

async function verifySharingRevocation(context) {
  const { cloud, apiProxy, userId, invoke, evidence } = context
  const started = Date.now()
  const shared = await publishSharedPlugin(cloud, userId)
  const originalRule = apiProxy.rule
  apiProxy.pauseDeviceDelivery(true)
  try {
    // A background scan can otherwise take the lease before the targeted receipt.
    // Pause only full plans, then forward them before testing recovery via full sync.
    const scans = []
    assert.equal(apiProxy.jsonRule, null)
    apiProxy.jsonRule = {
      matches: entry => entry.method === 'POST' && entry.path === '/api/plugins/local-sync',
      select: body =>
        body.targeted === false
          ? { fault: 'pause-request', ready: entry => scans.push(entry) }
          : null,
    }
    let id
    try {
      const first = await invoke(shared.install)
      assert.equal(first.localCompleted, true)
      id = Number(first.operation.plugin.metadata.labels.id)
      await verifyReceiptRevocation({
        cloud,
        apiProxy,
        userId,
        id,
        invoke,
        slug: shared.slug,
        revoke: shared.revoke,
      })
    } finally {
      apiProxy.jsonRule = null
      for (const scan of scans) scan.release()
    }
    await shared.grant()
    await verifyInstallRevocation({ ...context, id }, shared)
    evidence.push({
      case: 'personal-sharing-revocation',
      receipt: true,
      concurrentInstall: true,
      obsoleteInstallRetired: true,
      durationMs: Date.now() - started,
    })
  } finally {
    apiProxy.rule = originalRule
    apiProxy.pauseDeviceDelivery(false)
  }
}
