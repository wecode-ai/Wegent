import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { refreshPluginInventory } from './plugin-inventory-state.mjs'
import { createZipFixture } from './zip-fixtures.mjs'

/** A local import can declare accountAuth without being a cloud installation. */
export async function verifyLocalPluginLogin({ control, homePath, resultDir }) {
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
}
