import { createHarnessPackage } from './harness-app-fixture.mjs'
import { CLOUD_PUBLIC_MODEL_NAME } from './shared.mjs'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { invokeLocalHost } from './runtime-request.mjs'

export function createWorkbenchControlSettings({ uiTimeoutMs, findValue, request }) {
  const lifecycle = { scope: 'app_lifecycle', target: 'dsh-control-lifecycle' }
  let archivePath
  let originalExperimental
  let modelKey
  const experimental = enabled =>
    localControl.command('setAppPreferences', 'body', {
      value: JSON.stringify({ experimentalFeaturesEnabled: enabled }),
    })
  const installed = async () =>
    (await invokeLocalHost(localControl, 'smartApps.list', {}, { timeoutMs: uiTimeoutMs })).find(
      item => item.id === lifecycle.target
    )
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
    originalExperimental = (await desktopSettings()).experimentalFeaturesEnabled
    archivePath = await createHarnessPackage(resultDir, lifecycle.target, '0.2.0-rc.2')
    if (!originalExperimental) await experimental(true)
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
  const phrase = { scope: 'quick_phrase', target: 'owner-service-e2e' }
  const group = { ...phrase, target: 'owner-group-e2e' }
  const plan = { mode: 'plan', content: 'Plan the release' }
  const run = { mode: 'normal', content: 'Run checks' }
  const preferences = () => request('/api/v1/wework-notifications/preferences')
  let originalNotifications
  const steps = [
    [
      'update_workbench_settings',
      () => ({
        ...phrase,
        patch: { title: 'Release checks', content: 'Run the release checks', mode: 'plan' },
      }),
      async () => {
        const stored = (await desktopSettings()).quickPhrases.find(
          item => item.id === phrase.target
        )
        assert.equal(stored.mode, 'plan')
      },
    ],
    [
      'get_workbench_settings',
      () => phrase,
      value =>
        assert.ok(findValue(value, item => item.settings?.content === 'Run the release checks')),
    ],
    [
      'update_workbench_settings',
      () => ({ ...phrase, patch: { remove: true } }),
      async () =>
        assert.ok(!(await desktopSettings()).quickPhrases.some(item => item.id === phrase.target)),
    ],
    ...[
      [plan, run],
      [run, plan],
    ].map(steps => [
      'update_workbench_settings',
      () => ({ ...group, patch: { title: 'Release workflow', steps } }),
      async value => {
        assert.deepEqual(
          findValue(value, item => item.settings?.id === group.target).settings.steps,
          steps
        )
        assert.deepEqual(
          (await desktopSettings()).quickPhrases.find(item => item.id === group.target).steps,
          steps
        )
      },
    ]),
    [
      'update_workbench_settings',
      () => ({ ...group, patch: { remove: true } }),
      async () =>
        assert.ok(!(await desktopSettings()).quickPhrases.some(item => item.id === group.target)),
    ],
    [
      'get_workbench_settings',
      () => ({ scope: 'notifications' }),
      async value => {
        originalNotifications = await preferences()
        const im = await request('/api/runtime-work/im-notifications')
        const result = findValue(value, item => item.schema?.['tasks.system'])
        assert.equal(result.settings['tasks.im'], im.global.enabled)
        assert.equal(result.settings['tasks.system'], originalNotifications.tasks.system)
        assert.equal(result.schema['general.in_app'].marksUnreadReadOnDisable, true)
        assert.equal(Object.hasOwn(result.schema, 'general.system'), false)
      },
    ],
    ...[false, true].map(restore => [
      'update_workbench_settings',
      () => ({
        scope: 'notifications',
        patch: {
          'tasks.system': restore
            ? originalNotifications.tasks.system
            : !originalNotifications.tasks.system,
        },
      }),
      async () => {
        const stored = await preferences()
        assert.deepEqual(stored, {
          ...originalNotifications,
          tasks: {
            ...originalNotifications.tasks,
            system: restore
              ? originalNotifications.tasks.system
              : !originalNotifications.tasks.system,
          },
        })
      },
    ]),
    [
      'get_workbench_settings',
      () => ({ scope: 'app_package', target: app.id }),
      value => {
        const result = findValue(value, item => item.settings?.id === app.id)
        assert.equal(result.settings.verification, null)
        assert.equal(result.settings.version, app.manifest.version)
        assert.equal(Object.hasOwn(result.settings, 'packagePath'), false)
      },
    ],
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
    [
      'get_workbench_settings',
      () => ({ scope: lifecycle.scope }),
      value => {
        const options = findValue(value, item => Array.isArray(item.settings?.models)).settings
          .models
        modelKey = options.find(option =>
          option.key.endsWith(':' + encodeURIComponent(CLOUD_PUBLIC_MODEL_NAME))
        )?.key
        assert.ok(modelKey, 'Expected the seeded public model in the Smart app model catalog')
      },
    ],
    [
      'update_workbench_settings',
      () => ({ ...lifecycle, patch: { action: 'install', archivePath } }),
      async value => {
        assert.ok(
          findValue(
            value,
            item => item.settings?.id === lifecycle.target && item.settings.source === 'managed'
          )
        )
        assert.equal((await installed()).state, 'installed')
      },
    ],
    [
      'update_workbench_settings',
      () => ({ scope: 'smart_app', target: lifecycle.target, patch: { modelKey } }),
      async () => assert.equal((await installed()).modelKey, modelKey),
    ],
    ...[
      ['start', 'running'],
      ['stop', 'installed'],
    ].map(([action, state]) => [
      'update_workbench_settings',
      () => ({ ...lifecycle, patch: { action } }),
      async value => {
        assert.ok(findValue(value, item => item.settings?.state === state))
        assert.equal((await installed()).state, state)
      },
    ]),
  ]
  const removalStage = steps.length
  for (const approve of [false, true]) {
    steps.push([
      'update_workbench_settings',
      () => ({ ...lifecycle, patch: { action: 'uninstall' } }),
      async value => {
        if (!approve) {
          assert.ok(findValue(value, item => item.settings?.cancelled === true))
          assert.equal((await installed()).state, 'installed')
        } else {
          assert.ok(findValue(value, item => item.settings?.installed === false))
          assert.equal(await installed(), undefined)
          if (!originalExperimental) await experimental(false)
        }
      },
    ])
  }
  async function respondToRemoval(approve) {
    const button = approve
      ? 'smart-app-control-remove-confirm'
      : 'smart-app-control-remove-confirm-cancel-button'
    const selector = '[data-testid="' + button + '"]'
    await localControl.command('waitFor', selector, { enabled: true, timeoutMs: uiTimeoutMs })
    await localControl.command('click', selector)
  }
  return { prepare, steps, removalStage, respondToRemoval }
}
