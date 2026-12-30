import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { requestExecutor } from './executor-rpc.mjs'
import { waitForBundledMarketplaceRegistration } from './plugin-flows.mjs'

const run = promisify(execFile)
const PROVIDER = '@wegent/dsh-connection-dingtalk/dingtalk'

/** Keep Wework internals real and replace only the external DingTalk CLI. */
export function createStandInDingTalkFixture({ resultDir, uiTimeoutMs, workbenchReadyTimeoutMs }) {
  const root = join(resultDir, 'dingtalk-protocol-marketplace')
  const pluginRoot = join(root, 'dingtalk')
  const binaryName = process.platform === 'win32' ? 'dws-fixture.exe' : 'dws-fixture'
  const authStatePath = join(root, 'dingtalk-auth-state')
  const operationsPath = join(root, 'dingtalk-operations')
  let binaryPath
  let codexHome
  const rpc = (control, method, params, timeout = uiTimeoutMs) =>
    requestExecutor(control, method, params, timeout)
  return {
    async prepareApp(context) {
      codexHome = context.codexHome
      const preparedBinary = process.env.WEWORK_E2E_DWS_FIXTURE_BIN
      const binary = preparedBinary ?? join(resultDir, binaryName)
      binaryPath = binary
      if (!preparedBinary) {
        await run('rustc', [
          fileURLToPath(new URL('../fixtures/connection-dingtalk-cli.rs', import.meta.url)),
          '--edition',
          '2021',
          '-o',
          binary,
        ])
      }
      await mkdir(join(root, '.agents/plugins'), { recursive: true })
      await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
      await mkdir(join(pluginRoot, 'scripts'), { recursive: true })
      await writeFile(authStatePath, 'ready')
      await writeFile(operationsPath, '')
      context.appEnvironment.DWS_BINARY_PATH = binary
      context.appEnvironment.WEWORK_E2E_DINGTALK_AUTH_STATE = authStatePath
      context.appEnvironment.WEWORK_E2E_DINGTALK_OPERATIONS = operationsPath
      await writeFile(
        join(pluginRoot, 'scripts/health.sh'),
        '#!/bin/sh\nexec "$DWS_BINARY_PATH" health\n'
      )
      await writeFile(
        join(pluginRoot, 'scripts/login.sh'),
        '#!/bin/sh\nexec "$DWS_BINARY_PATH" login\n'
      )
      await writeFile(
        join(pluginRoot, 'scripts/health.ps1'),
        '& $env:DWS_BINARY_PATH health\nexit $LASTEXITCODE\n'
      )
      await writeFile(
        join(pluginRoot, 'scripts/login.ps1'),
        '& $env:DWS_BINARY_PATH login\nexit $LASTEXITCODE\n'
      )
      await writeFile(
        join(root, '.agents/plugins/marketplace.json'),
        JSON.stringify({
          name: 'wework',
          plugins: [{ name: 'dingtalk', source: { source: 'local', path: './dingtalk' } }],
        })
      )
      await writeFile(
        join(pluginRoot, '.codex-plugin/plugin.json'),
        JSON.stringify({
          name: 'dingtalk',
          version: '1.0.0',
          description: 'Isolated DingTalk protocol fixture',
          connectors: [
            {
              slug: 'dingtalk-local',
              localAuth: {
                kind: 'browser_oauth',
                health: ['scripts/health.sh'],
                start: ['scripts/login.sh'],
                tool: { id: 'dws', source: 'bundled' },
              },
            },
          ],
        })
      )
    },
    async setAuthState(state) {
      await writeFile(authStatePath, state)
    },
    async authState() {
      return (await readFile(authStatePath, 'utf8')).trim()
    },
    async operations() {
      return (await readFile(operationsPath, 'utf8')).trim().split('\n').filter(Boolean)
    },
    paths() {
      return {
        binary: binaryPath,
        authStatePath,
        operationsPath,
      }
    },
    publish(cloud) {
      return cloud.publishPluginRelease({
        slug: 'dingtalk',
        version: '1.0.0',
        packageRoot: pluginRoot,
        visibility: 'public',
      })
    },
    async install(control, request = rpc, { desktop = true } = {}) {
      await writeFile(authStatePath, 'ready')
      if (desktop) {
        // Startup can defer the first catalog read until a plugin is needed.
        await control.command('reconcileLocalPluginCatalog', 'body', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        await waitForBundledMarketplaceRegistration(codexHome)
      }
      const added = await request(control, 'runtime.codex.app_server.request', {
        method: 'marketplace/add',
        params: { source: root },
      })
      assert.equal(added.marketplaceName, 'wework')
      await request(
        control,
        'runtime.connections.dependencies.install',
        { providerId: PROVIDER, aliases: ['dingtalk'] },
        workbenchReadyTimeoutMs
      )
      const catalog = await request(control, 'runtime.connections.catalog', {
        providerId: PROVIDER,
        catalogSource: 'device',
        checkAccounts: false,
      })
      const provider = catalog.items.find(item => item.id === PROVIDER)
      assert.equal(provider.availability.status, 'unchecked')
      assert.equal(provider.dependencies[0].status, 'ready')
    },
    // The desktop runner owns teardown of this isolated app and Codex home.
  }
}
