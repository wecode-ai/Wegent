import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { signInDesktopCloud, disconnectDesktopCloud } from './desktop-cloud-login.mjs'
import { DESKTOP_CONTROL_DELIVERY_TIMEOUT_MS, DESKTOP_CONTROL_RESULT_GRACE_MS } from './shared.mjs'
import { pluginApi, testId, until } from './plugin-regression-fixture.mjs'
import { withNativePluginDecision } from './native-plugin-approval.mjs'
import { invokeLocalHost } from './runtime-request.mjs'

export async function verifyRealCloudCredentials({
  control,
  cloud,
  proxy,
  electronUserDataDirectory,
  restartDesktopApp,
  resultDir,
}) {
  const signIn = async () => {
    assert.equal(proxy.jsonRule, null)
    let publicKey
    proxy.jsonRule = {
      matches: entry => entry.method === 'POST' && entry.path === '/api/auth/wework/sessions',
      select: request => {
        publicKey = request.device_public_key
        return null
      },
    }
    try {
      const user = await signInDesktopCloud(control, cloud, { backendUrl: proxy.url })
      assert.ok(publicKey?.x && publicKey?.y, 'Sign-in must submit a device public key')
      return { user, publicKey }
    } finally {
      proxy.jsonRule = null
    }
  }
  const { user, publicKey } = await signIn()
  const cloudCredentialsPath = join(
    electronUserDataDirectory,
    'protected-credentials',
    'cloud-credentials.json'
  )
  const cloudCredentials = JSON.parse(await readFile(cloudCredentialsPath, 'utf8'))
  assert.equal(cloudCredentials.version, 3, 'Real cloud credentials must use OS-protected storage')
  assert.ok(!('privateKey' in cloudCredentials) && !('refreshToken' in cloudCredentials))
  const refreshes = () =>
    proxy.requests.filter(
      request =>
        request.method === 'POST' &&
        request.path === '/api/auth/wework/refresh' &&
        request.status === 200 &&
        request.responseCompleted
    )
  const beforeRestart = refreshes().length
  await restartDesktopApp()
  await until(
    refreshes,
    requests => requests.length > beforeRestart,
    'Restart did not refresh credentials against the real Backend'
  )
  await until(
    () =>
      Promise.resolve(
        proxy.requests.filter(
          request =>
            request.method === 'GET' &&
            request.path === '/api/users/me' &&
            request.status === 200 &&
            request.responseCompleted
        )
      ),
    requests => requests.some(request => request.receivedAt >= refreshes().at(-1).receivedAt),
    'The refreshed token did not authenticate a real user request'
  )
  await control.command('waitFor', '[data-testid="desktop-sidebar-account"]', {
    text: user.user_name,
    visible: true,
  })
  await writeFile(
    join(resultDir, 'real-cloud-credentials-result.json'),
    JSON.stringify(
      {
        credentialVersion: 3,
        userId: user.id,
        restarted: true,
        requests: proxy.requests.filter(
          request => request.path === '/api/auth/wework/refresh' || request.path === '/api/users/me'
        ),
      },
      null,
      2
    )
  )
  await disconnectDesktopCloud(control)
  const cleared = JSON.parse(await readFile(cloudCredentialsPath, 'utf8'))
  assert.equal(cleared.version, 3)
  assert.equal(cleared.ciphertext, null, 'Logout must leave an empty marker')
  const next = await signIn()
  assert.equal(next.user.id, user.id)
  assert.ok(
    next.publicKey.x === publicKey.x && next.publicKey.y === publicKey.y,
    'Signing back in to the same cloud must preserve the device identity'
  )
  await disconnectDesktopCloud(control)
}

