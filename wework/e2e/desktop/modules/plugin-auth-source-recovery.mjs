import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  expectPluginLog,
  observePluginLog,
  pathExists,
  requestPluginExecutor,
  until,
} from './plugin-regression-fixture.mjs'
import { CLOUD_DEVICE_ID } from './shared.mjs'
import { holdPluginWriteLease } from './plugin-write-lease.mjs'
import { assertLocalLoginComplete } from './plugin-auth-conversation-checks.mjs'

// Reuse the account checkpoint's Electron, provider, source Executor, cloud
// Executor and database. Only the external provider's accepted password changes.
export async function verifyPluginAuthSourceRecovery({
  cloud,
  homePath,
  executorHome,
  installedId,
  sourceAuth,
  resultDir,
  secret,
  invokeCloud,
  connectionFor,
  control,
  slug,
  signalAutomaticRetry,
}) {
  const { io } = createRequire(
    new URL('../../../../packages/chat-core/package.json', import.meta.url)
  )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
  const observer = io(`${cloud.backendUrl}/local-executor`, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: cloud.authToken },
    autoConnect: false,
    forceNew: true,
    reconnection: false,
  })
  const notices = []
  observer.on('plugin.auth.source_resync_requested', event => notices.push(event))
  const gate = join(homePath, 'account-auth-export-held')
  const inflight = join(homePath, 'account-auth-export-inflight')
  const ordinaryToken = 'hold ordinary source export'
  const recoveryToken = 'hold recovery source export'
  const expected = join(resultDir, 'account-provider-current-password')
  const account = await until(
    () => connectionFor('mail'),
    value => value?.status === 'connected' && value.device_ids.includes(CLOUD_DEVICE_ID),
    'Cloud business requires its current device grant before testing source recovery'
  )
  const credentialSnapshot = async () => {
    const [row] = await cloud.queryDatabase(
      `SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.credentialGeneration')) AS SIGNED) AS generation,
       JSON_TYPE(JSON_EXTRACT(json, '$.spec.credential'))='OBJECT'
         AND JSON_TYPE(JSON_EXTRACT(json, '$.spec.credential.ciphertext'))='STRING'
         AND CHAR_LENGTH(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.credential.ciphertext')))>0 AS credential_present,
       SHA2(CAST(JSON_EXTRACT(json, '$.spec.credential') AS CHAR), 256) AS credential_hash
       FROM kinds WHERE user_id=1 AND kind='ConnectorConnection' AND namespace='plugin-auth'
       AND name=%s AND is_active=1`,
      [account.id]
    )
    assert.ok(row, 'The source recovery connection disappeared')
    const generation = Number(row.generation)
    assert.ok(
      Number.isSafeInteger(generation) && generation > 0,
      'Credential generation is missing'
    )
    assert.equal(Number(row.credential_present), 1, 'The encrypted credential is missing')
    assert.match(row.credential_hash ?? '', /^[a-f0-9]{64}$/i, 'Credential hash is missing')
    return { generation, hash: row.credential_hash }
  }
  const slot = async () => {
    const [row] = await cloud.queryDatabase(
      `SELECT JSON_EXTRACT(json, '$.spec.authRecovery') AS recovery FROM kinds
       WHERE user_id=1 AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=%s`,
      [account.id]
    )
    return typeof row.recovery === 'string' ? JSON.parse(row.recovery) : row.recovery
  }
  const expireClaim = async claim => {
    const changed = await cloud.executeDatabase(
      `UPDATE kinds SET json=JSON_SET(json, '$.spec.authRecovery.claim_expires_at', 1)
       WHERE user_id=1 AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=%s
       AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.authRecovery.request_id'))=%s
       AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.authRecovery.claim_id'))=%s
       AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.authRecovery.state'))='claimed'`,
      [account.id, claim.request_id, claim.claim_id]
    )
    assert.equal(changed.affected, 1, 'Only the currently held recovery claim may expire')
  }
  const call = (action, data) =>
    observer.timeout(10_000).emitWithAck('plugin.auth.recovery', { action, ...data })
  const qr = async action =>
    JSON.parse(
      await control.command('localConnectorAuth', 'body', {
        value: JSON.stringify({
          pluginKey: slug,
          connectorSlug: 'scoped-qr',
          action,
          actionScope: 'managed',
        }),
      })
    )
  const notificationLog = await observeSourceNotification(join(resultDir, 'executor.log'))
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Recovery observer did not connect')),
        10_000
      )
      observer.once('connect', () => {
        clearTimeout(timeout)
        resolve()
      })
      observer.once('connect_error', error => {
        clearTimeout(timeout)
        reject(error)
      })
      observer.connect()
    })
    // This authenticated observer has no task Runtime or remote-task consent.
    const registered = await observer.timeout(10_000).emitWithAck('device:register', {
      device_id: `auth-observer-${randomUUID()}`,
      app_device_id: randomUUID(),
      runtime_instance_id: randomUUID(),
      device_type: 'app',
      name: 'Isolated auth recovery observer',
      executor_version: '1.8.7',
      bind_shell: 'claudecode',
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1, enabled: false },
      },
    })
    assert.equal(
      registered.success,
      true,
      `The unrelated device must register through the real Socket: ${JSON.stringify(registered)}`
    )
    assert.match(registered.device_route_id, /^app-record-\d+$/)
    await rm(inflight, { force: true })
    await writeFile(gate, ordinaryToken)
    await signalAutomaticRetry()
    const inFlightToken = () =>
      readFile(inflight, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
    await until(
      inFlightToken,
      value => value === ordinaryToken,
      'The ordinary source export did not reach its fence'
    )
    // Connection revisions also track grants; sample the credential after the export is held.
    const ordinaryCredential = await credentialSnapshot()
    const ordinaryQrStartedAt = Date.now()
    assert.equal((await qr('start')).status, 'waiting_scan')
    const ordinaryForeground = await qr('poll')
    const ordinaryQrElapsedMs = Date.now() - ordinaryQrStartedAt
    assert.equal(ordinaryForeground.status, 'ok', JSON.stringify(ordinaryForeground))
    assert.equal(ordinaryForeground.managedState, 'ready')
    assert.equal(ordinaryForeground.actionScope, 'managed')
    assert.ok(ordinaryQrElapsedMs < 10_000, 'An ordinary export starved foreground QR login')
    assert.equal(await readFile(gate, 'utf8'), ordinaryToken, 'The export was released too early')
    assert.deepEqual(
      await credentialSnapshot(),
      ordinaryCredential,
      'A preempted local export wrote remote credentials'
    )
    const isolated = await verifyIsolatedBrowserRecovery({
      cloud,
      control,
      slug,
      homePath,
      executorHome,
      installedId,
      connectionFor,
      gate,
      inFlightToken,
      signalAutomaticRetry,
    })
    // Start a fresh held export for the independent source-claim lease checks.
    // Changing the token also proves this is a new adapter invocation.
    const resumedOrdinaryToken = `${ordinaryToken} after foreground QR`
    await writeFile(`${gate}.next`, resumedOrdinaryToken)
    await rename(`${gate}.next`, gate)
    await signalAutomaticRetry()
    await until(
      inFlightToken,
      value => value === resumedOrdinaryToken,
      'The preempted ordinary export was not eligible for a later retry'
    )
    await writeFile(
      sourceAuth,
      JSON.stringify({ username: 'alice@example.test', password: secret })
    )
    await writeFile(expected, secret)
    await invokeCloud('plugin_auth_reconnect_required')
    const pending = await until(
      slot,
      value => value?.state === 'pending',
      'Cloud authentication failure did not persist a source recovery request'
    )
    assert.notEqual(registered.device_route_id, pending.source.id)
    await until(
      () => notificationLog.received(pending.request_id),
      Boolean,
      'The directed recovery notification did not reach the source Executor Socket handler'
    )
    await writeFile(`${gate}.next`, recoveryToken)
    await rename(`${gate}.next`, gate)
    const claimed = await until(
      slot,
      value => value?.state === 'claimed',
      'Source Executor did not claim its directed recovery'
    )
    assert.equal(claimed.source.kind, 'device')
    assert.equal(claimed.request_id, pending.request_id)
    await until(
      inFlightToken,
      value => value === recoveryToken,
      'The directed source notification did not reach the real account adapter'
    )
    const target = { connection_id: account.id, request_id: claimed.request_id }
    const foreignClaim = await call('claim', target)
    assert.equal(foreignClaim.success, false, 'An unrelated device claimed source credentials')
    assert.equal(foreignClaim.error, 'plugin_auth_recovery_mismatch')
    const rejected = await call('finish', {
      ...target,
      claim_id: claimed.claim_id,
      state: 'completed',
      reason: null,
    })
    assert.equal(rejected.success, false, 'An unrelated device completed another source recovery')
    assert.equal(rejected.error, 'plugin_auth_recovery_mismatch')
    assert.equal(
      notices.length,
      0,
      'The recovery notification was broadcast to an unrelated device'
    )
    const health = JSON.parse(
      await control.command('localConnectorAuth', 'body', {
        value: JSON.stringify({
          pluginKey: slug,
          connectorSlug: 'mail',
          action: 'health',
          purpose: 'managed_recovery',
          actionScope: 'managed',
        }),
      })
    )
    assert.equal(health.managedState, 'recovering')
    await control.command('click', '[data-testid="plugin-detail-back-button"]')
    await control.command(
      'clickWhenEnabled',
      `[data-testid="plugins-installed-strip-item-${installedId}"]`
    )
    await control.command('click', '[data-testid="plugin-connection-manage-group:sites"]')
    // The independent CLI is still signed in during managed recovery.
    await control.command('waitFor', '[data-testid="plugin-connector-source-continue"]', {
      text: '退出登录',
      enabled: true,
    })
    await control.command('click', '[data-testid="plugin-connector-source-cancel"]')
    // Expire the same source's held claim without waiting for wall-clock lease expiry.
    // Its eventual needs_auth receipt must not clear the durable recovery request.
    await expireClaim(claimed)
    await writeFile(join(homePath, 'account-auth-export-rejected'), 'reject held source export')
    // Release A while holding any replacement export until its durable state is checked.
    // The coordinator may legitimately reclaim after A's rejected finish returns.
    await writeFile(`${gate}.next`, 'hold replacement after expired source receipt')
    await rename(`${gate}.next`, gate)
    await until(
      () =>
        notificationLog.received(
          claimed.request_id,
          'plugin auth source recovery deferred',
          'plugin_auth_recovery_mismatch'
        ),
      Boolean,
      'The actual source Executor did not finish its expired recovery claim'
    )
    const expired = await slot()
    assert.equal(expired.state, 'claimed', 'An expired same-source receipt ended recovery')
    assert.equal(expired.request_id, claimed.request_id)
    assert.equal(expired.connection_id, claimed.connection_id)
    assert.equal(expired.account_id, claimed.account_id)
    assert.equal(expired.queue_name, claimed.queue_name)
    assert.equal(expired.credential_generation, claimed.credential_generation)
    assert.deepEqual(expired.source, claimed.source)
    if (expired.claim_id === claimed.claim_id) {
      assert.equal(expired.attempts, claimed.attempts)
      assert.equal(expired.expected_revision, claimed.expected_revision)
      assert.equal(expired.claim_expires_at, 1)
    } else {
      assert.ok(expired.attempts > claimed.attempts, 'A replacement must be a newer claim')
      assert.ok(expired.expected_revision > claimed.expected_revision)
      assert.notEqual(expired.migration_id, claimed.migration_id)
    }
    const [queued] = await cloud.queryDatabase(
      `SELECT COUNT(*) AS n FROM kinds WHERE user_id=1 AND kind='ConnectorRecoveryPending'
       AND namespace='plugin-auth' AND name=%s`,
      [claimed.queue_name]
    )
    assert.equal(Number(queued.n), 1, 'An expired same-source receipt deleted the pending queue')
    await rm(join(homePath, 'account-auth-export-rejected'))
    await rm(gate)
    await signalAutomaticRetry()
    await until(
      slot,
      value => value?.state === 'completed',
      'The source audit did not persist replacement credentials after the expired receipt'
    )
    const current = await connectionFor('mail')
    assert.ok(current.revision > account.revision)
    const foreignLateFinish = await call('finish', {
      ...target,
      claim_id: claimed.claim_id,
      state: 'needs_auth',
      reason: 'plugin_auth_reconnect_required',
    })
    assert.equal(
      foreignLateFinish.success,
      false,
      'A late foreign result changed the recovered account'
    )
    assert.equal(foreignLateFinish.error, 'plugin_auth_recovery_mismatch')
    assert.equal((await slot()).state, 'completed')
    assert.equal(typeof claimed.migration_id, 'string')
    const expiredEnrollment = await requestPluginExecutor(control, 'executor.plugin_auth.migrate', {
      migration_id: claimed.migration_id,
    })
    assert.equal(
      expiredEnrollment.payload.error?.code,
      'plugin_auth_migration_expired',
      'The actual source Executor accepted an expired recovery enrollment'
    )
    await invokeCloud('cloud-account-read')
    assert.equal(notices.length, 0, 'The unrelated device received a delayed recovery notification')

    // A separate credential generation isolates foreground preemption from the
    // expired-receipt contract above. Either audit lane may complete recovery.
    const foregroundRecoveryStartedAt = Date.now()
    const foregroundOrdinaryToken = 'hold ordinary export before foreground QR'
    const foregroundRecoveryToken = 'hold recovery export before foreground QR'
    await writeFile(gate, foregroundOrdinaryToken)
    await signalAutomaticRetry()
    await until(
      inFlightToken,
      value => value === foregroundOrdinaryToken,
      'The ordinary source export did not reach the foreground recovery fence'
    )
    await writeFile(
      sourceAuth,
      JSON.stringify({ username: 'alice@example.test', password: `${secret}-updated` })
    )
    await writeFile(expected, `${secret}-updated`)
    await invokeCloud('plugin_auth_reconnect_required')
    const foregroundPending = await until(
      slot,
      value => value?.state === 'pending' && value.request_id !== claimed.request_id,
      'The second provider rejection did not persist its own recovery request'
    )
    await until(
      () => notificationLog.received(foregroundPending.request_id),
      Boolean,
      'The second directed recovery notification did not reach the source Executor'
    )
    await writeFile(`${gate}.next`, foregroundRecoveryToken)
    await rename(`${gate}.next`, gate)
    const foregroundClaim = await until(
      slot,
      value => value?.state === 'claimed' && value.request_id === foregroundPending.request_id,
      'The source Executor did not claim the foreground preemption recovery'
    )
    assert.equal(foregroundClaim.source.kind, 'device')
    await until(
      inFlightToken,
      value => value === foregroundRecoveryToken,
      'The foreground preemption claim did not enter the real account adapter'
    )
    const startedAt = Date.now()
    assert.equal((await qr('start')).status, 'waiting_scan')
    const foreground = await qr('poll')
    const foregroundQrElapsedMs = Date.now() - startedAt
    assert.equal(
      foreground.status,
      'ok',
      `Foreground QR enrollment did not finish: ${foreground.hint}`
    )
    assert.equal(foreground.managedState, 'ready')
    assert.equal(foreground.actionScope, 'managed')
    assert.equal(foreground.localAvailable, true)
    assert.ok(
      foregroundQrElapsedMs < 10_000,
      'Held source recovery starved foreground QR enrollment'
    )
    await until(
      () =>
        notificationLog.received(
          foregroundClaim.request_id,
          'plugin auth source recovery deferred',
          'plugin_auth_background_deferred'
        ),
      Boolean,
      'The held recovery was not deferred for the foreground connector'
    )
    const deferred = await slot()
    assert.equal(deferred.state, 'claimed', 'Foreground QR enrollment ended the durable recovery')
    assert.equal(deferred.request_id, foregroundClaim.request_id)
    assert.equal(deferred.claim_id, foregroundClaim.claim_id)
    const [stillQueued] = await cloud.queryDatabase(
      `SELECT COUNT(*) AS n FROM kinds WHERE user_id=1 AND kind='ConnectorRecoveryPending'
       AND namespace='plugin-auth' AND name=%s`,
      [foregroundClaim.queue_name]
    )
    assert.equal(Number(stillQueued.n), 1, 'Foreground QR enrollment deleted the recovery queue')
    // Advance only this durable claim's clock before asking the real source to resume.
    await expireClaim(foregroundClaim)
    await rm(gate)
    await signalAutomaticRetry()
    let lastForegroundRecovery = deferred
    try {
      await until(
        async () => (lastForegroundRecovery = await slot()),
        value => value?.state === 'completed' && value.request_id === foregroundClaim.request_id,
        'Source auditing did not complete the deferred recovery after foreground QR enrollment'
      )
    } catch (error) {
      const { state, request_id, claim_id, claim_expires_at, reason } = lastForegroundRecovery ?? {}
      await writeFile(
        join(resultDir, 'plugin-auth-foreground-recovery-failure.json'),
        JSON.stringify({ state, request_id, claim_id, claim_expires_at, reason }, null, 2)
      ).catch(diagnosticError =>
        console.warn('[desktop-e2e-account] Recovery diagnostics unavailable', diagnosticError.name)
      )
      throw error
    }
    assert.ok((await connectionFor('mail')).revision > current.revision)
    await invokeCloud('cloud-account-updated')
    const foregroundRecoveryElapsedMs = Date.now() - foregroundRecoveryStartedAt
    assert.equal(
      notices.length,
      0,
      'The unrelated device received the foreground recovery notification'
    )
    console.log(
      `[desktop-e2e-account] foreground source recovery qr_ms=${foregroundQrElapsedMs} total_ms=${foregroundRecoveryElapsedMs}`
    )
    const lifecycle = data =>
      observer.timeout(10_000).emitWithAck('plugin.auth.local_lifecycle', {
        installed_plugin_id: installedId,
        connector_slug: 'mail',
        ...data,
      })
    const older = {
      action: 'login',
      account_id: current.account_id,
      authorization_attempt_id: 'c'.repeat(64),
    }
    const newer = { ...older, authorization_attempt_id: 'd'.repeat(64) }
    assert.equal((await lifecycle(older)).success, true)
    assert.equal((await lifecycle(newer)).success, true)
    assert.equal((await lifecycle(newer)).success, true, 'Current pending login lost idempotence')
    assert.equal(
      (await lifecycle(older)).error,
      'plugin_auth_migration_expired',
      'An older login attempt replaced a newer pending login'
    )
    assert.equal((await lifecycle({ action: 'logout' })).success, true)
    for (const attempt of [older, newer]) {
      assert.equal(
        (await lifecycle(attempt)).error,
        'plugin_auth_migration_expired',
        'A delayed login attempt re-enabled synchronization after logout'
      )
    }
    assert.equal((await lifecycle({ action: 'status' })).managedState, 'disabled')
    // The previous OAuth revocation can run alongside the mail recovery checks.
    await verifyIndependentBrowserLogin({
      cloud,
      control,
      slug,
      homePath,
      installedId,
      connectionFor,
      isolated,
      executorLog: join(resultDir, 'executor.log'),
      signalAutomaticRetry,
    })
    await writeFile(
      join(resultDir, 'plugin-auth-source-recovery.json'),
      JSON.stringify(
        {
          sourceOnly: true,
          unrelatedClaimsRejected: true,
          lateForeignResultsRejected: true,
          expiredSourceEnrollmentRejected: true,
          expiredSameSourceReceiptRejected: true,
          localBrowserLoginSurvivedBlockedCloudWrite: true,
          localBrowserCredentialTransferredWithoutSecondLogin: true,
          firstManagedBrowserOpenedWithoutProjection: true,
          uncommittedExpiredSourceReauthorized: true,
          foregroundQrPreemptedOrdinaryExport: true,
          ordinaryExportCredentialUnchanged: true,
          preemptedOrdinaryExportRetried: true,
          ordinaryQrElapsedMs,
          foregroundQrPreemptedHeldRecovery: true,
          deferredRecoveryRemainedDurable: true,
          foregroundQrElapsedMs,
          foregroundRecoveryElapsedMs,
          interleavedLoginReplayRejected: true,
          businessSucceededAfterRecovery: true,
          credentialOutputRedacted: true,
        },
        null,
        2
      )
    )
  } finally {
    observer.disconnect()
    await notificationLog.close()
    await rm(gate, { force: true })
    await rm(`${gate}.next`, { force: true })
    await rm(expected, { force: true })
    await rm(join(homePath, 'account-auth-export-rejected'), { force: true })
  }
}

