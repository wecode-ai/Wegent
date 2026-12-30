import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitForWindowState } from './native-window-state.mjs'
import { waitForValue } from './wait.mjs'
import { refreshPluginInventory } from './plugin-inventory-state.mjs'
import { createZipFixture } from './zip-fixtures.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  selectE2EModel,
  waitForLogPattern,
} from './shared.mjs'

// Use the same pinned GitLab CLI release and archive digests as the managed connector.
const target = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
const windows = process.platform === 'win32'
const binary = windows ? 'glab.exe' : 'glab'
const archive = target.replace('-x64', '-amd64').replace('-', '_') + (windows ? '.zip' : '.tar.gz')
const sha256 = {
  'darwin-x64': 'bf97aee449ae37e31e0ce9c052dd42840487317fa6159a42bce633ebda4f7333',
  'darwin-arm64': '5cef8943f7aa73dcd619928d13ece8465a07962f1b036d74eef4f3d258d5cec3',
  'linux-x64': 'd3aa186428ce6668455e2e35184c6f60b013840d759c7ea4cf02bac68d2a1827',
  'linux-arm64': '13737967bf713574ac6c9b7316a8878c9a5920e1c1c3ccdc99772eafd274020a',
  'windows-x64': '583acbd311f249e19bed418bcac7c7a5b11cc71a6eaa9f31792a76c37a6fed64',
  'windows-arm64': 'bae80f74e2321efd6971bd58f89f8e1c7ca46256b3ba32d940059e48f824307e',
}
const glab = {
  id: 'glab',
  source: 'managed',
  version: '1.111.0',
  artifacts: {
    [target]: {
      url: `https://gitlab.com/gitlab-org/cli/-/releases/v1.111.0/downloads/glab_1.111.0_${archive}`,
      sha256: sha256[target],
      archive: windows ? 'zip' : 'tar_gz',
      binaryPath: 'bin/' + binary,
    },
  },
}

async function verifyManagedRetry(control, executorHome, executorLog) {
  const installed = join(executorHome, 'tools', glab.id, glab.version, target, binary)
  const error = '[data-testid="plugin-detail-action-error"]'
  await control.command('waitFor', error, { text: 'glab' })
  await assert.rejects(stat(installed), { code: 'ENOENT' })
  await control.command('closeMainWindowToTray', 'body')
  await waitForWindowState(control, state => !state.visible, 'Plugin details did not hide', 10_000)
  const fromOffset = (await readFile(executorLog, 'utf8')).length
  await control.command('restoreMainWindow', 'body')
  await waitForWindowState(control, state => state.visible, 'Plugin details did not return', 10_000)
  await waitForLogPattern(
    executorLog,
    /local_connector_auth\.health .*code=local_auth_tool_missing .*glab/,
    {
      fromOffset,
      timeoutMs: 10_000,
    }
  )
  await control.command('waitFor', error, { text: 'glab' })
  await assert.rejects(stat(installed), { code: 'ENOENT' })
  await control.command('clickWhenEnabled', '[data-testid="plugin-detail-load-retry"]')
  // The real release download has a 60-second Executor deadline.
  await control.command('waitFor', error, { visible: false, timeoutMs: 65_000 })
  assert.ok((await stat(installed)).size > 0)
  await control.command(
    'waitFor',
    '[data-testid="plugin-connection-manage-connector:managed-cli"]',
    { text: '退出登录', enabled: true }
  )
}

