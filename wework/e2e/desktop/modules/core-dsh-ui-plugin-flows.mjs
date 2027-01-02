import { openSidebarTools, withSidebarTools } from './sidebar-tools.mjs'
import { ACTIVE_WORKSPACE, selectDesktopView } from './workbench-navigation.mjs'
import { waitForSnapshot as waitForProcessExplorer } from './process-explorer-observation.mjs'
import { fetchLocalRuntime } from './runtime-request.mjs'
import { withNativePluginDecision } from './native-plugin-approval.mjs'
import assert from 'node:assert/strict'
import { createZipFixture } from './zip-fixtures.mjs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_STEP_TIMEOUT_MS,
  WORKBENCH_READY_TIMEOUT_MS,
  pathExists,
  withTimeout,
} from './shared.mjs'
import {
  verifySitesAccessConfiguration,
  ensureExperimentalFeaturesDisabled,
  ensureExperimentalFeaturesEnabled,
} from './preferences-automation-flows.mjs'

const ROOT_SELECTOR = '[data-testid="wework-dsh-root"]'
const DESKTOP_HOST_INVOKE_PATH = '/wework/electron-host/v1/invoke'
const TELEMETRY_RECOVERY_PLUGIN_ID = 'wework-e2e-internal-telemetry'
const TELEMETRY_RECOVERY_PLUGIN_PACKAGE = '@wegent/dsh-e2e-internal-telemetry'
const UI_PLUGINS = [
  {
    name: '@wegent/dsh-conversation-export',
    directory: 'wework-conversation-export',
    slot: 'wework.shell.overlay',
    contributions: ['conversation-export.dialog'],
    navigation: null,
    route: null,
    testId: null,
  },
  {
    name: '@wegent/dsh-ui-core-apps',
    directory: 'wework-ui-core-apps',
    slot: 'wework.app',
    contributions: ['wework', 'todo', 'wegent'],
    navigation: null,
    route: null,
    testId: null,
  },
  {
    name: '@wegent/dsh-ui-core-settings',
    directory: 'wework-ui-core-settings',
    slot: 'wework.settings.page',
    contributions: [
      'general',
      'appearance',
      'context',
      'model-settings',
      'proxy',
      'keyboard-shortcuts',
      'quick-phrases',
      'runtimes',
      'about',
      'appshots',
      'execution-environments',
      'harnesses',
      'hooks',
      'archived-conversations',
    ],
    navigation: null,
    route: '/settings/appearance',
    testId: 'appearance-settings-page',
  },
  {
    name: '@wegent/dsh-ui-git',
    directory: 'wework-ui-git',
    slot: 'wework.settings.page',
    contributions: ['git-hosting', 'worktrees'],
    navigation: null,
    route: '/settings/git-hosting',
    testId: 'git-hosting-settings-page',
  },
  {
    name: '@wegent/dsh-ui-outputs',
    directory: 'wework-ui-outputs',
    slot: 'wework.conversation.summary',
    contributions: ['outputs-summary'],
    navigation: null,
    route: null,
    testId: null,
  },
  {
    name: '@wegent/dsh-ui-plugin-center',
    settingsId: 'plugins',
    directory: 'wework-ui-plugin-center',
    slot: 'wework.route',
    contributions: ['plugin-center.catalog', 'plugin-center.create', 'plugin-center.management'],
    navigation: { id: 'plugin-center.navigation', testId: 'plugins-button' },
    route: '/plugins',
    testId: 'plugins-workspace',
  },
  {
    name: '@wegent/dsh-ui-applications',
    directory: 'wework-ui-applications',
    slot: 'wework.route',
    contributions: ['applications.sites'],
    navigation: { id: 'applications.navigation', testId: 'sites-button', overflow: true },
    route: '/sites',
    testId: 'sites-workspace',
  },
  {
    name: '@wegent/dsh-ui-automations',
    directory: 'wework-ui-automations',
    slot: 'wework.route',
    contributions: ['automations.root'],
    navigation: { id: 'automations.navigation', testId: 'automation-button', view: 'assistant' },
    route: '/automations',
    testId: 'create-automation-button',
  },
  {
    name: '@wegent/dsh-ui-cloud-work',
    settingsId: 'connections',
    directory: 'wework-ui-cloud-work',
    slot: 'wework.route',
    contributions: ['cloud-work.root'],
    navigation: {
      id: 'cloud-work.navigation',
      testId: 'sidebar-cloud-connection-button',
      overflow: true,
    },
    route: '/cloud-work',
    testId: 'cloud-work-page',
  },
]
const DEMO_PLUGIN = {
  name: '@wegent/dsh-wework-extension-demo',
  directory: fileURLToPath(
    new URL(
      '../../../dsh/plugin-developer/codex-plugin/skills/develop-wework-plugin/assets/ui-extension-demo',
      import.meta.url
    )
  ),
  contributions: {
    'wework.action': ['dsh-extension-demo.open'],
    'wework.app': ['dsh-extension-demo'],
    'wework.task.status': ['dsh-extension-demo.task-status'],
    'wework.conversation.summary': ['dsh-extension-demo.summary-section'],
    'wework.board.card.status': ['dsh-extension-demo.board-card-status'],
    'wework.workspace.menu.section': ['demo-workspace-menu'],
    'wework.plugins.action': ['dsh-extension-demo.create'],
    'wework.project.create.section': ['dsh-extension-demo.project-create'],
    'wework.project.work.section': ['dsh-extension-demo.project-work'],
    'wework.route': ['dsh-extension-demo.route'],
    'wework.runtime-profile.workspace-policy': ['dsh_extension_demo'],
    'wework.sidebar.navigation': ['dsh-extension-demo.navigation'],
    'wework.settings.page': ['dsh-extension-demo.settings'],
    'wework.workspace.tab': ['dsh-extension-demo.workspace'],
    'wework.workspace.sidebar.tab': ['dsh-extension-demo.inspector'],
    'wework.statusbar.tools': ['dsh-extension-demo.tool'],
    'wework.statusbar.item': ['dsh-extension-demo.status'],
    'wework.shell.before': ['dsh-extension-demo.before'],
    'wework.shell.after': ['dsh-extension-demo.after'],
    'wework.shell.overlay': ['dsh-extension-demo.overlay'],
  },
}