async function waitForIsolatedDisconnect(control, manage, homePath, connectionFor) {
  await until(
    () => control.command('getText', manage),
    text => text.trim() === '登录',
    'The isolated connector did not offer login after disconnect',
    5_000
  )
  // The provider worker runs every 15s. Wait locally before checking the committed result.
  const revoked = join(homePath, 'isolated-revoked')
  await until(
    () => pathExists(revoked),
    Boolean,
    'The isolated OAuth provider did not receive revocation',
    20_000
  )
  const disconnected = await until(
    () => connectionFor('isolated'),
    value => value?.status === 'disconnected' && value.provider_revocation === 'revoked',
    'The previous isolated OAuth grant was not revoked before reconnect',
    3_000
  )
  await rm(revoked)
  return disconnected
}

async function assertBrowserLoginComplete(control, manage) {
  const button = await control.command('waitFor', manage, { enabled: true, text: '退出登录' })
  assert.equal(button.trim(), '退出登录')
  await control.command('waitFor', '[data-testid="plugin-connector-section"]', {
    text: '已连接 · isolated',
  })
  await assertLocalLoginComplete(control)
}

async function assertLocalCredentialTransferred(cloud, profile, before, connectionFor) {
  const receipt = join(profile, 'credential.detached')
  await until(
    () => pathExists(receipt),
    Boolean,
    'Background OAuth enrollment did not detach the CLI credential after staging it'
  )
  const connected = await until(
    () => connectionFor('isolated'),
    value => value?.status === 'connected' && value.device_ids.includes(CLOUD_DEVICE_ID),
    'Background OAuth enrollment did not grant the cloud device after the write lock was released'
  )
  assert.equal(connected.id, before.id)
  assert.ok(connected.revision > before.revision)
  assert.equal(await pathExists(join(profile, 'credential.json')), false)
  const [transfer] = await cloud.queryDatabase(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.state')) AS state,
            JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.connection_id')) AS connection_id
       FROM kinds WHERE user_id=1 AND namespace='plugin-auth' AND kind='ConnectorTransfer' AND name=%s`,
    [await readFile(receipt, 'utf8')]
  )
  assert.equal(transfer?.state, 'completed')
  assert.equal(transfer.connection_id, connected.id)
}

async function verifyIndependentBrowserLogin({
  cloud,
  control,
  slug,
  homePath,
  installedId,
  connectionFor,
  isolated,
  executorLog,
  signalAutomaticRetry,
}) {
  const { auth, manage, readEvents, attempts } = isolated
  const before = await waitForIsolatedDisconnect(control, manage, homePath, connectionFor)
  const profile = join(homePath, 'isolated-local')
  await mkdir(profile)
  const lease = await holdPluginWriteLease(cloud, installedId)
  try {
    await expectPluginLog(
      executorLog,
      'plugin auth background login failed code=plugin_write_busy',
      () => control.command('clickWhenEnabled', manage)
    )
    await assertBrowserLoginComplete(control, manage)
    await control.command('click', '[data-testid="plugin-detail-back-button"]')
    await control.command(
      'clickWhenEnabled',
      `[data-testid="plugins-installed-strip-item-${installedId}"]`
    )
    await assertBrowserLoginComplete(control, manage)
    const local = await auth('health', undefined, 'local')
    assert.equal(local.status, 'ok')
    assert.equal(local.actionScope, 'local')
    assert.equal(local.localAvailable, true)
    const passive = await requestPluginExecutor(control, 'runtime.local_connector_auth.health', {
      pluginKey: slug,
      connectorSlug: 'isolated',
      purpose: 'managed_recovery',
      actionScope: 'managed',
    })
    assert.equal(passive.payload.result?.localSyncPending, true)
    assert.equal(passive.payload.result.actionScope, 'local')
    assert.equal(passive.payload.result.status, 'ok')
    assert.equal((await connectionFor('isolated')).status, 'disconnected')
  } finally {
    await lease.release()
  }
  // Wake the existing retry timer without another login, browser or adapter RPC.
  await signalAutomaticRetry()
  await assertLocalCredentialTransferred(cloud, profile, before, connectionFor)
  assert.equal((await auth('health')).managedState, 'ready')
  await assertBrowserLoginComplete(control, manage)
  assert.equal(await readFile(join(profile, 'starts'), 'utf8'), 'start\n', 'Local login ran twice')
  assert.equal((await readEvents()).length, attempts, 'Sync opened a second OAuth browser')
  assert.equal((await auth('logout')).status, 'ok')
  assert.equal((await auth('health', undefined, 'local')).status, 'need_login')
  await rm(profile, { recursive: true })
}

async function verifyIsolatedBrowserRecovery({
  cloud,
  control,
  slug,
  homePath,
  executorHome,
  installedId,
  connectionFor,
  gate,
  inFlightToken,
  signalAutomaticRetry,
}) {
  const browserGate = join(homePath, 'isolated-browser-held')
  const exportGate = join(homePath, 'isolated-export-held')
  const events = join(homePath, 'isolated-browser-events.jsonl')
  const readEvents = () =>
    readFile(events, 'utf8').then(
      text => text.trim().split('\n').filter(Boolean).map(JSON.parse),
      error => {
        if (error.code === 'ENOENT') return []
        throw error
      }
    )
  const auth = async (action, sessionId, actionScope = 'managed') =>
    JSON.parse(
      await control.command('localConnectorAuth', 'body', {
        value: JSON.stringify({
          pluginKey: slug,
          connectorSlug: 'isolated',
          actionScope,
          action,
          sessionId,
        }),
      })
    )
  const finish = session =>
    until(
      () => auth('poll', session.sessionId),
      value => ['ok', 'error'].includes(value.status),
      'Isolated browser registration did not reach a retryable or ready result'
    )
  const manage = '[data-testid="plugin-connection-manage-connector:isolated"]'
  const ordinaryToken = 'hold ordinary export during first isolated browser'
  await writeFile(`${gate}.next`, ordinaryToken)
  await rename(`${gate}.next`, gate)
  await signalAutomaticRetry()
  await until(
    inFlightToken,
    value => value === ordinaryToken,
    'Background export did not reach the cold-projection fence'
  )
  assert.equal((await readEvents()).length, 0, 'The first isolated login already ran')
  let attemptPath
  let lease
  try {
    // The installed inventory exists, while its disposable disk routing index is absent.
    // Holding the existing background export prevents it from publishing another index.
    const scopes = join(executorHome, 'plugin-auth/managed')
    let removed = 0
    for (const scope of await readdir(scopes, { withFileTypes: true })) {
      if (!scope.isDirectory()) continue
      const directory = join(scopes, scope.name)
      const files = await readdir(join(directory, 'bindings/roots')).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      for (const file of files) {
        const path = join(directory, 'bindings/roots', file)
        if (JSON.parse(await readFile(path, 'utf8')).installed_plugin_id !== installedId) continue
        await rm(path)
        attemptPath = join(directory, 'attempts', `${installedId}-isolated.json`)
        removed += 1
      }
    }
    assert.ok(removed > 0, 'The target routing projection was not removed')
    await writeFile(browserGate, 'hold first browser')
    await writeFile(exportGate, 'hold source before staging')
    const stale = await requestPluginExecutor(control, 'runtime.local_connector_auth.start', {
      pluginKey: slug,
      connectorSlug: 'isolated',
      actionScope: 'managed',
      purpose: 'local_with_sync',
    })
    assert.equal(
      stale.payload.error?.code,
      'plugin_auth_invalid_request',
      'A stale connector descriptor must not route isolated OAuth through ordinary local login'
    )
    const first = await auth('start')
    const [opened] = await until(
      readEvents,
      value => value.length === 1,
      'First managed login did not open without its background routing projection'
    )
    assert.equal(await readFile(gate, 'utf8'), ordinaryToken)
    assert.equal((await auth('logout', undefined, 'local')).status, 'ok')
    const pending = await auth('poll', first.sessionId)
    assert.equal(pending.sessionId, first.sessionId)
    assert.equal(pending.status, 'waiting_browser', 'Local logout cancelled the managed browser')
    await rm(browserGate)
    await until(
      () =>
        readFile(join(homePath, 'isolated-export-inflight'), 'utf8').catch(error => {
          if (error.code === 'ENOENT') return null
          throw error
        }),
      value => value === opened.attemptId,
      'The authorized isolated source did not reach its pre-stage export fence'
    )
    lease = await holdPluginWriteLease(cloud, installedId)
    await rm(exportGate)
    const rejected = await finish(first)
    assert.equal(rejected.status, 'error', 'The held write lease did not reject staging')
    assert.equal(rejected.retryable, true, 'The rejected stage did not expose a retry')
    assert.equal(rejected.localAvailable, null, 'Isolated OAuth claimed independent local login')
    assert.equal(JSON.parse(await readFile(attemptPath, 'utf8')).phase, 'transferring')
    const [transfers] = await cloud.queryDatabase(
      `SELECT COUNT(*) AS count FROM kinds WHERE user_id=1 AND kind='ConnectorTransfer'
       AND namespace='plugin-auth' AND is_active=1
       AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.connector_slug'))='isolated'`
    )
    assert.equal(Number(transfers.count), 0, 'The rejected stage unexpectedly committed escrow')
    const credential = JSON.parse(await readFile(opened.source, 'utf8'))
    await writeFile(opened.source, JSON.stringify({ ...credential, expires_at: 1 }))
    await lease.release()
    lease = null
    const invalid = await finish(await auth('start'))
    assert.equal(invalid.status, 'error', 'An expired isolated source was reported ready')
    assert.equal((await readEvents()).length, 1, 'Source validation silently reauthorized')
    await assert.rejects(readFile(attemptPath), { code: 'ENOENT' })
    const recovered = await finish(await auth('start'))
    assert.equal(recovered.status, 'ok', JSON.stringify(recovered))
    assert.equal(recovered.managedState, 'ready')
    const attempts = await readEvents()
    assert.equal(attempts.length, 2, 'Retry did not perform exactly one fresh authorization')
    assert.notEqual(attempts[1].attemptId, opened.attemptId, 'Retry reused the expired attempt')
    await until(
      () => connectionFor('isolated'),
      value => value?.status === 'connected',
      'Fresh isolated authorization did not persist a managed connection'
    )
    assert.equal((await auth('logout')).status, 'ok')

    // The detail button must reopen the isolated OAuth source even after a disconnect.
    await waitForIsolatedDisconnect(control, manage, homePath, connectionFor)
    await control.command('clickWhenEnabled', manage)
    await control.command('waitFor', manage, { enabled: true, text: '退出登录', timeoutMs: 10_000 })
    await assertLocalLoginComplete(control)
    const reconnected = await readEvents()
    assert.equal(reconnected.length, attempts.length + 1, 'Detail login skipped isolated OAuth')
    assert.notEqual(reconnected.at(-1).attemptId, attempts[1].attemptId)
    assert.equal((await auth('health')).managedState, 'ready')
    assert.equal((await auth('logout')).status, 'ok')
    return { auth, manage, readEvents, attempts: reconnected.length }
  } finally {
    if (lease) await lease.release()
    await rm(browserGate, { force: true })
    await rm(exportGate, { force: true })
  }
}

export async function observeSourceNotification(path) {
  const log = await observePluginLog(path)
  const observed = new Set()
  return {
    async received(requestId, event = 'plugin auth source recovery notification received', code) {
      for (const line of await log.read()) {
        const id = line.match(/request_id=([a-f0-9]{64})/)?.[1]
        if (
          id &&
          (line.includes('plugin auth source recovery notification received') ||
            line.includes('plugin auth source recovery deferred'))
        ) {
          const kind = line.includes('notification received') ? 'notification' : 'deferred'
          const remember = key => {
            if (observed.size === 64) observed.delete(observed.values().next().value)
            observed.add(key)
          }
          remember(`${kind}:${id}`)
          const reason = line.match(/code=([a-z0-9_]+)/)?.[1]
          if (reason) remember(`${kind}:${id}:${reason}`)
        }
      }
      return observed.has(
        `${event.includes('notification received') ? 'notification' : 'deferred'}:${requestId}${code ? `:${code}` : ''}`
      )
    },
    close: log.close,
  }
}
