import assert from 'node:assert/strict'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createDevtoolsClient } from '../../../scripts/ai-verify-devtools.mjs'
import {
  holdInstalledPluginRow,
  holdPluginWriteLease,
  observePausedPluginWrites,
} from './plugin-write-lease.mjs'
import { managedRoot } from './managed-plugin-root.mjs'
import { expectPluginLog, requestPluginExecutor, until } from './plugin-regression-fixture.mjs'
import { seedHistoricalAccountAuth } from './plugin-account-auth-fixture.mjs'
import { assertLocalLoginComplete } from './plugin-auth-conversation-checks.mjs'
import {
  captureNativeExchange,
  captureNativeLogout,
  holdEnrollmentUntilLogout,
  mailLifecycle,
} from './plugin-native-exchange.mjs'

const manageSites = '[data-testid="plugin-connection-manage-group:sites"]'
const sourceAction = '[data-testid="plugin-connector-source-continue"]'
const detailError = '[data-testid="plugin-detail-action-error"]'
const logoutStepMs = 3_000

async function openNativePluginDetail(control, installedId) {
  await control.command('clickWhenEnabled', '[data-testid="plugins-button"]')
  const page = JSON.parse(await control.command('snapshot', 'body'))
  if (page.testIds.includes('plugin-detail-back-button')) {
    await control.command('click', '[data-testid="plugin-detail-back-button"]')
  }
  await control.command(
    'clickWhenEnabled',
    `[data-testid="plugins-installed-strip-item-${installedId}"]`
  )
}

async function openMailSource(control, text) {
  await control.command('clickWhenEnabled', manageSites, { timeoutMs: logoutStepMs })
  await control.command('fill', '[data-testid="plugin-connector-source-select"]', { value: 'mail' })
  return control.command('waitFor', sourceAction, { text, enabled: true, timeoutMs: logoutStepMs })
}

async function withLogoutConfirmation(control, resultDir, run) {
  await control.command('focusMainWindow', 'body')
  const mainOrigin = await control.command('getLocationOrigin', 'body')
  const client = await createDevtoolsClient(resultDir, logoutStepMs)
  const main = (await client({ action: 'targets' })).find(
    target => target.type === 'window' && target.url.startsWith(mainOrigin + '/wework/app/')
  )
  assert.ok(main, 'The main renderer must be available for Native logout confirmation')
  const page = (method, params) => client({ action: 'command', target: main.id, method, params })
  const confirm = async beforeAccept => {
    const dialog = '[data-testid="confirmation-request-dialog"][role="alertdialog"]'
    await control.command('clickWhenEnabled', sourceAction, { timeoutMs: logoutStepMs })
    try {
      const message = await control.command('waitFor', dialog, {
        text: '登录？',
        visible: true,
        timeoutMs: logoutStepMs,
      })
      assert.match(message, /确定退出「.+」登录？/, 'Native logout must ask for confirmation')
      await beforeAccept?.()
    } catch (error) {
      await control
        .command('click', `${dialog} [data-testid="confirmation-request-cancel"]`)
        .catch(() => {})
      throw error
    }
    await control.command(
      'clickWhenEnabled',
      `${dialog} [data-testid="confirmation-request-confirm"]`,
      {
        timeoutMs: logoutStepMs,
      }
    )
  }
  try {
    await run(confirm, page)
  } finally {
    await client({ action: 'detach', target: main.id })
  }
}

async function observeLogoutUi(page) {
  const result = await page('Runtime.evaluate', {
    expression: `(() => {
      const state = { pending: false, error: false, interrupted: false }
      let finalGatePassed = false
      const inspect = () => {
        const pending = Boolean(document.querySelector(${JSON.stringify(`${manageSites}[aria-busy="true"]:disabled`)}))
        const error = Boolean(document.querySelector(${JSON.stringify(detailError)}))
        state.interrupted ||= !finalGatePassed && state.pending && !pending
        state.pending ||= pending
        // A failed previous operation may still have a banner until this
        // submission clears it and renders its pending state.
        state.error ||= state.pending && error
        return { pending, error, interrupted: state.interrupted }
      }
      const observer = new MutationObserver(inspect)
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-busy', 'disabled'] })
      return phase => {
        const current = inspect()
        if (phase === 'final-gate') finalGatePassed = true
        if (phase !== 'finish') return current
        observer.disconnect()
        return state
      }
    })()`,
  })
  const objectId = result.result?.objectId
  assert.ok(objectId, 'The Native logout UI observer could not start')
  const read = async phase => {
    try {
      const evidence = await page('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function (phase) { return this(phase) }',
        arguments: [{ value: phase }],
        returnByValue: true,
      })
      assert.equal(evidence.exceptionDetails, undefined)
      return evidence.result.value
    } finally {
      if (phase === 'finish') await page('Runtime.releaseObject', { objectId })
    }
  }
  return {
    async assertPending(message, { finalGate = false } = {}) {
      assert.deepEqual(
        await read(finalGate ? 'final-gate' : 'observe'),
        { pending: true, error: false, interrupted: false },
        message
      )
    },
    finish: () => read('finish'),
  }
}

