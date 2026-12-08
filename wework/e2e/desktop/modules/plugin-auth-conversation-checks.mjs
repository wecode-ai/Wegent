import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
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
  await verifyLocalPluginLogin({ control, homePath, resultDir })
}
