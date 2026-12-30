import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { managedRoot } from './managed-plugin-root.mjs'
import { verifyPluginAuthDetailRefresh } from './plugin-auth-detail-refresh.mjs'
import {
  verifyConversationQrAuthorization,
  verifySdkReauthorization,
} from './plugin-conversation-auth.mjs'
import { verifyLocalPluginLogin } from './plugin-auth-local-install.mjs'
import { expectPluginLog, requestPluginExecutor, until } from './plugin-regression-fixture.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

export async function assertLocalLoginComplete(control) {
  const page = JSON.parse(await control.command('snapshot', 'body'))
  for (const id of [
    'local-connector-auth-dialog',
    'local-connector-auth-retry',
    'plugin-detail-action-error',
  ]) {
    assert.ok(!page.testIds.includes(id), `Cloud sync left ${id} on the plugin page`)
  }
  assert.ok(!page.text.includes('云端连接尚未就绪'), 'Cloud sync prompted for another login')
}

export async function verifyAccountConversationChecks({
  control,
  slug,
  homePath,
  captureScreenshot,
  waitForValue,
  uiTimeoutMs,
  ordinaryPrompt,
  authModel,
  getOrdinaryRequests,
  qrApproval,
  executorHome,
  installedId,
  resultDir,
  signalAutomaticRetry,
}) {
  await control.command('localConnectorAuth', 'body', {
    value: JSON.stringify({
      pluginKey: slug,
      connectorSlug: 'conversation-qr',
      action: 'logout',
    }),
  })
  await control.command(
    'click',
    '[data-testid="plugin-connection-manage-connector:conversation-qr"]'
  )
  await control.command('waitFor', '[data-testid="local-connector-auth-qr"]')
  const qrDetail = JSON.parse(await control.command('snapshot', 'body'))
  assert.ok(
    !qrDetail.testIds.includes('plugin-github-cli-auth-dialog'),
    'Non-GitHub connector opened GitHub login'
  )
  assert.ok(
    !qrDetail.text.includes('此插件通过对话授权 GitHub'),
    'Non-GitHub connector used GitHub authorization copy'
  )
  await captureScreenshot(control, 'plugin-auth-detail-native-qr.png', 'body')
  await control.command('click', '[data-testid="local-connector-auth-cancel"]')
  await control.command(
    'waitFor',
    '[data-testid="plugin-connection-manage-connector:conversation-qr"]:not([disabled])'
  )

  await verifyPluginAuthDetailRefresh({
    control,
    slug,
    homePath,
    captureScreenshot,
    waitForValue,
    uiTimeoutMs,
  })
  await verifyConversationQrAuthorization({
    control,
    installedId,
    slug,
    ordinaryPrompt,
    authModel,
    getOrdinaryRequests,
    qrApproval,
    captureScreenshot,
    homePath,
    waitForValue,
    executorLog: join(resultDir, 'executor.log'),
    pluginRoots: await (async () => {
      const manifest = JSON.parse(
        await readFile(join(executorHome, 'capabilities/manifest-v2.json'), 'utf8')
      )
      const item = Object.values(manifest.plugins).find(
        item => item.installed_plugin_id === installedId
      )
      assert.ok(item, 'Local installed plugin is missing')
      return [
        await managedRoot(executorHome, installedId),
        resolve(executorHome, 'capabilities', item.store_path),
      ]
    })(),
  })
  await verifyLocalPluginLogin({ control, homePath, resultDir, authModel, executorHome })
  await verifyScopedQrLogin({
    control,
    authModel,
    slug,
    homePath,
    installedId,
    captureScreenshot,
    executorLog: join(resultDir, 'executor.log'),
    signalAutomaticRetry,
  })
}