function nativeLogoutContention(log, installedId) {
  return log
    .split('\n')
    .filter(line => line.includes('Native plugin authorization lock contention'))
    .map(line => line.split(' '))
    .filter(
      fields =>
        fields.includes('operation=plugin.auth.local_lifecycle') &&
        fields.includes(`installed_plugin_id=${installedId}`)
    )
}

function assertNativeLogoutContentionStatus(attempts) {
  const statuses = attempts.map(fields => fields.find(field => field.startsWith('http_status=')))
  assert.deepEqual(
    statuses,
    attempts.map(() => 'http_status=200'),
    'Confirmed Native logout contention must use the negotiated HTTP 200 response'
  )
}

function assertRetryableLogoutResponse(entry, code) {
  const response = entry.readHeldResponse()
  assert.ok(response, 'The real Native logout response was not captured')
  assert.equal(response.status, 200, 'Native logout contention must use HTTP 200')
  assert.equal(response.headers['x-wegent-plugin-auth-contention'], 'busy-before-write')
  const result = JSON.parse(response.body)
  assert.equal(result.success, false)
  assert.ok(result.error === code, `Native logout must return ${code}`)
  assert.equal(result.retryable, true)
}

async function verifyLogoutBudgetExhaustion({
  cloud,
  control,
  installedId,
  readGrantCount,
  connectionFor,
  executorLog,
  confirm,
}) {
  const grants = await readGrantCount()
  assert.ok(grants > 0, 'Native logout fixture must have a desktop grant to revoke')
  const held = await holdPluginWriteLease(cloud, installedId)
  try {
    const offset = (await readFile(executorLog, 'utf8')).length
    assert.equal(await openMailSource(control, '退出登录'), '退出登录')
    await confirm()
    const message = '插件授权暂时繁忙，请稍后重试。'
    const actual = await control.command('waitFor', detailError, {
      visible: true,
      text: message,
      timeoutMs: logoutStepMs,
    })
    assert.equal(actual.trim(), message)
    const attempts = nativeLogoutContention(
      (await readFile(executorLog, 'utf8')).slice(offset),
      installedId
    )
    assert.ok(
      attempts.length >= 2 && attempts.length <= 3,
      'The held lease must exhaust bounded foreground retries'
    )
    assertNativeLogoutContentionStatus(attempts)
    assert.equal((await connectionFor('mail')).status, 'connected')
    assert.equal(
      await readGrantCount(),
      grants,
      'Blocked logout must preserve existing local grants'
    )
  } finally {
    await held.release()
  }
}

async function assertLoggedOutMailSource(control) {
  await control.command('waitFor', detailError, { visible: false, timeoutMs: logoutStepMs })
  await openMailSource(control)
  await until(
    () => control.command('getText', sourceAction, { timeoutMs: logoutStepMs }),
    text => text.trim() === '登录',
    'The plugin detail did not reflect the successful Native logout',
    logoutStepMs
  )
}