/** A local import can declare accountAuth without being a cloud installation. */
export async function verifyLocalPluginLogin({
  control,
  homePath,
  resultDir,
  authModel,
  executorHome,
}) {
  await control.command('clickWhenEnabled', '[data-testid="plugins-button"]')
  await control.command('clickIfPresent', '[data-testid="plugin-detail-back-button"]')
  const name = 'auth-local-install'
  const archivePath = join(resultDir, `${name}.zip`)
  const marker = join(homePath, 'auth-local-install.json')
  const localAuth = {
    kind: 'browser_oauth',
    health: ['node', 'scripts/login.mjs', 'health'],
    start: ['node', 'scripts/login.mjs', 'start'],
    logout: ['node', 'scripts/login.mjs', 'logout'],
    managedRecovery: { sourceDirectoryEnvironment: 'AUTH_DIR' },
  }
  await createZipFixture(archivePath, {
    '.codex-plugin/plugin.json': JSON.stringify({
      name,
      version: '1.0.0',
      description: 'Local authentication scope regression',
      author: { name: 'Wework Desktop E2E' },
      skills: './skills/',
      interface: {
        displayName: name,
        shortDescription: 'Local auth',
        longDescription: 'Verify local login without a cloud account installation.',
        developerName: 'Wework Desktop E2E',
        category: 'Developer Tools',
        capabilities: ['Skills'],
        defaultPrompt: 'Verify local plugin authentication.',
      },
      connectors: [
        {
          slug: 'managed-cli',
          displayName: 'Managed CLI',
          authPolicy: 'optional',
          localAuth: {
            kind: 'browser_oauth',
            tool: glab,
            health: ['node', 'scripts/glab.mjs'],
            start: ['node', 'scripts/glab.mjs', 'unexpected-login'],
            logout: ['node', 'scripts/glab.mjs', 'unexpected-logout'],
          },
        },
        {
          slug: 'local-only',
          displayName: 'Local login',
          authPolicy: 'optional',
          localAuth,
          accountAuth: {
            protocolVersion: 1,
            credentialType: 'oauth2',
            adapter: 'scripts/account.mjs',
            localEnvironment: { AUTH_DIR: { type: 'directory' } },
          },
        },
      ],
    }),
    'skills/local-auth/SKILL.md':
      '---\nname: local-auth\ndescription: Test local login scope.\n---\n',
    'scripts/glab.mjs': `import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
assert.equal(process.argv.length, 2)
const version = execFileSync(process.env.WEGENT_LOCAL_AUTH_TOOL, ['--version'], { encoding: 'utf8' })
assert.ok(version.includes('1.111.0'))
console.log(JSON.stringify({ status: 'ok' }))
`,
    'scripts/account.mjs':
      'throw new Error("Local login must never export a managed credential")\n',
    'scripts/login.mjs': `import { existsSync, writeFileSync, rmSync } from 'node:fs'
const marker = ${JSON.stringify(marker)}
const action = process.argv[2]
if (action === 'start') writeFileSync(marker, JSON.stringify({ context: process.env.WEGENT_PLUGIN_AUTH_CONTEXT ?? null }))
if (action === 'logout') rmSync(marker, { force: true })
console.log(JSON.stringify({ status: existsSync(marker) || action === 'logout' ? 'ok' : 'need_login' }))
`,
  })
  const bundled = JSON.parse(await control.command('getBundledPluginUpdates', 'body'))
  const marketplacePath = bundled.marketplace.path
  const preview = JSON.parse(
    await control.command('previewPluginImport', 'body', {
      value: JSON.stringify({ archivePath, marketplacePath }),
    })
  )
  assert.equal(preview.valid, true, JSON.stringify(preview.issues))
  const imported = JSON.parse(
    await control.command('importPluginPackage', 'body', {
      value: JSON.stringify({ preview, overwrite: false }),
    })
  )
  assert.equal(imported.pluginName, name)
  await refreshPluginInventory(control)
  await control.command(
    'clickWhenEnabled',
    `[data-testid="plugins-installed-strip-item-${name}@wework-personal"]`
  )
  await verifyManagedRetry(control, executorHome, join(resultDir, 'executor.log'))
  await assert.rejects(stat(marker), { code: 'ENOENT' })
  await control.command(
    'clickWhenEnabled',
    '[data-testid="plugin-connection-manage-connector:local-only"]'
  )
  await control.command(
    'waitFor',
    '[data-testid="plugin-connection-manage-connector:local-only"]',
    { text: '退出登录', enabled: true }
  )
  assert.equal(
    JSON.parse(await readFile(marker, 'utf8')).context,
    null,
    'A purely local login received a managed recovery context'
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="plugin-connection-manage-connector:local-only"]'
  )
  await control.command('clickWhenEnabled', '[data-testid="confirmation-request-confirm"]')
  const loggedOut = await control.command(
    'waitFor',
    '[data-testid="plugin-connection-manage-connector:local-only"]',
    { text: '登录', enabled: true }
  )
  assert.equal(loggedOut.trim(), '登录', 'Local logout retained the connected label')
  await assert.rejects(readFile(marker), { code: 'ENOENT' })

  // A tool's auth hint infers managed recovery before the installation scope is
  // known. The real health response must route this personal import to local auth.
  const conversation = authModel.begin('local-install-browser', 'local-only', name)
  await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
  await selectE2EModel(control)
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: conversation.prompt })
  await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
  await waitForValue(
    () => conversation.requests,
    count => count > 0,
    'Local plugin prompt did not reach the model',
    DEFAULT_STEP_TIMEOUT_MS
  )
  conversation.release()
  await waitForValue(
    () => conversation.continuations.length,
    count => count > 0,
    'Local plugin authorization did not resume the conversation',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await control.command('waitFor', 'body', { text: `${conversation.prompt} completed` })
  conversation.completed = true
  assert.equal(conversation.requests, 1, 'Local recovery replayed the original prompt')
  assert.equal(conversation.continuations.length, 1, 'Local recovery did not continue once')
  assert.equal(
    JSON.parse(await readFile(marker, 'utf8')).context,
    null,
    'Conversation recovery exported an isolated managed grant for a local installation'
  )
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.ok(!snapshot.testIds.includes('connector-auth-card'), 'Local auth card did not finish')
  await writeFile(
    join(resultDir, 'plugin-auth-local-install.json'),
    JSON.stringify({ detailLogin: true, conversationLogin: true, managedExportAttempted: false })
  )
}
