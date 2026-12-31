import {
  openStandInSettings,
  verifyStandInProfileBackdrop,
  verifyStandInProfileNavigation,
} from '../modules/stand-in-profile-navigation.mjs'
import { createStandInDingTalkFixture } from '../modules/stand-in-dingtalk-fixture.mjs'
import {
  seedPreviousDingTalkScope,
  verifyPrimaryDingTalkConnections,
} from '../modules/stand-in-primary-dingtalk-connections.mjs'
import { openConnectionTypePicker } from '../modules/stand-in-flows.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { fetchLocalRuntime } from '../modules/runtime-request.mjs'
import { withTimeout } from '../modules/shared.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { verifyStandInProjectConnectionNames } from '../modules/stand-in-project-connections.mjs'
import { verifyStandInConnectionCatalog } from '../modules/stand-in-connection-catalog.mjs'
import { verifyProjectFieldFocus } from '../modules/project-create-focus-indicator.mjs'
import { verifyStandInSessionSettings } from '../modules/stand-in-session-settings.mjs'
import { verifyStandInGroupMessageScope } from '../modules/stand-in-group-message-scope.mjs'
import { createLocalCollaborationProject, reloadMainWindow } from '../modules/workspace-flows.mjs'

const DINGTALK_PACKAGE = '@wegent/dsh-connection-dingtalk'
const DINGTALK = `${DINGTALK_PACKAGE}/dingtalk`
const USER = 9001
const SCENARIO_ROLE = 'dingtalk-connection-scenario'