async function verifyLogoutRecovery({
  cloud,
  control,
  proxy,
  installedId,
  readGrantCount,
  connectionFor,
  executorLog,
  confirm,
  page,
}) {
  assert.equal(await openMailSource(control, '退出登录'), '退出登录')
  const held = await holdPluginWriteLease(cloud, installedId)
  let logout
  try {
    logout = captureNativeLogout(proxy, installedId, ['hold-response', 'pause-request'])
    const ui = await observeLogoutUi(page)
    let evidence
    try {
      const offset = (await readFile(executorLog, 'utf8')).length
      const recover = async () => {
        const first = await logout.wait(1, 'return a Redis busy response')
        assertRetryableLogoutResponse(first, 'plugin_write_busy')
        // Executor cannot start retrying until it receives the real busy response.
        await held.release()
        await ui.assertPending('Native logout must stay pending while the busy reply is held')
        assert.ok(await first.release(), 'The first Native busy response was not delivered')
        const retry = await logout.wait(2, 'reach the retry gate')
        await ui.assertPending('Native logout must stay pending until the retry is released', {
          finalGate: true,
        })
        assert.ok(retry.release(), 'The Native busy retry was not forwarded')
      }
      await Promise.all([recover(), confirm()])
      await control.command('waitFor', `${manageSites}[aria-busy="false"]`, {
        enabled: true,
        timeoutMs: logoutStepMs,
      })
      const attempts = nativeLogoutContention(
        (await readFile(executorLog, 'utf8')).slice(offset),
        installedId
      )
      assert.ok(
        attempts.some(fields => fields.includes('attempt=1') && fields.includes('will_retry=true')),
        'Executor must schedule a retry for the confirmed contention'
      )
      assertNativeLogoutContentionStatus(attempts)
    } finally {
      evidence = await ui.finish()
    }
    assert.deepEqual(
      evidence,
      { pending: true, error: false, interrupted: false },
      'Recoverable contention must stay pending without exposing a UI error'
    )
    await assertLoggedOutMailSource(control)
    assert.equal((await connectionFor('mail')).status, 'disconnected')
    assert.equal(await readGrantCount(), 0, 'Native logout must revoke its committed grants')
  } finally {
    logout?.stop()
    await held.release()
  }
  await control.command('click', '[data-testid="plugin-connector-source-cancel"]')
}

async function readNativeGrantCount(cloud, connectionId) {
  const [row] = await cloud.queryDatabase(
    `SELECT JSON_LENGTH(JSON_EXTRACT(json, '$.spec.localGrants')) AS grants
     FROM kinds WHERE user_id=1 AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=%s`,
    [connectionId]
  )
  return row.grants
}