export async function verifyBotImpersonation(control, cloud, owner) {
  assert.equal(owner.role, 'user', 'A regular account must be able to create its own bot')
  const click = selector => control.command('clickWhenEnabled', selector, { visible: true })
  const wait = (id, text) => control.command('waitFor', testId(id), { visible: true, text })
  const name = `e2ebot-${randomUUID().slice(0, 8)}`
  await control.command('navigate', 'body', { value: '/' })
  await wait('desktop-sidebar-account', owner.user_name)
  await click(testId('settings-button'))
  await click(testId('impersonation-menu-button'))
  await wait('bot-account-name')
  await wait('bot-account-owner', owner.user_name)
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        '[data-testid^="bot-owner-"], [data-testid="impersonation-search"]'
      )
    ),
    0,
    'A regular account must not be offered owner selection or user search'
  )
  await control.command('fill', testId('bot-account-name'), { value: name })
  await click(testId('bot-account-create'))
  await wait('impersonation-created', name)

  const { items } = await pluginApi(cloud, '/users/impersonation-targets')
  assert.equal(items.length, 1, 'A fresh owner must only see its own bot')
  const [bot] = items
  assert.equal(bot.user_name, name)
  assert.equal(bot.auth_source, 'bot')
  assert.equal(bot.owner_id, owner.id)
  await click(`${testId('impersonation-created')} ${testId(`impersonate-user-${bot.id}`)}`)
  const banner = await wait('impersonation-banner', name)
  assert.ok(banner.includes(owner.user_name), 'The return account must remain visible')
  await wait('desktop-sidebar-account', name)

  // A local task can still resolve a device folder under the temporary identity.
  await click(testId('project-work-button'))
  await click(testId('add-local-project-option'))
  await control.command('waitFor', testId('confirm-device-folder-picker-button') + ':enabled', {
    visible: true,
  })
  await click(testId('cancel-device-folder-picker-button'))
  await control.command('waitFor', testId('device-folder-path-input'), { visible: false })

  // An unavailable Wegent entry opens the connection dialog instead of the embedded tab.
  await click(testId('workspace-tab-add'))
  await click(testId('workspace-tab-add-agent'))
  await wait('app-iframe-wegent')
  await control.command(
    'waitFor',
    `${testId('app-iframe-wegent')}[data-embedded-browser-label^="app-wegent-temporary:"]:not([data-src])`,
    { visible: true }
  )
  const tabId = await control.command('getAttribute', testId('app-iframe-wegent'), {
    value: 'data-workspace-tab-id',
  })
  assert.ok(tabId, 'The embedded Wegent view must belong to an open workspace tab')
  await click(testId(`workspace-tab-close-${tabId}`))
  await wait('desktop-sidebar-account', name)
  await click(testId('impersonation-exit'))
  await control.command('waitFor', testId('impersonation-banner'), { visible: false })
  await wait('desktop-sidebar-account', owner.user_name)
}

export async function verifyNativePluginAdmission({
  control,
  electronUserDataDirectory,
  resultDir,
}) {
  // Exercise the public HTTP caller as well as the management UI; it cannot bypass native consent.
  const pluginRoot = join(resultDir, 'native-approval-plugin')
  await mkdir(pluginRoot, { recursive: true })
  await writeFile(
    join(pluginRoot, 'package.json'),
    JSON.stringify({
      name: 'dsh-security-approval',
      version: '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    })
  )
  await writeFile(join(pluginRoot, 'cordis.patch.yml'), '[]\n')
  const profilePath = join(
    electronUserDataDirectory,
    'dsh-core',
    'profiles',
    'wework-core',
    'package.json'
  )
  const profileBefore = await readFile(profilePath, 'utf8')
  // Consent has a 12 s deadline. Both pnpm and the subsequent profile validation
  // have their own 120 s host deadline; let the host report their actual outcome.
  const packageTransaction = {
    timeoutMs:
      DESKTOP_CONTROL_DELIVERY_TIMEOUT_MS + 12_000 + 2 * 120_000 + DESKTOP_CONTROL_RESULT_GRACE_MS,
  }
  const install = () =>
    invokeLocalHost(
      control,
      'runtime.installCoreDshPlugin',
      { spec: `file:${pluginRoot}` },
      packageTransaction
    )
  await assert.rejects(withNativePluginDecision(control, install, { allow: false }), /cancelled/)
  assert.equal(await readFile(profilePath, 'utf8'), profileBefore)
  const plugins = await withNativePluginDecision(control, install)
  assert.ok(plugins.some(plugin => plugin.name === 'dsh-security-approval' && plugin.enabled))
  const installedProfile = await readFile(profilePath, 'utf8')
  const update = () =>
    invokeLocalHost(
      control,
      'runtime.updateCoreDshPlugin',
      { name: 'dsh-security-approval' },
      packageTransaction
    )
  await assert.rejects(withNativePluginDecision(control, update, { allow: false }), /cancelled/)
  assert.equal(await readFile(profilePath, 'utf8'), installedProfile)
  const updated = await withNativePluginDecision(control, update)
  assert.ok(updated.some(plugin => plugin.name === 'dsh-security-approval' && plugin.enabled))
  await invokeLocalHost(
    control,
    'runtime.uninstallCoreDshPlugin',
    { name: 'dsh-security-approval' },
    packageTransaction
  )

  const develop = () =>
    invokeLocalHost(
      control,
      'pluginDevelopment.start',
      { sourceRoot: pluginRoot },
      { timeoutMs: 60_000 }
    )
  await assert.rejects(withNativePluginDecision(control, develop, { allow: false }), /cancelled/)
  assert.deepEqual(await invokeLocalHost(control, 'pluginDevelopment.list'), [])
  try {
    const session = await withNativePluginDecision(control, develop)
    assert.ok(session.electronPid > 0)
    await until(
      () => invokeLocalHost(control, 'pluginDevelopment.list'),
      sessions =>
        sessions.some(
          item => item.id === session.id && item.status === 'ready' && item.coreDshPid > 0
        ),
      'Native-approved development source did not start its real Core runtime',
      60_000
    )
  } finally {
    await invokeLocalHost(control, 'pluginDevelopment.stop', undefined, { timeoutMs: 60_000 })
  }
  const [stopped] = await invokeLocalHost(control, 'pluginDevelopment.list')
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.electronPid, null)
}