async function verifyScopedQrLogin({
  control,
  authModel,
  slug,
  homePath,
  installedId,
  captureScreenshot,
  executorLog,
  signalAutomaticRetry,
}) {
  const target = { pluginKey: slug, connectorSlug: 'scoped-qr' }
  const call = async (action, scope) =>
    JSON.parse(
      await control.command('localConnectorAuth', 'body', {
        value: JSON.stringify({
          ...target,
          action,
          // Explicit managed scope also works without the optional purpose hint.
          ...(scope === 'local' ? { purpose: 'local' } : {}),
          actionScope: scope,
        }),
      })
    )
  await call('logout', 'managed')
  const localStart = await call('start', 'local')
  assert.equal(localStart.status, 'waiting_scan')
  const localResult = await call('poll', 'local')
  assert.equal(localResult.status, 'ok', 'Explicit local QR login did not complete locally')
  assert.equal(await readFile(join(homePath, 'scoped-qr-approved'), 'utf8'), 'local')
  await assert.rejects(readFile(join(homePath, 'scoped-qr-exported')), { code: 'ENOENT' })
  const localOnly = await call('health', 'managed')
  assert.equal(
    localOnly.managedState,
    'disabled',
    'Explicit local QR login enabled managed synchronization'
  )
  assert.equal(localOnly.localAvailable, true)
  assert.notEqual(localOnly.localSyncPending, true, 'Local-only login must not queue a cloud retry')
  assert.equal((await call('health', 'local')).status, 'ok')
  const failedExport = join(homePath, 'scoped-qr-export-rejected')
  const manage = '[data-testid="plugin-connection-manage-connector:scoped-qr"]'
  const enrollment = `plugin auth automatic enrollment finished installed_plugin_id=${installedId} connector_slug=scoped-qr`
  await control.command('clickWhenEnabled', '[data-testid="plugins-button"]')
  await control.command('clickIfPresent', '[data-testid="plugin-detail-back-button"]')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="plugins-installed-strip-item-${installedId}"]`
  )
  await control.command('waitFor', manage, { enabled: true, text: '退出登录' })
  const section = await control.command('getText', '[data-testid="plugin-connector-section"]')
  assert.match(section, /已连接 · scoped-qr/)
  assert.doesNotMatch(section, /连接云端|云端尚未授权/)
  await control.command('clickWhenEnabled', manage)
  await control.command('waitFor', '[data-testid="confirmation-request-dialog"]', {
    text: '确定退出「',
  })
  await control.command('clickWhenEnabled', '[data-testid="confirmation-request-cancel"]')
  await control.command('waitFor', manage, { enabled: true, text: '退出登录' })
  assert.equal((await call('health', 'local')).status, 'ok', 'Cancel cleared the local login')
  await call('logout', 'local')
  assert.equal((await call('health', 'local')).status, 'need_login')
  await until(
    () => control.command('getText', manage),
    text => text.trim() === '登录',
    'Scoped QR login did not reflect the local logout'
  )
  const login = await control.command('waitFor', manage, { enabled: true, text: '登录' })
  assert.equal(login.trim(), '登录')
  try {
    await writeFile(failedExport, 'reject managed QR export')
    await expectPluginLog(
      executorLog,
      `${enrollment} ok=false code=plugin_auth_provider_unavailable`,
      () => control.command('clickWhenEnabled', manage),
      DEFAULT_STEP_TIMEOUT_MS
    )
    await control.command('waitFor', manage, { enabled: true, text: '退出登录' })
    await assertLocalLoginComplete(control)
    assert.equal(await readFile(join(homePath, 'scoped-qr-export-attempted'), 'utf8'), 'attempted')
    await assert.rejects(readFile(join(homePath, 'scoped-qr-exported')), { code: 'ENOENT' })
    assert.equal((await call('health', 'managed')).managedState, 'needs_auth')
    assert.equal(
      (await call('health', 'local')).status,
      'ok',
      'Managed export failure lost local QR auth'
    )
    await captureScreenshot(control, 'plugin-auth-scoped-qr-managed-export-failure.png', 'body')
    await expectPluginLog(
      executorLog,
      `${enrollment} ok=true`,
      async () => {
        await rm(failedExport)
        await signalAutomaticRetry()
      },
      DEFAULT_STEP_TIMEOUT_MS
    )
  } finally {
    await rm(failedExport, { force: true })
  }
  const managedResult = await call('health', 'managed')
  assert.equal(managedResult.status, 'ok', 'Background QR registration did not recover')
  assert.equal(managedResult.managedState, 'ready')
  assert.equal(await readFile(join(homePath, 'scoped-qr-exported'), 'utf8'), 'exported')
  await control.command('clickWhenEnabled', manage)
  await control.command('clickWhenEnabled', '[data-testid="confirmation-request-confirm"]')
  await until(
    () => control.command('getText', manage),
    text => text.trim() === '登录',
    'Device logout did not clear the plugin login',
    5_000
  )
  assert.equal((await call('health', 'local')).status, 'need_login')
  await until(
    () => call('health', 'managed'),
    health => health.reasonCode === 'plugin_auth_sync_disabled',
    'The device logout was not delivered to the cloud',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await call('logout', 'managed')
  const loggedOut = await call('health', 'managed')
  assert.equal(loggedOut.managedState, 'disabled')
  assert.notEqual(loggedOut.localSyncPending, true, 'Logout retained the failed export retry')
  await verifyLogoutDuringQrPoll(control, target, homePath, call)

  // The failed export above leaves a delayed registration until logout.
  // Start with a fresh, fully registered credential for the provider rejection.
  assert.equal((await call('start', 'managed')).status, 'waiting_scan')
  try {
    assert.equal((await call('poll', 'managed')).status, 'ok')
    const connected = await call('health', 'managed')
    assert.equal(connected.managedState, 'ready')
    assert.notEqual(connected.localSyncPending, true)
    await verifySdkReauthorization({ control, authModel, homePath, installedId, captureScreenshot })
  } finally {
    await call('logout', 'managed')
  }
}

async function verifyLogoutDuringQrPoll(control, target, homePath, call) {
  const sync = { ...target, purpose: 'local_with_sync', actionScope: 'managed' }
  const start = await requestPluginExecutor(control, 'runtime.local_connector_auth.start', sync)
  assert.equal(start.payload.result?.status, 'waiting_scan')
  const gate = join(homePath, 'scoped-qr-approved.hold')
  await writeFile(gate, 'hold')
  const logout = async () => {
    try {
      await until(
        () => readFile(gate, 'utf8'),
        state => state === 'ready',
        'QR poll did not reach verified success before logout',
        5_000
      )
      await call('logout', 'managed')
    } finally {
      await rm(gate, { force: true })
    }
  }
  // Native Runtime requests leave the renderer free to issue the concurrent logout.
  const [poll, disconnect] = await Promise.allSettled([
    requestPluginExecutor(control, 'runtime.local_connector_auth.poll', sync),
    logout(),
  ])
  if (disconnect.status === 'rejected') throw disconnect.reason
  if (poll.status === 'rejected') throw poll.reason
  assert.equal(poll.value.payload.result?.status, 'ok', 'Expected a late successful QR response')
  const health = await call('health', 'managed')
  assert.equal(health.localAvailable, false, 'Logout did not clear the local QR credential')
  assert.notEqual(health.localSyncPending, true, 'Late QR response queued another registration')
  // Read the policy again after checking the queue. A disconnected account can also be disabled.
  assert.equal((await call('health', 'managed')).reasonCode, 'plugin_auth_sync_disabled')
}
