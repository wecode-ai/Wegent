import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { signInDesktopCloud, disconnectDesktopCloud } from './desktop-cloud-login.mjs'
import { DESKTOP_CONTROL_DELIVERY_TIMEOUT_MS, DESKTOP_CONTROL_RESULT_GRACE_MS } from './shared.mjs'
import { until } from './plugin-regression-fixture.mjs'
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
  const cleared = await until(
    async () => JSON.parse(await readFile(cloudCredentialsPath, 'utf8')),
    envelope => envelope.ciphertext === null,
    'Disconnect did not clear the stored session'
  )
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
