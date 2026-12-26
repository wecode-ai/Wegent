import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { invokeLocalHost } from './runtime-request.mjs'

export function createWorkbenchControlSettings({ uiTimeoutMs, findValue }) {
  let localControl
  // The owner asks the current task to change two settings without leaving chat.
  // Verify both independent stores and restore them in the same conversation.
  let originalDesktop
  let originalKey
  const shortcuts = () => requestExecutor(localControl, 'runtime.keybindings.get', {}, uiTimeoutMs)
  let originalRuntime
  const desktopSettings = async () =>
    JSON.parse(await localControl.command('getAppPreferences', 'body'))
  const runtimeSettings = () =>
    requestExecutor(localControl, 'runtime.settings.get', {}, uiTimeoutMs)
  let app
  let project
  async function prepare(control, resultDir) {
    localControl = control
    const root = await mkdtemp(join(resultDir, 'control-settings-'))
    project = await requestExecutor(
      control,
      'runtime.projects.upsert_local',
      {
        projectKey: 'control-settings',
        name: 'Settings fixture',
        roots: [root],
        aiSettings: { instructions: 'initial', modelSelection: { modelName: 'existing' } },
      },
      uiTimeoutMs
    )
    assert.equal(project.accepted, true)
    app = await invokeLocalHost(
      control,
      'smartApps.createDirectory',
      {
        parentPath: root,
        name: 'control-settings-app',
        displayName: 'Control settings app',
        description: 'Settings fixture',
        template: 'web',
      },
      { timeoutMs: uiTimeoutMs }
    )
  }
  const steps = [
    [
      'get_workbench_settings',
      () => ({ scope: 'keyboard' }),
      value => {
        const current = findValue(value, item => item.schema?.openSettings?.defaultKey)
        originalKey = current.settings.openSettings
        assert.ok(originalKey === null || typeof originalKey === 'string')
      },
    ],
    [
      'update_workbench_settings',
      () => ({ scope: 'keyboard', patch: { openSettings: 'Control+Alt+Shift+K' } }),
      async () => {
        const { keybindings } = await shortcuts()
        assert.equal(
          keybindings.find(item => item.command === 'openSettings')?.key,
          'Control+Alt+Shift+K'
        )
      },
    ],
    [
      'update_workbench_settings',
      () => ({ scope: 'keyboard', patch: { openSettings: originalKey } }),
      value => assert.ok(findValue(value, item => item.settings?.openSettings === originalKey)),
    ],
    ...[true, false].map(pinned => [
      'update_workbench_settings',
      () => ({ scope: 'project_sidebar', target: project.projectKey, patch: { pinned } }),
      value => assert.ok(findValue(value, item => item.settings?.pinned === pinned)),
    ]),
    [
      'get_workbench_settings',
      () => ({}),
      async value => {
        const { settings, schema } = findValue(value, item => item.settings && item.schema)
        assert.deepEqual(schema.browserLocalLinkTarget.enum, ['system', 'wework'])
        assert.equal(Object.hasOwn(settings, 'cloudConnection'), false)
        originalDesktop = settings.browserLocalLinkTarget
        assert.equal((await desktopSettings()).browserLocalLinkTarget, originalDesktop)
      },
    ],
    [
      'update_workbench_settings',
      () => ({
        patch: { browserLocalLinkTarget: originalDesktop === 'system' ? 'wework' : 'system' },
      }),
      async value => {
        const expected = originalDesktop === 'system' ? 'wework' : 'system'
        assert.ok(findValue(value, item => item.settings?.browserLocalLinkTarget === expected))
        assert.equal((await desktopSettings()).browserLocalLinkTarget, expected)
      },
    ],
    [
      'update_workbench_settings',
      () => ({ patch: { browserLocalLinkTarget: originalDesktop } }),
      async () => {
        assert.equal((await desktopSettings()).browserLocalLinkTarget, originalDesktop)
      },
    ],
    [
      'get_workbench_settings',
      () => ({ scope: 'runtime' }),
      async value => {
        originalRuntime = await runtimeSettings()
        assert.ok(
          findValue(
            value,
            item => item.maxConcurrentAgentTasks === originalRuntime.maxConcurrentAgentTasks
          )
        )
      },
    ],
    [
      'update_workbench_settings',
      () => ({
        scope: 'runtime',
        patch: { maxConcurrentAgentTasks: originalRuntime.maxConcurrentAgentTasks === 1 ? 2 : 1 },
      }),
      async () => {
        assert.deepEqual(await runtimeSettings(), {
          ...originalRuntime,
          maxConcurrentAgentTasks: originalRuntime.maxConcurrentAgentTasks === 1 ? 2 : 1,
        })
      },
    ],
    [
      'update_workbench_settings',
      () => ({
        scope: 'runtime',
        patch: { maxConcurrentAgentTasks: originalRuntime.maxConcurrentAgentTasks },
      }),
      async () => {
        assert.deepEqual(await runtimeSettings(), originalRuntime)
      },
    ],
    [
      'update_workbench_settings',
      () => ({
        scope: 'project',
        target: project.projectKey,
        patch: { instructions: 'Run focused tests' },
      }),
      value =>
        assert.ok(findValue(value, item => item.settings?.instructions === 'Run focused tests')),
    ],
    [
      'get_workbench_settings',
      () => ({ scope: 'project', target: project.projectKey }),
      value => {
        const saved = findValue(value, item => item.settings?.instructions === 'Run focused tests')
        assert.equal(saved.settings.modelSelection.modelName, 'existing')
      },
    ],
    [
      'get_workbench_settings',
      () => ({ scope: 'smart_app', target: app.id }),
      value =>
        assert.ok(findValue(value, item => item.id === app.id && item.resident === app.resident)),
    ],
    [
      'update_workbench_settings',
      () => ({ scope: 'smart_app', target: app.id, patch: { resident: !app.resident } }),
      async value => {
        assert.ok(findValue(value, item => item.id === app.id && item.resident === !app.resident))
        const apps = await invokeLocalHost(
          localControl,
          'smartApps.list',
          {},
          { timeoutMs: uiTimeoutMs }
        )
        assert.equal(apps.find(item => item.id === app.id)?.resident, !app.resident)
        await invokeLocalHost(
          localControl,
          'smartApps.delete',
          { installationId: app.id, deleteData: true },
          { timeoutMs: uiTimeoutMs }
        )
      },
    ],
  ]
  return { prepare, steps }
}
