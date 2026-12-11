import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createDesktopScenario as createWelcomeStory } from '../scenarios/stand-in-welcome.scenario.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { CLOUD_DEVICE_ID, CLOUD_MULTIMODAL_VISION_CASE } from './shared.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
} from './stand-in-instance-flows.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'

const run = promisify(execFile)
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const DINGTALK_PROVIDER_ID = '@wegent/dsh-connection-dingtalk/dingtalk'
const LOCAL_ACCOUNT_FILE = 'dingtalk-local-account.json'
const SYNCED_ACCOUNT_ID = 'fixture-org:fixture-user'
const SYNCED_ACCESS_TOKEN = 'synthetic-cross-device-dingtalk-token'
const testId = id => `[data-testid=${JSON.stringify(id)}]`

async function buildSyncedDingTalkPlugin(pluginRoot, fixturePaths) {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
  await mkdir(join(pluginRoot, 'scripts'), { recursive: true })
  await writeFile(
    join(pluginRoot, '.codex-plugin/plugin.json'),
    JSON.stringify({
      name: 'dingtalk',
      version: '1.0.0',
      description: 'Cross-device account-authenticated DingTalk E2E plugin',
      connectors: [
        {
          slug: 'dingtalk',
          authPolicy: 'optional',
          localAuth: {
            kind: 'browser_oauth',
            health: [python, 'scripts/local-auth.py', 'health'],
            start: [python, 'scripts/local-auth.py', 'login'],
            tool: { id: 'dws', source: 'bundled' },
          },
          accountAuth: {
            protocolVersion: 1,
            credentialType: 'bearer',
            adapter: 'scripts/account-auth.py',
          },
        },
      ],
    })
  )
  await writeFile(
    join(pluginRoot, 'scripts/local-auth.py'),
    `import json, os, sys
from pathlib import Path

source = Path.home() / ${JSON.stringify(LOCAL_ACCOUNT_FILE)}
action = sys.argv[1]
if action == "login":
    assert os.environ.get("WEGENT_PLUGIN_AUTH_BROKER"), "Local auth did not receive the broker"
    source.write_text(json.dumps({
        "account": ${JSON.stringify(SYNCED_ACCOUNT_ID)},
        "token": ${JSON.stringify(SYNCED_ACCESS_TOKEN)},
    }))
    print(json.dumps({"status": "ok"}))
elif action == "health":
    print(json.dumps({"status": "ok" if source.exists() else "need_login"}))
else:
    raise SystemExit(2)
`
  )
  await writeFile(
    join(pluginRoot, 'scripts/account-auth.py'),
    `import json, os, subprocess, sys
from pathlib import Path
from wegent_plugin_auth import AccountAuthAdapter

REMOTE_DWS_BINARY = ${JSON.stringify(fixturePaths.binary)}
REMOTE_ENV = {
    "WEWORK_E2E_DINGTALK_AUTH_STATE": ${JSON.stringify(fixturePaths.authStatePath)},
    "WEWORK_E2E_DINGTALK_OPERATIONS": ${JSON.stringify(fixturePaths.operationsPath)},
    "WEWORK_E2E_DINGTALK_HANDBOOK_MESSAGES": ${JSON.stringify(fixturePaths.messagesPath)},
    "WEWORK_E2E_DINGTALK_HANDBOOK_REPLY": "1",
}

def export_local():
    return json.loads((Path.home() / ${JSON.stringify(LOCAL_ACCOUNT_FILE)}).read_text())

def execute(credential, arguments):
    assert credential.get("token") == ${JSON.stringify(SYNCED_ACCESS_TOKEN)}
    account = credential["account"]
    if arguments == ["account-status"]:
        print(json.dumps({"authenticated": True, "accountId": account}))
        return 0
    env = dict(os.environ)
    env.update(REMOTE_ENV)
    completed = subprocess.run(
        [REMOTE_DWS_BINARY, *arguments, "--profile", account],
        env=env,
        capture_output=True,
        text=True,
    )
    if completed.stdout:
        sys.stdout.write(completed.stdout)
        sys.stdout.flush()
    if completed.stderr:
        sys.stderr.write(completed.stderr)
        sys.stderr.flush()
    return completed.returncode

adapter = AccountAuthAdapter(
    connector_slug="dingtalk",
    credential_type="bearer",
    export=export_local,
    account_id=lambda value: value["account"],
    execute=execute,
    allowed_commands=("account-status", "chat", "contact", "calendar"),
)
raise SystemExit(adapter.main(sys.argv[1:]))
`
  )
  await run(
    'uv',
    ['run', '--no-project', 'python', 'sdk/plugin-auth/tool.py', 'vendor', pluginRoot],
    {
      cwd: repository,
    }
  )
}