export function createDesktopScenario(options) {
  const { uiTimeoutMs, workbenchReadyTimeoutMs } = options
  const fixture = createStandInDingTalkFixture(options)
  let authServer
  let pendingAuth
  let cloud
  let assistantOwnerToken
  async function verifyInstallAndAuthorize(control) {
    await ensureExperimentalFeaturesEnabled(control)
    await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
    await openStandInSettings(control)
    const gates = runtimeTransportGates(control)
    try {
      // Keep the independent account directory request pending while the device directory renders.
      await gates.arm({
        id: 'account-connection-directory',
        kind: 'response',
        name: 'runtime.connections.catalog',
        where: [{ path: 'params.catalogSource', equals: 'account' }],
      })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-connections-open"]')
      await openConnectionTypePicker(control)
      await gates.wait('account-connection-directory')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-add-dingtalk-connection"]')
      const install = `[data-testid="stand-in-install-dependencies-${DINGTALK}"]`
      await control.command('waitFor', install)
      await gates.release('account-connection-directory')
      await fixture.publish(cloud)
      await fixture.setAuthState('network-pending')
      await control.command('clickWhenEnabled', install)
      await control.command('waitFor', '[data-testid="stand-in-connection-installed"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="stand-in-connection-account-checking"]')
      await until(
        () => pendingAuth,
        Boolean,
        'The external account request must be pending',
        uiTimeoutMs
      )
      await fixture.setAuthState('expired')
      pendingAuth.end('{}')
      assert.ok(!(await fixture.operations()).includes('login'))
      await control.command('clickWhenEnabled', '[data-testid="stand-in-dingtalk-connect"]')
      await control.command('waitFor', '[data-testid="stand-in-dingtalk-add-scope"]')
      assert.equal(await fixture.authState(), 'ready')
      assert.ok((await fixture.operations()).includes('login'))
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-profile-close"]')
    } finally {
      pendingAuth?.end('{}')
      await gates.reset()
    }
  }
  async function invokeDesktopHost(control, capability, params) {
    const origin = await control.command('getLocationOrigin', 'body')
    const response = await fetchLocalRuntime(control, `${origin}/wework/electron-host/v1/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capability, params }),
      timeoutMs: workbenchReadyTimeoutMs,
    })
    const result = await response.json()
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.result
  }
  async function verifyInlineDependencyAndPluginEnable(control) {
    // 1. Disabled managed DingTalk dependency -> inline enable without leaving Connections.
    const localIdentity = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
    const localDeviceId = localIdentity.deviceRouteId || localIdentity.deviceId
    assert.ok(localDeviceId, 'Local executor identity must expose a deviceId')
    const token = assistantOwnerToken ?? cloud.authToken
    const pluginApi = async (path, method = 'GET', body) => {
      const response = await fetch(`${cloud.backendUrl}/api${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(workbenchReadyTimeoutMs),
      })
      const text = await response.text()
      assert.equal(response.ok, true, `${method} ${path} failed (${response.status}): ${text}`)
      return text ? JSON.parse(text) : null
    }
    const installedList = await pluginApi(
      `/plugins/installed?device_id=${encodeURIComponent(localDeviceId)}`
    )
    const installedDingTalk = installedList.items?.find(
      item => item.spec?.source?.pluginKey === 'dingtalk'
    )
    const installedDingTalkId = Number(installedDingTalk?.metadata?.labels?.id)
    assert.ok(
      Number.isSafeInteger(installedDingTalkId) && installedDingTalkId > 0,
      'Installed DingTalk dependency must exist before disabling it'
    )
    let dependencyDisabled = false
    try {
      await pluginApi(
        `/plugins/installed/${installedDingTalkId}?device_id=${encodeURIComponent(localDeviceId)}`,
        'PUT',
        { enabled: false }
      )
      dependencyDisabled = true
      await until(
        () =>
          requestExecutor(
            control,
            'runtime.connections.catalog',
            { providerId: DINGTALK },
            uiTimeoutMs
          ),
        catalog =>
          catalog.items.find(item => item.id === DINGTALK)?.availability.status ===
          'dependency_disabled',
        'Disabling the DingTalk managed plugin must surface dependency_disabled',
        workbenchReadyTimeoutMs
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
      await openStandInSettings(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-connections-open"]')
      await openConnectionTypePicker(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-add-dingtalk-connection"]')
      const enableDeps = `[data-testid="stand-in-enable-dependencies-${DINGTALK}"]`
      await control.command('waitFor', enableDeps, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', enableDeps)
      await control.command('waitFor', '[data-testid="stand-in-dingtalk-add-scope"]', {
        visible: true,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      dependencyDisabled = false
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-profile-close"]')
    } finally {
      if (dependencyDisabled) {
        await pluginApi(
          `/plugins/installed/${installedDingTalkId}?device_id=${encodeURIComponent(localDeviceId)}`,
          'PUT',
          { enabled: true }
        ).catch(() => undefined)
      }
    }

    // 2. Disabled local connection plugin -> inline hot-enable without reloading or losing drafts.
    let pluginDisabled = false
    try {
      const readyCountBeforeDisable = control.readyCount
      await invokeDesktopHost(control, 'runtime.setCoreDshPluginEnabled', {
        name: DINGTALK_PACKAGE,
        enabled: false,
      })
      pluginDisabled = true
      await control.command('restartCoreDsh', 'body')
      await withTimeout(
        control.awaitReadyAfter(readyCountBeforeDisable),
        workbenchReadyTimeoutMs,
        'Disabling the DingTalk connection plugin did not reconnect the workbench'
      )
      await control.command('waitFor', '[data-testid="personal-stand-in-button"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      const disabledPluginCatalog = await requestExecutor(
        control,
        'runtime.connections.catalog',
        { providerId: DINGTALK },
        uiTimeoutMs
      )
      assert.equal(
        disabledPluginCatalog.items.find(item => item.id === DINGTALK)?.availability.status,
        'plugin_disabled',
        'Disabling the local DingTalk connection plugin must surface plugin_disabled'
      )
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
      await openStandInSettings(control)
      const draftPreferences = '保留未保存草稿-启用本地连接插件'
      await control.command('fill', '[data-testid="stand-in-preferences"]', {
        value: draftPreferences,
      })
      const readyCountBeforeEnable = control.readyCount
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-connections-open"]')
      await openConnectionTypePicker(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-add-dingtalk-connection"]')
      const enablePlugin = `[data-testid="stand-in-enable-plugin-${DINGTALK}"]`
      await control.command('waitFor', enablePlugin, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', enablePlugin)
      await control.command('waitFor', '[data-testid="stand-in-dingtalk-add-scope"]', {
        visible: true,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      pluginDisabled = false
      assert.equal(
        control.readyCount,
        readyCountBeforeEnable,
        'Enabling a local connection plugin inline must not reload the desktop window'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-connections-back"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-back-to-settings"]')
      await control.command('waitFor', '[data-testid="stand-in-preferences"]', {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        await control.command('getValue', '[data-testid="stand-in-preferences"]'),
        draftPreferences,
        'Unsaved assistant settings draft must survive inline connection plugin enablement'
      )
      await control.command('fill', '[data-testid="stand-in-preferences"]', { value: '' })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-profile-close"]')
    } finally {
      if (pluginDisabled) {
        await invokeDesktopHost(control, 'runtime.setCoreDshPluginEnabled', {
          name: DINGTALK_PACKAGE,
          enabled: true,
        }).catch(() => undefined)
      }
    }
  }
  return {
    setCloudEnvironment(value, token) {
      cloud = value
      assistantOwnerToken = token
    },
    async prepareApp(context) {
      await fixture.prepareApp(context)
      authServer = createServer((_request, response) => {
        pendingAuth = response
      })
      authServer.listen(0, '127.0.0.1')
      await once(authServer, 'listening')
      context.appEnvironment.WEWORK_E2E_DINGTALK_AUTH_ENDPOINT = `127.0.0.1:${authServer.address().port}`
    },
    async cleanup() {
      authServer?.closeAllConnections()
      if (authServer) await new Promise(resolve => authServer.close(resolve))
    },
    async verify(control) {
      const initial = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER },
        uiTimeoutMs
      )
      try {
        // Startup model reconciliation can start and restart the shared Codex server.
        await control.command('ensureLocalModelCatalogReady', 'body', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        const catalog = await requestExecutor(
          control,
          'runtime.connections.catalog',
          {},
          uiTimeoutMs
        )
        const provider = catalog.items.find(item => item.id === DINGTALK)
        assert.ok(provider, 'The real Wework plugin registry must expose the DingTalk provider')
        assert.deepEqual(provider.resourceKinds, ['group', 'direct'])
        assert.equal(provider.dependencies[0].source.pluginId, 'dingtalk@wework')
        await seedPreviousDingTalkScope(control, USER, initial, uiTimeoutMs)
        await verifyInstallAndAuthorize(control)
        // Startup sync also restarts Codex. Both local markets and the installed
        // dependency must survive that boundary, rather than exist only in memory.
        const restarted = await requestExecutor(
          control,
          'runtime.codex.app_server.restart',
          {},
          uiTimeoutMs
        )
        assert.equal(restarted.restarted, true, 'The persistence check must restart real Codex')
        const persistedMarkets = await requestExecutor(
          control,
          'runtime.codex.app_server.request',
          { method: 'plugin/list', params: { cwds: null, marketplaceKinds: ['local'] } },
          uiTimeoutMs
        )
        for (const name of ['wework', 'wework-personal']) {
          assert.ok(
            persistedMarkets.marketplaces.some(market => market.name === name),
            `Codex restart lost the registered ${name} marketplace`
          )
        }
        const persistedCatalog = await requestExecutor(
          control,
          'runtime.connections.catalog',
          {},
          uiTimeoutMs
        )
        assert.equal(
          persistedCatalog.items.find(item => item.id === DINGTALK)?.availability.status,
          'ready',
          'Codex restart lost the installed DingTalk dependency'
        )
        await verifyInlineDependencyAndPluginEnable(control)
        await ensureExperimentalFeaturesEnabled(control)
        await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
        const projectName = '本次接收的项目'
        const secondProjectName = '另一个接收项目'
        for (const name of [projectName, secondProjectName]) {
          await createLocalCollaborationProject(
            control,
            '[data-workspace-tab-content][aria-hidden="false"]',
            name
          )
        }
        const projects = await requestExecutor(control, 'projects.list', {}, uiTimeoutMs)
        const project = projects.find(row => row.name === projectName)
        const secondProject = projects.find(row => row.name === secondProjectName)
        assert.ok(project && secondProject, 'The source editor needs two real projects')
        await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        await control.command('waitFor', '[data-testid="stand-in-overview"]')
        await verifyPrimaryDingTalkConnections(control, USER, fixture, {
          ...options,
          cloud,
          assistantOwnerToken,
          project,
          secondProject,
        })
        const afterConnections = await requestExecutor(
          control,
          'runtime.stand_in.personal.get',
          { userId: USER },
          uiTimeoutMs
        )
        const currentDingTalk = afterConnections.primary.connections.find(
          row => row.providerId === DINGTALK && row.kind === 'group'
        )
        assert.ok(currentDingTalk, 'The authenticated fixture must expose its DingTalk profile')
        const source = {
          id: 'connection-migration-fixture',
          profile: currentDingTalk.profile,
          name: '迁移连接',
          kind: 'group',
          policy: { automatic: false, askBeforeAct: true },
        }
        const primary = {
          ...initial.primary,
          enabled: false,
          prompt: '',
          preferences: '',
          dingtalk: [source],
        }
        delete primary.connections
        const saved = await requestExecutor(
          control,
          'runtime.stand_in.personal.save',
          {
            userId: USER,
            settings: { ...initial, version: afterConnections.version, primary },
          },
          uiTimeoutMs
        )
        assert.equal(saved.primary.dingtalk, undefined)
        assert.equal(saved.primary.connections[0].providerId, DINGTALK)
        assert.deepEqual(saved.primary.connections[0].policy, { ...source.policy, immediate: true })
        const loaded = await requestExecutor(
          control,
          'runtime.stand_in.personal.get',
          { userId: USER },
          uiTimeoutMs
        )
        assert.deepEqual(loaded.primary.connections, saved.primary.connections)
        await reloadMainWindow(control, 'The assistant should read the migrated connection')
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        await control.command('waitFor', '[data-testid="stand-in-overview"]')
        await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
        await verifyProjectFieldFocus(control, 'stand-in-primary-open', {
          previousButtonId: 'stand-in-create-role',
          nextButtonPattern: [
            /^stand-in-primary-open-details$/,
            /^stand-in-teams-open$/,
            /^stand-in-sidebar-create-team$/,
            // Account and Plugins are neighbors in the window footer, outside the sidebar.
            {
              from: '[data-testid="workbench-status-bar"] [data-testid="plugins-button"]',
              key: 'Shift+Tab',
              pattern: /^settings-button$/,
            },
            /^plugins-button$/,
          ],
        })
        await verifyStandInProfileNavigation(control, options.captureScreenshot)
        await verifyStandInProfileBackdrop(control)
        await openStandInSettings(control)
        await verifyProjectFieldFocus(control, 'stand-in-preferences', {
          includeParent: true,
          nextButtonPattern: [/^stand-in-group-visibility$/, /^stand-in-primary-connections-open$/],
        })
        await control.command(
          'clickWhenEnabled',
          '[data-testid="stand-in-primary-connections-open"]'
        )
        await control.command('waitFor', '[data-testid="stand-in-connection-settings"]')
        await verifyStandInConnectionCatalog(control, uiTimeoutMs, options.captureScreenshot)
        await control.command('click', '[data-testid="stand-in-primary-cancel"]')
        const current = await requestExecutor(
          control,
          'runtime.stand_in.personal.get',
          { userId: USER },
          uiTimeoutMs
        )
        await requestExecutor(
          control,
          'runtime.stand_in.personal.save',
          {
            userId: USER,
            settings: {
              ...current,
              primary: { ...current.primary, connections: [] },
              roles: [
                ...current.roles,
                {
                  id: SCENARIO_ROLE,
                  name: '钉钉连接测试角色',
                  enabled: false,
                  prompt: '',
                  tags: [],
                  executionDeviceId: current.executionDeviceId,
                  version: 0,
                  collaboration: {
                    enabled: false,
                    allProjects: false,
                    projects: [],
                    excludedProjects: [],
                    tags: [],
                  },
                  connections: current.primary.connections,
                },
              ],
            },
          },
          uiTimeoutMs
        )
        await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
        await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        await control.command(
          'clickWhenEnabled',
          `[data-testid="stand-in-overview-role-${SCENARIO_ROLE}"]`
        )
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', '[data-testid="stand-in-connections-open"]')
        await openConnectionTypePicker(control)
        await control.command(
          'clickWhenEnabled',
          '[data-testid="stand-in-add-dingtalk-connection"]'
        )
        await verifyStandInSessionSettings(control, uiTimeoutMs, SCENARIO_ROLE)
        await verifyStandInGroupMessageScope(control, uiTimeoutMs, SCENARIO_ROLE)
        await control.command('clickWhenEnabled', '[data-testid="stand-in-cancel"]')
        await verifyStandInProjectConnectionNames(control, uiTimeoutMs)
      } finally {
        const current = await requestExecutor(
          control,
          'runtime.stand_in.personal.get',
          { userId: USER },
          uiTimeoutMs
        )
        await requestExecutor(
          control,
          'runtime.stand_in.personal.save',
          { userId: USER, settings: { ...initial, version: current.version } },
          uiTimeoutMs
        )
      }
    },
  }
}
