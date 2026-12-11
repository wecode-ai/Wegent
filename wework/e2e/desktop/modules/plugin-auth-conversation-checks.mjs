import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { managedRoot } from './managed-plugin-root.mjs'
import { verifyPluginAuthDetailRefresh } from './plugin-auth-detail-refresh.mjs'
import { verifyConversationQrAuthorization } from './plugin-conversation-auth.mjs'
import { verifyLocalPluginLogin } from './plugin-auth-local-install.mjs'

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
    slug,
    ordinaryPrompt,
    authModel,
    getOrdinaryRequests,
    qrApproval,
    captureScreenshot,
    homePath,
    waitForValue,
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
  await verifyLocalPluginLogin({ control, homePath, resultDir, authModel })
  await verifyScopedQrLogin({ control, slug, homePath, installedId, captureScreenshot })
}

async function verifyScopedQrLogin({ control, slug, homePath, installedId, captureScreenshot }) {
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
  assert.equal(
    (await call('health', 'managed')).managedState,
    'disabled',
    'Explicit local QR login enabled managed synchronization'
  )
  assert.equal((await call('health', 'local')).status, 'ok')
  const failedExport = join(homePath, 'scoped-qr-export-rejected')
  const manage = '[data-testid="plugin-connection-manage-connector:scoped-qr"]'
  await control.command('clickWhenEnabled', '[data-testid="plugins-button"]')
  await control.command('clickIfPresent', '[data-testid="plugin-detail-back-button"]')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="plugins-installed-strip-item-${installedId}"]`
  )
  try {
    await writeFile(failedExport, 'reject managed QR export')
    await control.command('clickWhenEnabled', manage)
    await control.command('waitFor', '[data-testid="local-connector-auth-retry"]', {
      enabled: true,
    })
    await control.command('waitFor', '[data-testid="local-connector-auth-dialog"]', {
      text: '本机授权已完成，云端连接尚未就绪。请重试连接。',
    })
    assert.equal(await readFile(join(homePath, 'scoped-qr-export-attempted'), 'utf8'), 'attempted')
    await assert.rejects(readFile(join(homePath, 'scoped-qr-exported')), { code: 'ENOENT' })
    assert.equal(
      (await call('health', 'local')).status,
      'ok',
      'Managed export failure lost local QR auth'
    )
    await captureScreenshot(control, 'plugin-auth-scoped-qr-managed-export-failure.png', 'body')
    await rm(failedExport)
    await control.command('clickWhenEnabled', '[data-testid="local-connector-auth-retry"]')
    await control.command('waitFor', '[data-testid="local-connector-auth-dialog"]', {
      visible: false,
    })
    await control.command('waitFor', manage, { enabled: true, text: '退出登录' })
  } finally {
    await rm(failedExport, { force: true })
  }
  const managedResult = await call('health', 'managed')
  assert.equal(
    managedResult.status,
    'ok',
    'Managed QR login returned before cloud registration was ready'
  )
  assert.equal(managedResult.managedState, 'ready')
  assert.equal(await readFile(join(homePath, 'scoped-qr-exported'), 'utf8'), 'exported')
  await call('logout', 'managed')
  assert.equal((await call('health', 'managed')).managedState, 'disabled')
}