async function cloudApi(cloud, path, method = 'GET', timeoutMs) {
  const response = await fetch(`${cloud.backendUrl}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${cloud.authToken}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  assert.equal(response.ok, true, `${method} ${path} failed (${response.status}): ${text}`)
  return text ? JSON.parse(text) : null
}

export function createCloudDingTalkStory(options, remoteRpc, userId) {
  const { resultDir, uiTimeoutMs, workbenchReadyTimeoutMs } = options
  const support = createWelcomeStory({
    ...options,
    workspacePath: join(resultDir, 'cloud-executor-home'),
    request: (_control, method, params) => remoteRpc(method, params),
    userId,
  })
  return {
    prepareEnvironment: support.prepareEnvironment ?? support.prepareApp,
    handleHttp: (req, res, url) => support.handlingDingTalk && support.handleHttp(req, res, url),
    async verify(control, firstUseDevice, cloud) {
      const logTiming = (stage, startedAt) =>
        console.info(
          `[stand-in-cloud-dingtalk] ${JSON.stringify({
            stage,
            elapsedMs: Math.round(performance.now() - startedAt),
          })}`
        )
      const totalStartedAt = performance.now()
      const select = device =>
        chooseStandInExecutionDevice(control, device, uiTimeoutMs, () =>
          assertStandInAccountDevice(userId, device, uiTimeoutMs, cloud)
        )
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(CLOUD_DEVICE_ID)
      // Publish a real accountAuth + localAuth DingTalk plugin and install it on the remote
      // device without sharing any local auth state file between local and remote executors.
      const setupStartedAt = performance.now()
      const syncedPluginRoot = join(resultDir, 'dingtalk-synced-plugin')
      await buildSyncedDingTalkPlugin(syncedPluginRoot, support.dingTalkFixturePaths())
      await support.setDingTalkAuthState('expired')
      const release = await cloud.publishPluginRelease({
        slug: 'dingtalk',
        version: '1.0.0',
        packageRoot: syncedPluginRoot,
        visibility: 'public',
      })
      await cloudApi(
        cloud,
        `/plugins/marketplace/${release.pluginId}/install?device_id=${CLOUD_DEVICE_ID}`,
        'POST',
        workbenchReadyTimeoutMs
      )
      await until(
        () =>
          remoteRpc('runtime.connections.catalog', {
            providerId: DINGTALK_PROVIDER_ID,
            checkAccounts: true,
          }),
        catalog =>
          catalog.items?.find(item => item.id === DINGTALK_PROVIDER_ID)?.availability?.status ===
          'auth_required',
        'Remote cloud device DingTalk must report auth_required before local sign-in',
        workbenchReadyTimeoutMs
      )
      logTiming('publish-and-install', setupStartedAt)
      // Verify cross-device inline login preparation failure recovery and real cloud credential sync.
      const authStartedAt = performance.now()
      const gates = runtimeTransportGates(control)
      try {
        await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', testId('stand-in-primary-connections-open'))
        // Verify exiting and reopening the cloud DingTalk view while its catalog account check
        // is still in flight reuses that single query without dispatching a parallel duplicate.
        const cloudCatalogWhere = [
          { path: 'deviceId', equals: CLOUD_DEVICE_ID },
          { path: 'params.providerId', equals: DINGTALK_PROVIDER_ID },
          { path: 'params.checkAccounts', equals: true },
        ]
        await gates.arm({
          id: 'cloud-dingtalk-account-initial',
          kind: 'request',
          name: 'runtime.connections.catalog',
          where: cloudCatalogWhere,
          hold: true,
        })
        await gates.arm({
          id: 'cloud-dingtalk-account-duplicate',
          kind: 'request',
          name: 'runtime.connections.catalog',
          where: cloudCatalogWhere,
          hold: false,
        })
        await control.command('clickWhenEnabled', testId('stand-in-add-dingtalk-connection'), {
          timeoutMs: uiTimeoutMs,
        })
        await gates.wait('cloud-dingtalk-account-initial', undefined, uiTimeoutMs)
        await control.command('clickWhenEnabled', testId('stand-in-connections-back'))
        await control.command('clickWhenEnabled', testId('stand-in-add-dingtalk-connection'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', testId('stand-in-connection-account-checking'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          await gates.read('cloud-dingtalk-account-duplicate'),
          null,
          'Reopening a cloud connection while its catalog check is in flight must reuse the in-flight query'
        )
        await gates.release('cloud-dingtalk-account-initial')
        await gates.reset()
        await control.command('waitFor', testId('stand-in-dingtalk-authorization'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', testId('stand-in-dingtalk-connect'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await gates.arm({
          id: 'remote-auth-local-catalog-failure',
          kind: 'request',
          name: 'runtime.connections.catalog',
          where: [
            { path: 'params.providerId', equals: DINGTALK_PROVIDER_ID },
            { path: 'params.catalogSource', equals: 'device' },
            { path: 'params.checkAccounts', equals: false },
          ],
          rejectRequest: 'Simulated local catalog failure',
        })
        await control.command('clickWhenEnabled', testId('stand-in-dingtalk-connect'))
        await control.command('waitFor', testId('stand-in-dingtalk-prepare-error'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', testId('stand-in-dingtalk-prepare-retry'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          await control.command('getElementCount', testId('local-connector-auth-dialog')),
          '0',
          'Local catalog preparation failure must not open the login dialog'
        )
        await gates.reset()
        await control.command('clickWhenEnabled', testId('stand-in-dingtalk-prepare-retry'))
        await control.command('waitFor', testId('stand-in-dingtalk-add-scope'), {
          visible: true,
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(
          await support.dingTalkAuthState(),
          'expired',
          'Remote device auth state file must remain isolated and untouched during local sign-in'
        )
        await assert.rejects(
          access(join(resultDir, 'cloud-executor-home', LOCAL_ACCOUNT_FILE)),
          'Remote executor home must not contain the local sign-in credential file'
        )
        const connections = await cloudApi(cloud, '/plugin-connections', 'GET', uiTimeoutMs)
        const syncedGrant = connections.find(
          item =>
            item.connector_slug === 'dingtalk' &&
            item.account_id === SYNCED_ACCOUNT_ID &&
            item.status === 'connected' &&
            item.device_ids.includes(CLOUD_DEVICE_ID)
        )
        assert.ok(
          syncedGrant,
          'Remote device readiness must be backed by a real enrolled and granted cloud plugin connection'
        )
        await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'))
      } finally {
        await gates.reset()
        await support.setDingTalkAuthState('scoped-ready')
      }
      logTiming('cross-device-inline-auth', authStartedAt)
      const verifyStartedAt = performance.now()
      const readiness = await remoteRpc('runtime.connections.readiness', {
        providerId: DINGTALK_PROVIDER_ID,
        sources: [{ kind: 'group', id: 'scoped-group' }],
      })
      assert.equal(readiness.status, 'ready', 'Process remote device DingTalk must report ready')
      assert.equal(readiness.identity?.profile, SYNCED_ACCOUNT_ID)
      assert.equal(readiness.permissions?.read, 'verified')
      assert.ok(
        typeof readiness.component?.version === 'string' && readiness.component.version.length > 0,
        'Process remote device DingTalk readiness must include a valid DWS component version'
      )
      await support.verifyDingTalk(
        control,
        {
          name: CLOUD_MULTIMODAL_VISION_CASE.mainOptionId,
          modelId: CLOUD_MULTIMODAL_VISION_CASE.mainModelId,
        },
        { accountLabel: SYNCED_ACCOUNT_ID }
      )
      logTiming('verify-dingtalk-flow', verifyStartedAt)
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(firstUseDevice)
      logTiming('total', totalStartedAt)
    },
  }
}