async function verifyLegacyNativeOAuth({
  cloud,
  control,
  proxy,
  homePath,
  resultDir,
  installedId,
  connectionFor,
  signalAutomaticRetry,
}) {
  const startedAt = Date.now()
  const baseline = await connectionFor('native')
  assert.ok(baseline?.id, 'The existing native runtime isolation fixture must own its connection')
  const target = {
    pluginKey: 'desktop-account-auth',
    connectorSlug: 'native',
    purpose: 'managed_recovery',
    actionScope: 'managed',
    accountId: 'native@example.test',
    connectionId: baseline.id,
  }
  const auth = async (action, fields = {}) =>
    JSON.parse(
      await control.command('localConnectorAuth', 'body', {
        value: JSON.stringify({ ...target, ...fields, action }),
      })
    )
  const registrationTimeoutMs = 10_000
  const start = async (expectedStatus = 'ok') => {
    const initial = await auth('start')
    const pending = new Set(['preparing', 'waiting_browser', 'verifying'])
    const result = pending.has(initial.status)
      ? await until(
          () => auth('poll', { sessionId: initial.sessionId }),
          value => !pending.has(value.status),
          'The real Native OAuth registration did not complete',
          registrationTimeoutMs
        )
      : initial
    assert.equal(result.status, expectedStatus, JSON.stringify(result))
    if (expectedStatus === 'ok') {
      assert.equal(result.managedState, 'ready')
      assert.equal(result.accountId, target.accountId)
      assert.equal(result.connectionId, target.connectionId)
    } else {
      assert.equal(result.localAvailable, true)
      assert.equal(result.actionScope, 'managed')
      assert.equal(result.retryable, true)
    }
    return result
  }
  const snapshot = async () => {
    const [row] = await cloud.queryDatabase(
      `SELECT id, CAST(JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.credentialGeneration')) AS SIGNED) AS generation,
       JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.oauthRefresh.state')) AS refresh_state,
       JSON_CONTAINS_PATH(json, 'one', '$.spec.credentialExpiresAt') AS has_expiry
       FROM kinds WHERE user_id=1 AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=%s`,
      [baseline.id]
    )
    assert.ok(row, 'The Native OAuth connection disappeared')
    return row
  }
  const readMarkers = async name => {
    try {
      return (await readFile(join(homePath, name), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }
  const beforeMarkers = await readMarkers('native-account-authorize.jsonl')
  await writeFile(
    join(homePath, 'native-account-source.json'),
    JSON.stringify({
      account: target.accountId,
      access_token: 'synthetic-local-native-access',
      refresh_token: 'synthetic-local-native-refresh',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }),
    { mode: 0o600 }
  )
  assert.equal(
    (await auth('health', { purpose: 'local', actionScope: 'local' })).localAvailable,
    true
  )
  // A completed ordinary local login exports its credentials once. It must not
  // ask the provider for a second grant just to register this Native principal.
  // Enrollment can finish before the final login poll returns. Observe it from
  // the start of this login, before seeding the abandoned refresh below.
  await expectPluginLog(
    join(resultDir, 'executor.log'),
    `plugin auth automatic enrollment finished installed_plugin_id=${installedId} connector_slug=native ok=true`,
    start
  )
  assert.equal(
    (await readMarkers('native-account-authorize.jsonl')).length,
    beforeMarkers.length,
    'Ordinary legacy login repeated provider authorization'
  )
  const before = await snapshot()
  await seedHistoricalAccountAuth(cloud, 'native-expired', Number(before.id))
  const expired = await auth('health')
  assert.equal(expired.managedState, 'refresh_required')
  assert.equal(expired.credentialExpiresAt, 1)
  assert.equal(Number((await snapshot()).has_expiry), 0, 'A health read rewrote the historical row')
  assert.equal(
    (await auth('health', { purpose: 'local', actionScope: 'local' })).localAvailable,
    true
  )
  await cloud.queryDatabase(
    `UPDATE kinds SET json=JSON_SET(json, '$.spec.oauthRefresh', JSON_OBJECT('id', %s, 'state', 'uncertain', 'expiresAt', 1))
     WHERE id=%s AND user_id=1 AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=%s`,
    ['7'.repeat(64), before.id, baseline.id]
  )
  const uncertain = await auth('health')
  assert.equal(uncertain.managedState, 'needs_auth')
  assert.equal(uncertain.localAvailable, true)
  // The automatic retry can consume the intent before the UI polls the failed login.
  // Inspect it after commit, while the real rejection is still in transit.
  const enrollment = captureNativeExchange(
    proxy,
    ({ operation, data }) =>
      operation === 'plugin.auth.enroll' && data?.account_id === target.accountId,
    ['hold-response']
  )
  const verifyRecoveryIntent = async () => {
    // Capture starts before login, so allow the same registration window as the login poll.
    const reply = await enrollment.wait(
      1,
      'return the Native OAuth recovery rejection',
      registrationTimeoutMs
    )
    const response = reply.readHeldResponse()
    assert.equal(response.status, 409)
    assert.equal(JSON.parse(response.body).detail, 'plugin_auth_reconnect_required')
    const [row] = await cloud.queryDatabase(
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.operation')) AS operation
         FROM kinds WHERE user_id=1 AND kind='ConnectorMigration' AND namespace='plugin-auth'
         AND is_active=1 AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.expected_account_id'))=%s
         AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.connector_slug'))='native'`,
      [target.accountId]
    )
    assert.equal(
      row?.operation,
      'authorize',
      'The uncertain account did not rotate its export into a fenced recovery intent'
    )
    assert.ok(await reply.release(), 'The Native OAuth recovery rejection was not delivered')
  }
  try {
    await Promise.all([verifyRecoveryIntent(), start('error')])
  } finally {
    enrollment.stop()
  }
  // Reuse the checkpoint's retry clock signal instead of waiting for the
  // production backoff; the Rust contract verifies its 30- and 300-second bounds.
  await signalAutomaticRetry()
  await until(
    () => auth('health'),
    value => value.status === 'ok' && value.managedState === 'ready',
    'The legacy Native client did not recover through its existing registration retry'
  )
  const after = await snapshot()
  assert.ok(
    Number(after.generation) > Number(before.generation),
    'Native Authorize did not replace the failed credential generation'
  )
  assert.ok(
    after.refresh_state === null || after.refresh_state === 'null',
    'Native Authorize retained the uncertain refresh operation'
  )
  const providerMarkers = await readMarkers('native-account-authorize.jsonl')
  const hostMarkers = await readMarkers('native-account-authorize-host.jsonl')
  assert.equal(
    providerMarkers.length,
    beforeMarkers.length + 1,
    'Legacy recovery did not invoke exactly one new provider authorization'
  )
  assert.equal(hostMarkers.length, providerMarkers.length)
  const { executorPid } = JSON.parse(await control.command('getDesktopRuntimeDiagnostics', 'body'))
  assert.ok(Number.isSafeInteger(executorPid) && executorPid > 0)
  for (let index = beforeMarkers.length; index < providerMarkers.length; index += 1) {
    assert.equal(
      hostMarkers[index].executorPid,
      executorPid,
      'Authorize ran outside the actual source Executor'
    )
    assert.equal(providerMarkers[index].adapterPid, hostMarkers[index].adapterPid)
    assert.equal(providerMarkers[index].accountId, target.accountId)
    assert.ok(
      Number.isSafeInteger(providerMarkers[index].providerPid) &&
        providerMarkers[index].providerPid > 0
    )
  }
  assert.equal((await auth('health')).managedState, 'ready')
  await writeFile(
    join(resultDir, 'plugin-native-legacy-oauth.json'),
    JSON.stringify(
      {
        sourceExecutorPid: executorPid,
        accountId: target.accountId,
        legacyExpiryWithoutMetadata: true,
        localCredentialRemainedAvailable: true,
        actualProviderAuthorize: true,
        ordinaryLoginDidNotReauthorize: true,
        incompleteManagedLoginWasRetryable: true,
        generationBefore: Number(before.generation),
        generationAfter: Number(after.generation),
        durationMs: Date.now() - startedAt,
      },
      null,
      2
    )
  )
}

async function verifyContendedNativeLogout({
  cloud,
  control,
  proxy,
  installedId,
  connectionFor,
  resultDir,
}) {
  await openNativePluginDetail(control, installedId)
  const connection = await connectionFor('mail')
  assert.equal(connection?.status, 'connected')
  const readGrantCount = () => readNativeGrantCount(cloud, connection.id)
  await withLogoutConfirmation(control, resultDir, async (confirm, page) => {
    const context = {
      cloud,
      control,
      proxy,
      installedId,
      connectionFor,
      readGrantCount,
      confirm,
      page,
      executorLog: join(resultDir, 'executor.log'),
    }
    await verifyLogoutBudgetExhaustion(context)
    await verifyLogoutRecovery(context)
  })
}

async function verifyNativeLogoutAfterLeaseTimeout({
  cloud,
  control,
  proxy,
  installedId,
  connectionFor,
  mailWithDeviceGrants,
  resultDir,
}) {
  const executorLog = join(resultDir, 'executor.log')
  await openNativePluginDetail(control, installedId)
  assert.equal(await openMailSource(control, '退出登录'), '退出登录')
  const before = await mailWithDeviceGrants()
  assert.equal(before?.status, 'connected')
  assert.ok((await readNativeGrantCount(cloud, before.id)) > 0)

  await withLogoutConfirmation(control, resultDir, async (confirm, page) => {
    const offset = (await readFile(executorLog, 'utf8')).length
    const ui = await observeLogoutUi(page)
    let writes
    let logout
    let evidence
    try {
      writes = await observePausedPluginWrites(cloud, installedId)
      logout = captureNativeLogout(proxy, installedId, [
        'hold-response',
        'hold-response',
        'pause-request',
      ])
      const recover = async () => {
        for (const attempt of [1, 2]) {
          const reply = await logout.wait(attempt, 'return a Redis lease timeout')
          assertRetryableLogoutResponse(reply, 'plugin_write_lease_timeout')
          await ui.assertPending(`Native logout must stay pending while timeout ${attempt} is held`)
          assert.ok(await reply.release(), `Native lease timeout ${attempt} was not delivered`)
        }
        await writes.resumeAfterTimeouts(2)
        const third = await logout.wait(3, 'reach the retry gate')
        await ui.assertPending(
          'Native logout must stay pending until the final retry is released',
          {
            finalGate: true,
          }
        )
        assert.ok(third.release(), 'The final Native retry was not forwarded')
      }
      await Promise.all([recover(), confirm(() => writes.pause())])
      await control.command('waitFor', `${manageSites}[aria-busy="false"]`, {
        enabled: true,
        timeoutMs: 5_000,
      })
    } finally {
      logout?.stop()
      const [, state] = await Promise.all([writes?.release(), ui.finish()])
      evidence = state
    }
    assert.deepEqual(
      evidence,
      { pending: true, error: false, interrupted: false },
      'Recovering from a Redis lease timeout must stay pending without exposing a UI error'
    )
    const attempts = nativeLogoutContention(
      (await readFile(executorLog, 'utf8')).slice(offset),
      installedId
    )
    assert.deepEqual(
      attempts.map(fields =>
        fields.filter(field => /^(?:attempt|error|will_retry)=/.test(field)).sort()
      ),
      [1, 2].map(attempt => [
        `attempt=${attempt}`,
        'error=plugin_write_lease_timeout',
        'will_retry=true',
      ]),
      'The first two Native logout requests must receive retryable lease timeouts'
    )
    assertNativeLogoutContentionStatus(attempts)
  })
  await assertLoggedOutMailSource(control)
  const after = await connectionFor('mail')
  assert.equal(after?.status, 'disconnected')
  assert.equal(after.id, before.id)
  assert.equal(after.revision, before.revision + 1, 'Only one logout can commit')
  assert.equal(await readNativeGrantCount(cloud, before.id), 0)
  await control.command('click', '[data-testid="plugin-connector-source-cancel"]')
}

async function assertMailLoginComplete(control) {
  await control.command('waitFor', '[data-testid="plugin-connector-section"]', {
    text: '已连接 · git.one.example',
    timeoutMs: 5_000,
  })
  await control.command('waitFor', `${manageSites}[aria-busy="false"]`, {
    enabled: true,
    timeoutMs: 3_000,
  })
  await assertLocalLoginComplete(control)
}

async function verifyLostLogin(context) {
  const {
    control,
    installedId,
    proxy,
    connectionFor,
    signalAutomaticRetry,
    executorLog,
    health,
    clickLogin,
    enrollment,
  } = context
  await assertLoggedOutMailSource(control)
  const delivery = captureNativeExchange(proxy, mailLifecycle(installedId, 'login'), [
    'pause-request',
    'pause-request',
  ])
  try {
    const [first] = await Promise.all([
      delivery.wait(1, 'submit the local login', 5_000),
      clickLogin(),
    ])
    await assertMailLoginComplete(control)
    assert.equal((await context.localAuth('health', { purpose: 'local' })).status, 'ok')
    await expectPluginLog(
      executorLog,
      'plugin auth background login failed code=plugin_auth_backend_unavailable',
      () => assert.ok(first.cancel(), 'The lost login must not reach Backend'),
      3_000
    )
    await assertMailLoginComplete(control)
    const pending = await health()
    assert.equal(pending.localAvailable, true)
    assert.equal(pending.localSyncPending, true)
    assert.equal((await connectionFor('mail')).status, 'disconnected')
    const [retry] = await Promise.all([
      delivery.wait(2, 'retry without a second click', 5_000),
      signalAutomaticRetry(),
    ])
    await expectPluginLog(executorLog, enrollment, () =>
      assert.ok(retry.release(), 'The background login retry did not reach Backend')
    )
  } finally {
    delivery.stop()
  }
}

async function verifyReconnectAndLogout(context) {
  const {
    control,
    installedId,
    proxy,
    connectionFor,
    executorLog,
    health,
    clickLogin,
    enrollment,
    mailWithDeviceGrants,
    api,
    sourceAuth,
    localAuth,
  } = context
  const connected = await mailWithDeviceGrants()
  assert.equal(connected.status, 'connected')
  await assertMailLoginComplete(control)
  const localLogin = join(dirname(sourceAuth), 'account-auth-login-attempted')
  await rm(localLogin)
  await api(`/plugin-connections/${connected.id}`, 'DELETE', {
    expected_revision: connected.revision,
  })
  const disconnected = await health()
  assert.equal(disconnected.reasonCode, 'plugin_auth_disconnected')
  assert.equal(disconnected.localAvailable, true)
  await openNativePluginDetail(control, installedId)
  await assertLoggedOutMailSource(control)

  // Delay activation until logout has captured its cleanup generation.
  const exchanges = holdEnrollmentUntilLogout(proxy, installedId)
  try {
    const [held] = await Promise.all([
      exchanges.wait(1, 'enroll the existing local credential', 10_000),
      clickLogin(),
    ])
    assert.equal(held.readHeldResponse().status, 200)
    assert.equal((await connectionFor('mail')).status, 'connected')
    await assertMailLoginComplete(control)
    await assert.rejects(stat(localLogin), { code: 'ENOENT' }, 'Reconnect ran local login again')
    const activate = async () => {
      const request = await exchanges.wait(2, 'begin logout before local activation')
      await expectPluginLog(
        executorLog,
        enrollment,
        async () => assert.ok(await held.release(), 'The committed enrollment response was lost'),
        5_000
      )
      assert.ok(request.release(), 'The paused logout was not forwarded')
    }
    const [, result] = await Promise.all([activate(), localAuth('logout')])
    assert.equal(result.status, 'ok')
    await assert.rejects(stat(sourceAuth), { code: 'ENOENT' })
    assert.equal((await localAuth('health', { purpose: 'local' })).status, 'need_login')
    assert.equal((await connectionFor('mail')).status, 'disconnected')
  } finally {
    exchanges.stop()
  }
}

/** Extend the CI-covered password checkpoint using its real authorized host. */
export async function verifyPluginNativeAuth({
  api,
  cloud,
  control,
  proxy,
  executorHome,
  homePath,
  sourceAuth,
  installedId,
  signalAutomaticRetry,
  connectionFor,
  mailWithDeviceGrants,
  invokeLocal,
  resultDir,
  timeoutMs,
}) {
  const flags = { ...cloud.backendEnv }
  const current = (await requestPluginExecutor(control, 'executor.backend.status')).payload.result
  const stored = JSON.parse(
    await control.command('getLocalStorageItem', 'body', {
      value: 'wework.cloudConnection',
    })
  )
  const restoreProfile = async profile => {
    await control.command('setAppPreferences', 'body', {
      value: JSON.stringify({ cloudConnection: profile }),
    })
    const readyCount = control.readyCount
    await control.command('reloadMainWindow', 'body')
    await control.awaitReadyAfter(readyCount)
  }
  let fault
  const runtime = await fetch(`${cloud.backendUrl}/api/users/me/wegent-runtime-token`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  assert.ok(runtime.ok)
  const runtimeToken = (await runtime.json()).auth_token
  const executorRoute = { backend_url: proxy.url, auth_token: cloud.authToken }
  const configure = socket =>
    requestPluginExecutor(control, 'executor.backend.configure', {
      ...executorRoute,
      socket_url: socket,
      runtime_auth_token: runtimeToken,
      device_type: 'app',
    })
  const localAuth = async (action, target) =>
    JSON.parse(
      await control.command('localConnectorAuth', 'body', {
        value: JSON.stringify({
          pluginKey: 'desktop-account-auth',
          connectorSlug: 'mail',
          action,
          ...target,
        }),
      })
    )
  const grantMailLocally = async () => {
    // Match the plugin center's device login. A legacy start does not enqueue
    // local synchronization when the native write lease is busy.
    const login = await localAuth('start', { purpose: 'local_with_sync', actionScope: 'managed' })
    assert.notEqual(login.status, 'error', 'Could not start local mail login')
    await signalAutomaticRetry()
    await until(
      async () => {
        const mail = await connectionFor('mail')
        return mail && (await readNativeGrantCount(cloud, mail.id))
      },
      value => value > 0,
      'Native login did not grant its desktop key',
      timeoutMs
    )
    await rm(sourceAuth)
  }
  try {
    await cloud.stopBackend()
    fault = proxy.rejectDeviceRegistration()
    cloud.backendEnv = { ...flags, PLUGIN_LOCAL_SYNC_ENABLED: 'true' }
    await cloud.launchBackend()
    // Change the authoritative profile too: a real token renewal must keep
    // exercising the rejected registration instead of restoring a direct URL.
    await restoreProfile({ ...stored, socketBaseUrl: proxy.url, socketBaseUrlOverride: proxy.url })
    await configure(proxy.url)
    await until(
      () => fault.rejected,
      value => value > 0,
      'A real Backend rejection of device registration was not observed',
      timeoutMs
    )
    assert.equal(fault.error, null)
    const status = (await requestPluginExecutor(control, 'executor.backend.status')).payload.result
    assert.equal(status.backend_url, executorRoute.backend_url)
    assert.equal(status.connected, false, 'Plugin authorization must not mark Device registered')
    const authorization = JSON.parse(
      await control.command('configurePluginNativeAuthorization', 'body')
    )
    assert.equal(authorization.ready, true)
    assert.ok(authorization.expiresIn > 0)
    // A new key does not silently inherit credentials from a registered Device.
    // Explicit login uses the existing local login entry and Native principal.
    await grantMailLocally()
    const root = await managedRoot(executorHome, installedId)
    assert.ok(root)
    await invokeLocal(root)
    assert.equal(
      (await requestPluginExecutor(control, 'executor.backend.status')).payload.result.connected,
      false
    )
    await verifyLegacyNativeOAuth({
      cloud,
      control,
      proxy,
      homePath,
      resultDir,
      installedId,
      connectionFor,
      signalAutomaticRetry,
    })

    // The independent row-lock scenario can intentionally leave an uncertain
    // write fenced until its Redis lease expires. Exercise logout first.
    await verifyContendedNativeLogout({
      cloud,
      control,
      proxy,
      installedId,
      connectionFor,
      resultDir,
    })
    await grantMailLocally()
    await verifyNativeLogoutAfterLeaseTimeout({
      cloud,
      control,
      proxy,
      installedId,
      connectionFor,
      mailWithDeviceGrants,
      resultDir,
    })
    const recovery = {
      api,
      control,
      proxy,
      installedId,
      sourceAuth,
      connectionFor,
      mailWithDeviceGrants,
      signalAutomaticRetry,
      localAuth,
      executorLog: join(resultDir, 'executor.log'),
      health: () => localAuth('health', { purpose: 'managed_recovery', actionScope: 'managed' }),
      clickLogin: () => control.command('clickWhenEnabled', sourceAction, { timeoutMs: 3_000 }),
      enrollment: `plugin auth automatic enrollment finished installed_plugin_id=${installedId} connector_slug=mail ok=true`,
    }
    await verifyLostLogin(recovery)
    await verifyReconnectAndLogout(recovery)
    await grantMailLocally()

    // Installation uses the existing unified installer independently of both
    // the rejected registration and the managed authentication exchange.
    const slug = 'native-registration-rejected'
    const release = await cloud.publishPluginRelease({
      slug,
      version: '1.0.0',
      skills: { [slug]: slug },
    })
    const sync = async params => {
      const response = await requestPluginExecutor(control, 'executor.plugins.local_sync', {
        ...params,
        ...executorRoute,
      })
      assert.equal(response.payload.error, undefined)
      assert.equal(response.payload.result.localCompleted, true)
      return response.payload.result
    }
    const backgroundRow = await holdInstalledPluginRow(cloud, installedId)
    try {
      await signalAutomaticRetry()
      await backgroundRow.waitFor('blocked')
      const installed = await sync({ action: 'install', targetId: release.pluginId })
      const id = Number(installed.operation.plugin.metadata.labels.id)
      assert.ok(await managedRoot(executorHome, id))
      const upgrade = await cloud.publishPluginRelease({
        slug,
        version: '1.0.1',
        skills: { [slug]: `${slug} updated` },
      })
      const updated = await sync({
        action: 'update',
        targetId: id,
        payload: { releaseId: upgrade.releaseId },
      })
      assert.equal(updated.operation.plugin.spec.version, '1.0.1')
      const updatedRoot = await managedRoot(executorHome, id)
      assert.ok(updatedRoot)
      assert.equal(
        JSON.parse(await readFile(join(updatedRoot, '.codex-plugin/plugin.json'), 'utf8')).version,
        '1.0.1'
      )
      await sync({ action: 'uninstall', targetId: id })
      assert.equal(await managedRoot(executorHome, id), null)
    } finally {
      await backgroundRow.release()
    }
    assert.equal(
      (await requestPluginExecutor(control, 'executor.backend.status')).payload.result.connected,
      false
    )
    await writeFile(
      join(resultDir, 'plugin-native-registration-rejection.json'),
      JSON.stringify(
        {
          backendRejectedRegistration: fault.rejected,
          nativeAuthorization: true,
          localConversation: true,
          installed: true,
          updated: true,
          uninstalled: true,
          logout: true,
          logoutRecoveredFromRedisContention: true,
          logoutRecoveredFromRedisLeaseTimeout: true,
          lostLoginRecoveredInBackground: true,
          reconnectReusedLocalCredential: true,
          logoutClearedLateActivation: true,
          logoutBusyFeedbackPreservedGrants: true,
          deviceStatusRemainsDisconnected: true,
          backgroundAuthDoesNotBlockDifferentPlugin: true,
        },
        null,
        2
      )
    )
  } finally {
    try {
      if (fault) {
        await writeFile(
          join(resultDir, 'plugin-native-registration-fault.json'),
          JSON.stringify(
            {
              submitted: fault.submitted,
              rejected: fault.rejected,
              transportError: fault.error ? String(fault.error.message) : null,
            },
            null,
            2
          )
        )
      }
    } finally {
      await cloud.stopBackend()
      proxy.registrationFault = null
      cloud.backendEnv = flags
      await cloud.launchBackend()
      await restoreProfile(stored)
      await configure(current.socket_url || cloud.backendUrl)
    }
  }
}