export async function verifyCoreDshUiPluginComposition({
  control,
  initialRendererLocation,
  pluginsRoot,
  restartDesktopApp,
  resultDir,
  runtimeRoot,
}) {
  const pluginSources = await resolveCoreUiPluginSources(runtimeRoot, pluginsRoot)
  let rendererOrigin = new URL(initialRendererLocation).origin
  const installedContributions = new Map()

  await waitForSlotState(control, slots =>
    UI_PLUGINS.every(plugin =>
      plugin.contributions.every(contribution => !slots[plugin.slot]?.includes(contribution))
    )
  )
  await control.command('openProcessExplorer', 'body')
  try {
    const explorer = await waitForProcessExplorer(
      control,
      snapshot => snapshot.testIds.includes('standalone-route-unavailable'),
      'A profile without the process explorer plugin must explain the missing standalone route',
      DEFAULT_STEP_TIMEOUT_MS
    )
    assert.equal(explorer.testIds.includes('process-explorer-window'), false)
  } finally {
    await control.command('closeProcessExplorerWindow', 'body')
  }
  await ensureExperimentalFeaturesEnabled(control)
  for (const plugin of UI_PLUGINS) {
    await assertFeatureAbsent(control, plugin)
  }

  for (const plugin of UI_PLUGINS) {
    const before = await readSlots(control)
    for (const contribution of plugin.contributions) {
      assert.equal(
        before[plugin.slot]?.includes(contribution),
        false,
        `${plugin.name} contributed ${contribution} before it was installed`
      )
    }
    if (plugin.settingsId) {
      assert.ok(!before['wework.settings.page']?.includes(plugin.settingsId))
    }
    if (plugin.navigation) {
      assert.equal(
        before['wework.sidebar.navigation']?.includes(plugin.navigation.id),
        false,
        `${plugin.name} contributed sidebar navigation before it was installed`
      )
    }

    const plugins = await invokeCoreDshPluginCapability(
      control,
      rendererOrigin,
      'runtime.installCoreDshPlugin',
      {
        spec: `file:${pluginSources.get(plugin.name)}`,
      }
    )
    const installed = plugins.find(item => item.name === plugin.name)
    assert.ok(
      installed,
      `${plugin.name} was absent from the Core DSH plugin inventory after install`
    )
    assert.equal(installed.enabled, true, `${plugin.name} was not enabled after install`)

    await restartDesktopApp()
    rendererOrigin = await control.command('getLocationOrigin', 'body')
    await dismissCodexHomeInitializer(control)
    installedContributions.set(plugin.slot, [
      ...(installedContributions.get(plugin.slot) ?? []),
      ...plugin.contributions,
    ])
    if (plugin.settingsId) {
      installedContributions.set('wework.settings.page', [
        ...(installedContributions.get('wework.settings.page') ?? []),
        plugin.settingsId,
      ])
    }
    if (plugin.navigation) {
      installedContributions.set('wework.sidebar.navigation', [
        ...(installedContributions.get('wework.sidebar.navigation') ?? []),
        plugin.navigation.id,
      ])
    }

    await waitForSlotState(control, slots =>
      [...installedContributions].every(([slot, contributions]) =>
        contributions.every(contribution => slots[slot]?.includes(contribution))
      )
    )
    await assertInstalledFeatureVisible(control, plugin)
    if (plugin.name === '@wegent/dsh-ui-core-settings') {
      await verifyAnimatedAvatarImport(control, resultDir)
      await assertInstalledFeatureVisible(control, {
        route: '/settings/browser',
        testId: 'browser-settings-page',
      })
    }
    if (plugin.route === '/plugins' || plugin.route === '/sites') {
      await assertAssistantOpensFromSidebar(control, plugin)
    }
    if (plugin.name === '@wegent/dsh-ui-applications') {
      await verifySitesAccessConfiguration(control)
    }
    if (plugin.name === '@wegent/dsh-ui-automations') {
      await control.command('clickWhenEnabled', '[data-testid="create-automation-button"]')
      await control.command('waitFor', '[data-testid="automation-name-input"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      for (const testId of ['automation-detail-close', 'automation-discard']) {
        await control.command('clickWhenEnabled', `[data-testid="${testId}"]`, {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
      }
      assert.equal(
        (await readSlots(control))['wework.sidebar.navigation']?.includes('automations.navigation'),
        true
      )
    }
    if (plugin.settingsId) {
      await assertInstalledFeatureVisible(control, {
        route: `/settings/${plugin.settingsId}`,
        testId:
          plugin.settingsId === 'plugins'
            ? 'plugin-settings-page'
            : 'connections-device-settings-page',
      })
    }
    if (plugin.name === '@wegent/dsh-conversation-export') {
      await verifyConversationExportOutsideWorkspace(control, resultDir)
    }
  }

  rendererOrigin = await verifyInternalTelemetryRecovery({
    control,
    rendererOrigin,
    restartDesktopApp,
    resultDir,
  })

  for (const plugin of UI_PLUGINS.filter(
    candidate =>
      candidate.name === '@wegent/dsh-ui-applications' ||
      candidate.name === '@wegent/dsh-ui-cloud-work'
  )) {
    rendererOrigin = await setPluginEnabledAndRestart(
      control,
      rendererOrigin,
      restartDesktopApp,
      plugin,
      false
    )
    await waitForSlotState(
      control,
      slots =>
        !slots[plugin.slot]?.some(contribution => plugin.contributions.includes(contribution)) &&
        !slots['wework.sidebar.navigation']?.includes(plugin.navigation.id) &&
        (!plugin.settingsId || !slots['wework.settings.page']?.includes(plugin.settingsId))
    )
    await assertFeatureAbsent(control, plugin)

    rendererOrigin = await setPluginEnabledAndRestart(
      control,
      rendererOrigin,
      restartDesktopApp,
      plugin,
      true
    )
    await waitForSlotState(
      control,
      slots =>
        plugin.contributions.every(contribution => slots[plugin.slot]?.includes(contribution)) &&
        slots['wework.sidebar.navigation']?.includes(plugin.navigation.id) &&
        (!plugin.settingsId || slots['wework.settings.page']?.includes(plugin.settingsId))
    )
    await assertInstalledFeatureVisible(control, plugin)
  }

  rendererOrigin = await installDemoPlugin({
    control,
    pluginSource: pluginSources.get(DEMO_PLUGIN.name),
    rendererOrigin,
    restartDesktopApp,
  })
  await assertDemoPluginVisible(control)

  rendererOrigin = await setPluginEnabledAndRestart(
    control,
    rendererOrigin,
    restartDesktopApp,
    DEMO_PLUGIN,
    false
  )
  await assertDemoPluginAbsent(control)

  rendererOrigin = await setPluginEnabledAndRestart(
    control,
    rendererOrigin,
    restartDesktopApp,
    DEMO_PLUGIN,
    true
  )
  await assertDemoPluginVisible(control)

  const afterUninstall = await invokeCoreDshPluginCapability(
    control,
    rendererOrigin,
    'runtime.uninstallCoreDshPlugin',
    { name: DEMO_PLUGIN.name }
  )
  assert.equal(
    afterUninstall.some(item => item.name === DEMO_PLUGIN.name),
    false,
    `${DEMO_PLUGIN.name} remained in the Core DSH inventory after uninstall`
  )
  await restartDesktopApp()
  await dismissCodexHomeInitializer(control)
  rendererOrigin = await control.command('getLocationOrigin', 'body')
  await assertDemoPluginAbsent(control)

  const inventory = await readCoreDshPlugins(control, rendererOrigin)
  for (const plugin of UI_PLUGINS) {
    const installed = inventory.find(item => item.name === plugin.name)
    assert.ok(installed, `${plugin.name} was missing from the final Core DSH plugin inventory`)
    assert.equal(installed.enabled, true, `${plugin.name} was disabled in the final inventory`)
  }
  await control.command('navigate', 'body', { value: '/' })
  await ensureExperimentalFeaturesDisabled(control)
}

async function verifyConversationExportOutsideWorkspace(control, resultDir) {
  const sourceDirectory = join(resultDir, 'conversation-export-source')
  const sourcePath = join(sourceDirectory, 'outside-workspace.txt')
  const imagePath = join(sourceDirectory, 'outside-workspace.png')
  const exportedPath = join(resultDir, 'conversation-export-e2e.zip')
  const content = 'conversation-owned asset outside the workspace\n'
  const imageBase64 = 'iVBORw0KGgoBAgME'
  const imageBytes = Buffer.from(imageBase64, 'base64')
  await mkdir(sourceDirectory, { recursive: true })
  await writeFile(sourcePath, content, 'utf8')
  await writeFile(imagePath, imageBytes)

  const openFixture = () =>
    control.command('openConversationExportFixture', 'body', {
      value: JSON.stringify({
        assetPath: sourcePath,
        fileSize: Buffer.byteLength(content),
        filename: 'outside-workspace.txt',
        imagePath,
        imageSize: imageBytes.byteLength,
      }),
    })

  await openConversationExportDialog(control, openFixture)
  await control.command('waitFor', '[data-testid="conversation-export-content-attachments"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command(
      'getAttribute',
      '[data-testid="conversation-export-content-attachments"]',
      { value: 'disabled' }
    ),
    '',
    'The outside-workspace conversation attachment was not available for export'
  )
  await control.command('click', '[data-testid="conversation-export-content-attachments"]')
  await control.command('clickWhenEnabled', '[data-testid="conversation-export-confirm"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="conversation-export-completed-path"]', {
    // Completion follows a background filesystem job, including fsync and ZIP creation.
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getText', '[data-testid="conversation-export-completed-path"]'),
    exportedPath,
    'The conversation export completed at an unexpected path'
  )

  const archive = readStoredZipEntries(await readFile(exportedPath))
  const attachment = archive.get('attachments/outside-workspace.txt')
  assert.ok(attachment, 'The exported ZIP omitted the outside-workspace conversation attachment')
  assert.equal(
    attachment.toString('utf8'),
    content,
    'The exported outside-workspace attachment content changed'
  )
  await control.command('click', '[data-testid="conversation-export-confirm"]')
  await control.command('waitFor', '[data-testid="conversation-export-dialog"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await openConversationExportDialog(control, openFixture)
  await control.command('click', '[data-testid="conversation-export-format-html"]')
  await control.command('click', '[data-testid="conversation-export-content-attachments"]')
  await control.command('clickWhenEnabled', '[data-testid="conversation-export-confirm"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="conversation-export-completed-path"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getText', '[data-testid="conversation-export-completed-path"]'),
    exportedPath,
    'The HTML conversation export completed at an unexpected path'
  )

  const htmlArchive = readStoredZipEntries(await readFile(exportedPath))
  const htmlDocument = [...htmlArchive].find(([name]) => name.endsWith('.html'))?.[1]
  assert.ok(htmlDocument, 'The exported ZIP omitted the HTML conversation document')
  assert.match(
    htmlDocument.toString('utf8'),
    new RegExp(`data:image/png;base64,${imageBase64}`),
    'The HTML export did not inline the outside-workspace conversation image'
  )
  const htmlAttachment = htmlArchive.get('attachments/outside-workspace.txt')
  assert.ok(
    htmlAttachment,
    'The HTML export ZIP omitted the outside-workspace conversation attachment'
  )
  assert.equal(
    htmlAttachment.toString('utf8'),
    content,
    'The HTML export changed the outside-workspace attachment content'
  )
}

async function openConversationExportDialog(control, openFixture) {
  const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
  while (Date.now() < deadline) {
    await openFixture()
    try {
      await control.command('waitFor', '[data-testid="conversation-export-dialog"]', {
        timeoutMs: Math.max(1, Math.min(1_000, deadline - Date.now())),
      })
      return
    } catch {
      // The overlay contribution has not imported its module yet; reopen once
      // the lazily loaded dialog attaches its window event listener.
    }
  }
  assert.fail('The conversation export dialog did not open')
}

function readStoredZipEntries(archive) {
  const endOffset = archive.byteLength - 22
  assert.ok(endOffset >= 0, 'The exported ZIP is missing its end record')
  assert.equal(
    archive.readUInt32LE(endOffset),
    0x06054b50,
    'The exported ZIP end record is invalid'
  )
  const entryCount = archive.readUInt16LE(endOffset + 10)
  let offset = archive.readUInt32LE(endOffset + 16)
  const entries = new Map()

  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(
      archive.readUInt32LE(offset),
      0x02014b50,
      'The exported ZIP central directory is invalid'
    )
    assert.equal(
      archive.readUInt16LE(offset + 10),
      0,
      'The exported ZIP unexpectedly compressed an entry'
    )
    const size = archive.readUInt32LE(offset + 24)
    const nameLength = archive.readUInt16LE(offset + 28)
    const extraLength = archive.readUInt16LE(offset + 30)
    const commentLength = archive.readUInt16LE(offset + 32)
    const localOffset = archive.readUInt32LE(offset + 42)
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')

    assert.equal(
      archive.readUInt32LE(localOffset),
      0x04034b50,
      `The exported ZIP local header is invalid: ${name}`
    )
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength
    entries.set(name, archive.subarray(dataOffset, dataOffset + size))
    offset += 46 + nameLength + extraLength + commentLength
  }

  return entries
}

async function installDemoPlugin({ control, pluginSource, rendererOrigin, restartDesktopApp }) {
  assert.ok(pluginSource, `${DEMO_PLUGIN.name} source is unavailable`)
  await assertDemoPluginAbsent(control)
  const plugins = await invokeCoreDshPluginCapability(
    control,
    rendererOrigin,
    'runtime.installCoreDshPlugin',
    { spec: `file:${pluginSource}` }
  )
  const installed = plugins.find(item => item.name === DEMO_PLUGIN.name)
  assert.ok(installed, `${DEMO_PLUGIN.name} was absent after install`)
  assert.equal(installed.enabled, true, `${DEMO_PLUGIN.name} was disabled after install`)
  await restartDesktopApp()
  await dismissCodexHomeInitializer(control)
  return control.command('getLocationOrigin', 'body')
}

async function verifyInternalTelemetryRecovery({
  control,
  rendererOrigin,
  restartDesktopApp,
  resultDir,
}) {
  const pluginRoot = await createDelayedTelemetrySinkPlugin(resultDir)
  const installed = await invokeCoreDshPluginCapability(
    control,
    rendererOrigin,
    'runtime.installCoreDshPlugin',
    { spec: `file:${pluginRoot}` }
  )
  assert.ok(
    installed.some(plugin => plugin.name === TELEMETRY_RECOVERY_PLUGIN_PACKAGE && plugin.enabled),
    'The delayed internal telemetry E2E plugin was not enabled after install'
  )

  for (const session of ['initial restart', 'second restart']) {
    const telemetryRequestCount = control.telemetryRequestCount()
    await restartDesktopApp()
    await dismissCodexHomeInitializer(control)
    rendererOrigin = await control.command('getLocationOrigin', 'body')
    await control.awaitTelemetryEventAfter(
      'app_startup_attempted',
      telemetryRequestCount,
      WORKBENCH_READY_TIMEOUT_MS
    )
    await control.awaitTelemetryEventAfter(
      'app_startup_succeeded',
      telemetryRequestCount,
      WORKBENCH_READY_TIMEOUT_MS
    )
    await assertTelemetryRecoveryForSession(control, session)
  }
  return rendererOrigin
}

async function assertTelemetryRecoveryForSession(control, session) {
  const recovered = await waitForTelemetryReceiver(
    control,
    status =>
      status.readyDelayMs !== null &&
      status.facts.filter(fact => fact.name === 'app_startup_attempted').length === 1 &&
      status.facts.filter(fact => fact.name === 'app_startup_succeeded').length === 1
  )
  assert.ok(
    typeof recovered.clientMountedAt === 'number' &&
      typeof recovered.registeredAt === 'number' &&
      recovered.clientMountedAt < recovered.registeredAt,
    `The telemetry client mounted after its backend registered; plugin_not_found recovery was not exercised after ${session}`
  )
  assert.ok(
    typeof recovered.readyDelayMs === 'number' && recovered.readyDelayMs >= 100,
    `The telemetry client did not retry its delayed backend registration after ${session}`
  )
  const startupFacts = recovered.facts.filter(fact => String(fact.name).startsWith('app_startup_'))
  assert.equal(
    startupFacts.length,
    2,
    `Delayed telemetry registration duplicated startup events after ${session}`
  )

  const previousPluginCenterEvents = recovered.facts.filter(
    fact => fact.name === 'plugin_center_opened'
  ).length
  await control.command('navigate', 'body', { value: '/' })
  await control.command('navigate', 'body', { value: '/plugins' })
  await control.command('waitFor', '[data-testid="plugins-workspace"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const received = await waitForTelemetryReceiver(
    control,
    status =>
      status.facts.filter(fact => fact.name === 'plugin_center_opened').length ===
      previousPluginCenterEvents + 1
  )
  const pluginCenterFacts = received.facts.filter(fact => fact.name === 'plugin_center_opened')
  assert.equal(
    pluginCenterFacts.length,
    previousPluginCenterEvents + 1,
    `Delayed telemetry registration duplicated the post-recovery event after ${session}`
  )
}

async function waitForTelemetryReceiver(control, predicate) {
  const startedAt = Date.now()
  let status = { facts: [], readyDelayMs: null }
  let lastError = null
  while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
    try {
      status = await invokePluginBackend(control, TELEMETRY_RECOVERY_PLUGIN_ID, 'status')
      lastError = null
      if (Array.isArray(status.facts) && predicate(status)) return status
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  assert.fail(
    `Delayed telemetry sink did not receive the expected facts: ${JSON.stringify(status)}${lastError ? ` (last error: ${lastError})` : ''}`
  )
}

async function invokePluginBackend(control, plugin, method, params = {}) {
  const value = await control.command('invokeDshPluginBackend', 'body', {
    value: JSON.stringify({ method, params, plugin }),
  })
  return value ? JSON.parse(value) : null
}

async function createDelayedTelemetrySinkPlugin(resultDir) {
  const pluginRoot = join(resultDir, 'delayed-internal-telemetry')
  await mkdir(pluginRoot, { recursive: true })
  await writeFile(
    join(pluginRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: TELEMETRY_RECOVERY_PLUGIN_PACKAGE,
        displayName: 'Wework E2E internal telemetry',
        description: 'Delayed telemetry sink fixture for desktop recovery coverage.',
        version: '1.0.0',
        private: true,
        type: 'module',
        main: 'index.js',
        exports: {
          '.': './index.js',
          './client': './client.js',
          './package.json': './package.json',
        },
        dsh: {
          bundle: { patch: './cordis.patch.yml' },
          client: {
            inject: ['@deepseek-ai/dsh-client-ui-renderer', '@wegent/dsh-app-wework'],
            platform: 'web',
          },
        },
        files: ['client.js', 'cordis.patch.yml', 'index.js'],
        peerDependencies: {
          '@deepseek-ai/cordis': '~4.0.4',
          '@deepseek-ai/dsh-client-ui-renderer': '0.2.0-rc.2',
        },
      },
      null,
      2
    )}\n`
  )
  await writeFile(
    join(pluginRoot, 'cordis.patch.yml'),
    `- insert:\n    - id: ${TELEMETRY_RECOVERY_PLUGIN_ID}\n      name: '${TELEMETRY_RECOVERY_PLUGIN_PACKAGE}'\n`
  )
  await writeFile(
    join(pluginRoot, 'index.js'),
    `export const name = '${TELEMETRY_RECOVERY_PLUGIN_ID}'\nexport const inject = ['weworkPluginRuntime']\n\nexport function apply(ctx) {\n  const facts = []\n  const startedAt = Date.now()\n  let registeredAt = null\n  let clientMountedAt = null\n  let readyDelayMs = null\n  const timer = setTimeout(() => {\n    registeredAt = Date.now()\n    ctx.weworkPluginRuntime.register(ctx, {\n      id: '${TELEMETRY_RECOVERY_PLUGIN_ID}',\n      methods: {\n        ready: () => ({ enabled: true }),\n        accept: ({ envelope }) => {\n          facts.push(envelope)\n          return { accepted: facts.length }\n        },\n        clientState: ({ readyDelayMs: delay, clientMountedAt: mountedAt }) => {\n          readyDelayMs = delay\n          clientMountedAt = mountedAt\n          return { accepted: true }\n        },\n        status: () => ({ facts, readyDelayMs, clientMountedAt, registeredAt, startedAt }),\n      },\n    })\n  }, 10_000)\n  ctx.effect(() => () => clearTimeout(timer), '${TELEMETRY_RECOVERY_PLUGIN_ID}: delayed backend')\n}\n`
  )
  await writeFile(
    join(pluginRoot, 'client.js'),
    `window.__ModuleLoader__.load({\n  id: '${TELEMETRY_RECOVERY_PLUGIN_PACKAGE}',\n  factory: () => ({\n    inject: ['wework'],\n    apply(ctx) {\n      const backend = ctx.wework.backend.scope('${TELEMETRY_RECOVERY_PLUGIN_ID}')\n      ctx.effect(() => {\n        const clientMountedAt = Date.now()\n        let unregister = () => {}\n        void backend.request('ready', {}).then(ready => {\n          if (!ready?.enabled) return\n          const readyDelayMs = Date.now() - clientMountedAt\n          unregister = ctx.wework.telemetry.sinks.register(ctx, {\n            id: '${TELEMETRY_RECOVERY_PLUGIN_ID}',\n            protocol: 'telemetry-sink/v1',\n            accept: envelope => backend.request('accept', { envelope }),\n          })\n          void backend.request('clientState', { readyDelayMs, clientMountedAt })\n        })\n        return () => unregister()\n      }, '${TELEMETRY_RECOVERY_PLUGIN_ID}: register sink')\n    },\n  }),\n})\n`
  )
  return pluginRoot
}

const demoStatusTool = '[data-testid="dsh-extension-demo-tool"]'
const demoStatusItem = '[data-testid="dsh-extension-demo-status"]'
const statusBar = '[data-testid="workbench-status-bar"]'

async function assertDemoPluginVisible(control) {
  await waitForSlotState(control, slots =>
    Object.entries(DEMO_PLUGIN.contributions).every(([slot, ids]) =>
      ids.every(id => slots[slot]?.includes(id))
    )
  )
  await control.command('waitFor', `[data-testid="workbench-status-tools"] ${demoStatusTool}`, {
    visible: true,
    timeoutMs: 5000,
  })
  const item = `${statusBar} ${demoStatusItem}`
  await control.command('clickWhenEnabled', item, { timeoutMs: 3000 })
  await control.command('waitFor', item, { text: 'DSH 1', timeoutMs: 3000 })
  assert.equal(Number(await control.command('getElementCount', demoStatusItem)), 1)
  await control.command('waitFor', '[data-testid="dsh-extension-demo-overlay"]')
  assert.equal(
    Number(
      await control.command('getElementCount', '[data-testid="dsh-extension-demo-shell-before"]')
    ),
    1,
    'Demo shell-before component was not mounted'
  )
  assert.equal(
    Number(
      await control.command('getElementCount', '[data-testid="dsh-extension-demo-shell-after"]')
    ),
    1,
    'Demo shell-after component was not mounted'
  )

  await openSidebarTools(control)
  await control.command('clickWhenEnabled', '[data-testid="dsh-extension-demo-navigation"]')
  await control.command('waitFor', '[data-testid="dsh-extension-demo-route"]')
  await control.command('click', '[data-testid="dsh-extension-demo-open-settings"]')
  await control.command('waitFor', '[data-testid="dsh-extension-demo-settings"]')

  await control.command('navigate', 'body', { value: '/app/dsh-extension-demo' })
  await control.command('waitFor', '[data-testid="dsh-extension-demo-app"]')

  await control.command('navigate', 'body', { value: '/' })
  await control.command('click', '[data-testid="workspace-tab-add"]')
  await control.command(
    'click',
    '[data-testid="workspace-tab-add-dsh-dsh-extension-demo.workspace"]'
  )
  await control.command('waitFor', '[data-testid="dsh-extension-demo-workspace-tab"]')
}

async function assertDemoPluginAbsent(control) {
  await waitForSlotState(control, slots =>
    Object.entries(DEMO_PLUGIN.contributions).every(([slot, ids]) =>
      ids.every(id => !slots[slot]?.includes(id))
    )
  )
  await control.command('waitFor', `${statusBar} [data-testid="wework-notifications-button"]`, {
    visible: true,
    timeoutMs: 5000,
  })
  for (const selector of [
    demoStatusTool,
    demoStatusItem,
    '[data-testid="dsh-extension-demo-navigation"]',
    '[data-testid="dsh-extension-demo-overlay"]',
    '[data-testid="dsh-extension-demo-route"]',
    '[data-testid="dsh-extension-demo-settings"]',
    '[data-testid="dsh-extension-demo-app"]',
    '[data-testid="dsh-extension-demo-workspace-tab"]',
  ]) {
    assert.equal(
      Number(await control.command('getElementCount', selector)),
      0,
      `${selector} remained mounted after the Demo plugin was removed`
    )
  }
  await control.command('navigate', 'body', { value: '/' })
}

async function checkSidebarEntry(control, plugin, installed) {
  const { navigation } = plugin
  if (!navigation) return
  const options = { visible: true, timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
  // The empty profile also lacks the app that supplies the sidebar.
  const slots = await readSlots(control)
  const hasSidebar = slots['wework.app']?.includes('wework')
  if (hasSidebar) {
    await control.command('navigate', 'body', { value: '/' })
    await control.command('waitFor', `${ACTIVE_WORKSPACE} [data-testid="new-chat-button"]`, options)
    if (navigation.view) await selectDesktopView(control, navigation.view, options.timeoutMs)
  }
  const selector = `[data-testid="${navigation.testId}"]`
  const check = async (target = selector) => {
    if (installed) return control.command('waitFor', target, options)
    assert.equal(
      Number(await control.command('getElementCount', target)),
      0,
      `${plugin.name} sidebar navigation was visible without the plugin`
    )
  }
  if (navigation.overflow) {
    const hasOverflow = UI_PLUGINS.some(
      entry =>
        entry.navigation?.overflow &&
        slots['wework.sidebar.navigation']?.includes(entry.navigation.id)
    )
    return withSidebarTools(control, check, hasOverflow)
  }
  await check()
  if (navigation.view) {
    const checkMenu = () => check(`[data-testid="sidebar-more-${navigation.testId}"]`)
    if (hasSidebar) await withSidebarTools(control, checkMenu, true)
    else await checkMenu()
  }
}

async function assertFeatureAbsent(control, plugin) {
  await checkSidebarEntry(control, plugin, false)
  if (!plugin.route || !plugin.testId) return
  await control.command('navigate', 'body', { value: plugin.route })
  assert.equal(
    Number(await control.command('getElementCount', `[data-testid="${plugin.testId}"]`)),
    0,
    `${plugin.name} functionality was visible before the plugin was installed`
  )
}

async function assertInstalledFeatureVisible(control, plugin) {
  await checkSidebarEntry(control, plugin, true)
  if (!plugin.route || !plugin.testId) return
  await control.command('navigate', 'body', { value: plugin.route })
  await control.command('waitFor', `[data-testid="${plugin.testId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
}

async function verifyAnimatedAvatarImport(control, resultDir) {
  const archive = join(resultDir, 'motion.zip')
  const name = 'Motion Test'
  const clip = { row: 0, frames: 2, fps: 4 }
  await createZipFixture(archive, {
    'manifest.json': JSON.stringify({
      version: 2,
      name,
      spritesheet: 'test.png',
      columns: 2,
      rows: 1,
      animations: { idle: clip, working: clip },
    }),
    // Two opaque pixels, one orange and one blue.
    'test.png': Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAARSURBVAiZY/g/k+G/krHLfwAT0wQwHoqrgwAAAABJRU5ErkJggg==',
      'base64'
    ),
  })
  const id = key => `[data-testid="${key}"]`
  const click = key =>
    control.command('clickWhenEnabled', id(key), { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  const wait = selector =>
    control.command('waitFor', selector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  const select = 'appearance-subagent-avatar-select'
  await wait(id('avatar-theme-zip-input'))
  await control.command('selectFile', id('avatar-theme-zip-input'), {
    filename: 'motion.zip',
    mimeType: 'application/zip',
    value: await readFile(archive, 'base64'),
  })
  await wait(id('avatar-theme-preview') + ' .subagent-sprite[data-animated]')
  await click('avatar-theme-confirm')
  await click(select)
  await click('appearance-subagent-avatar-custom-' + name)
  await wait(id(select) + ' .subagent-sprite[data-animated] img[src^="blob:"]')
  await click('avatar-theme-packs')
  await click('avatar-theme-remove')
  await click('avatar-theme-confirm')
  await wait(id('appearance-subagent-avatar-duck'))
}

async function assertAssistantOpensFromSidebar(control, plugin) {
  const activeTab = '[data-workspace-tab-content][aria-hidden="false"]'
  const page = `[data-testid="${plugin.testId}"]`
  const source = `${activeTab} [data-testid="desktop-auxiliary-surface"]:has(${page})`
  const assistantViews = [
    'personal-assistant-connect-cloud',
    'personal-assistant-account-setup',
    'personal-stand-in-workspace',
  ].map(testId => `${activeTab} [data-testid="${testId}"]`)

  await control.command('clickWhenEnabled', `${source} [data-testid="personal-stand-in-button"]`, {
    visible: true,
  })
  await control.command('waitFor', assistantViews.join(', '), { visible: true })
  const { location } = JSON.parse(await control.command('snapshot', activeTab))
  assert.ok(
    new URL(location).pathname.endsWith('/stand-in'),
    `${plugin.route} did not open My Assistant`
  )

  await control.command('navigate', 'body', { value: plugin.route })
  await control.command('waitFor', `${source} ${page}`, { visible: true })
}

async function setPluginEnabledAndRestart(control, origin, restartDesktopApp, plugin, enabled) {
  const plugins = await invokeCoreDshPluginCapability(
    control,
    origin,
    'runtime.setCoreDshPluginEnabled',
    {
      name: plugin.name,
      enabled,
    }
  )
  const updated = plugins.find(item => item.name === plugin.name)
  assert.ok(updated, `${plugin.name} was absent after changing enabled state`)
  assert.equal(updated.enabled, enabled, `${plugin.name} enabled state did not change`)

  await restartDesktopApp()
  await dismissCodexHomeInitializer(control)
  return control.command('getLocationOrigin', 'body')
}

async function dismissCodexHomeInitializer(control) {
  const selector = '[data-testid="codex-home-initializer-dialog"]'
  // The migration status is asynchronous; an absent dialog before this gate
  // does not mean initialization has completed after a desktop restart.
  await control.command('waitFor', `${selector}, [data-testid="projects-create-button"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  if (Number(await control.command('getElementCount', selector)) === 0) return
  await control.command('click', '[data-testid="codex-home-initializer-create-button"]')
  await withTimeout(
    (async () => {
      while (Number(await control.command('getElementCount', selector)) > 0) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
      }
    })(),
    DEFAULT_STEP_TIMEOUT_MS,
    'Codex home initializer remained visible after choosing not to import'
  )
}

async function readSlots(control) {
  await control.command('waitFor', ROOT_SELECTOR, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  return JSON.parse(
    await control.command('getAttribute', ROOT_SELECTOR, {
      value: 'data-wework-dsh-slots',
    })
  )
}

async function waitForSlotState(control, predicate) {
  const startedAt = Date.now()
  let lastSlots = null
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    lastSlots = await readSlots(control)
    if (predicate(lastSlots)) return lastSlots
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  assert.fail(`Core DSH slot state did not settle: ${JSON.stringify(lastSlots)}`)
}

async function invokeCoreDshPluginCapability(control, origin, capability, params = {}) {
  const invoke = () =>
    fetchLocalRuntime(control, `${origin}${DESKTOP_HOST_INVOKE_PATH}`, {
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ capability, params }),
    })
  const response =
    capability === 'runtime.installCoreDshPlugin'
      ? await withNativePluginDecision(control, invoke)
      : await invoke()
  const payload = await response.json()
  assert.equal(
    response.ok,
    true,
    `Core DSH plugin capability ${capability} failed: ${payload.error?.message ?? response.status}`
  )
  assert.equal(
    payload.ok,
    true,
    `Core DSH plugin capability ${capability} returned an error: ${payload.error?.message}`
  )
  return payload.result
}

async function readCoreDshPlugins(control, origin) {
  return invokeCoreDshPluginCapability(control, origin, 'runtime.listCoreDshPlugins')
}

async function resolveCoreUiPluginSources(runtimeRoot, pluginsRoot) {
  assert.ok(runtimeRoot, 'Core DSH UI plugin composition requires WEWORK_HARNESS_RUNTIME_ROOT')
  assert.ok(pluginsRoot, 'Core DSH UI plugin composition requires the packaged Core plugin root')
  const roots = await runtimeCandidates(resolve(runtimeRoot))
  const matching = (
    await Promise.all(
      roots.map(async root => {
        const identity = await readJson(join(root, 'runtime.json'))
        return identity?.role === 'core' || identity?.roles?.includes('core') ? root : null
      })
    )
  ).filter(Boolean)
  assert.equal(
    matching.length,
    1,
    `Expected one bundled Core DSH runtime, found ${matching.join(', ')}`
  )
  const sources = new Map(
    UI_PLUGINS.map(plugin => [plugin.name, join(resolve(pluginsRoot), plugin.directory)])
  )
  sources.set(DEMO_PLUGIN.name, DEMO_PLUGIN.directory)
  const missing = (
    await Promise.all(
      [...sources].map(async ([name, source]) => [
        name,
        (await pathExists(join(source, 'package.json'))) ? null : source,
      ])
    )
  ).filter(([, source]) => source)
  assert.deepEqual(missing, [], `Packaged Core DSH plugins are unavailable: ${missing.join(', ')}`)
  return sources
}

async function runtimeCandidates(root) {
  if (await pathExists(join(root, 'runtime.json'))) return [root]
  const catalog = await readJson(join(root, 'runtimes.json'))
  if (Array.isArray(catalog?.runtimes)) {
    return [
      ...new Set(
        catalog.runtimes
          .map(runtime => runtime?.sourceFingerprint)
          .filter(fingerprint => typeof fingerprint === 'string')
      ),
    ].map(fingerprint => join(root, fingerprint))
  }
  return (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => join(root, entry.name))
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}
