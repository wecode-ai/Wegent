import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { invokeLocalHost } from '../modules/runtime-request.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import { ACTIVE_COMPOSER_SELECTOR, DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'
import { verifyWorkspaceFileEditing } from '../modules/workspace-file-editing.mjs'

const SETTINGS_PATH = '/settings/coding/openers'
const RECOVERY_FILE_NAME = 'workspace-openers-recovery.txt'
const RECOVERY_FILE_CONTENT = 'Workspace opener recovery target'
const EDITING_FILE_NAME = 'workspace-file-editing.txt'
const EDITING_FILE_CONTENT = 'Workspace file editing target'
const DRAFT_TEXT = 'Draft written before adding a project'
const DRAFT_FILE_NAME = 'draft-before-project.txt'
const APP_BASE_PATH = '/wework/app'
const ISOLATED_SURFACE_PROBE_POLICY = {
  path: '/settings/coding/openers',
  partitionPrefix: 'wework-e2e-isolated-probe:',
  identityParameter: 'deviceId',
  modeParameter: 'vncSurface',
  modeValue: 'isolated',
}
const MISSING_TARGET_FRAGMENTS = [
  'The file or folder no longer exists. Refresh the workspace and try again.',
  '文件或文件夹已不存在。请刷新工作区后重试。',
]

async function openOpenersSettings(control) {
  await control.command('navigate', 'body', { value: SETTINGS_PATH })
  await waitForOpenersSettings(control)
}

async function openOpenersSettingsFromNavigation(control) {
  await control.command('navigate', 'body', { value: '/settings' })
  await control.command('waitFor', '[data-testid="settings-nav-workspace-openers"]')
  await control.command('click', '[data-testid="settings-nav-workspace-openers"]')
  await waitForOpenersSettings(control)
}

async function waitForOpenersSettings(control) {
  await control.command('waitFor', '[data-testid="workspace-openers-settings-page"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid^="workspace-opener-row-"]')
}

async function createLocalProject(control, workspacePath, timeoutMs) {
  await control.command('waitFor', '[data-testid="project-work-button"]', { timeoutMs })
  await control.command('click', '[data-testid="project-work-button"]')
  await control.command('click', '[data-testid="add-local-project-option"]')
  await control.command('waitFor', '[data-testid="device-folder-path-input"]', { timeoutMs })
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="local-project-create-dialog"]', { timeoutMs })
  await control.command('fill', '[data-testid="local-project-create-name-input"]', {
    value: 'workspace-openers-e2e',
  })
  await control.command('clickWhenEnabled', '[data-testid="confirm-local-project-create-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="project-work-button"]', {
    text: 'workspace-openers-e2e',
    timeoutMs,
  })
}

async function writeUnsentDraft(control, timeoutMs) {
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { visible: true, timeoutMs })
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: DRAFT_TEXT })
  await control.command('pasteFile', ACTIVE_COMPOSER_SELECTOR, {
    filename: DRAFT_FILE_NAME,
    mimeType: 'text/plain',
    value: Buffer.from('Attachment added before a project').toString('base64'),
  })
  await waitForUnsentDraft(control, timeoutMs)
}

async function waitForUnsentDraft(control, timeoutMs) {
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
    text: DRAFT_TEXT,
    visible: true,
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    text: DRAFT_FILE_NAME,
    visible: true,
    timeoutMs,
  })
}

async function clearUnsentDraft(control, timeoutMs) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '' })
  assert.equal(await control.command('getValue', ACTIVE_COMPOSER_SELECTOR), '')
  await control.command('click', '[data-testid="remove-attachment-button"]')
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    visible: false,
    timeoutMs,
  })
}

const openerMenu = '[data-testid="open-local-workspace-picker-menu"]'

async function readVisibleOpenerIds(control) {
  const testIds = JSON.parse(await control.command('getTestIdOrder', openerMenu))
  return testIds
    .filter(testId => testId.startsWith('open-local-workspace-option-'))
    .map(testId => testId.slice('open-local-workspace-option-'.length))
}

async function readOpenerMenu(control, timeoutMs) {
  await control.command('clickWhenEnabled', '[data-testid="open-local-workspace-picker-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', openerMenu, { timeoutMs })
  // The menu can open while the first catalog is still loading. A settled
  // catalog may legitimately be empty after the user hides the last opener.
  await control.command(
    'waitFor',
    '[data-testid="open-local-workspace-picker-button"]:not([aria-busy="true"])',
    { timeoutMs }
  )
  return readVisibleOpenerIds(control)
}

async function closeOpenerMenu(control) {
  await control.command('press', openerMenu, { key: 'Escape' })
  await control.command('waitFor', openerMenu, { visible: false })
}

async function verifyOpenerRefreshRecovery(control, availableOpeners, captureScreenshot) {
  const gates = runtimeTransportGates(control)
  const refresh = { kind: 'response', name: 'workspace.listOpeners' }
  const alert = '[data-testid="workspace-opener-load-error"]'
  await control.command('waitFor', '[data-testid="open-code-server-titlebar-button"]')
  await gates.arm({ ...refresh, id: 'opener-refresh', drop: true })
  try {
    // Lose one real response after discovery. The last successful catalog must stay usable.
    assert.deepEqual(await readOpenerMenu(control, DEFAULT_STEP_TIMEOUT_MS), availableOpeners)
    assert.equal((await gates.wait('opener-refresh')).dropped, true)
    await control.command('waitFor', alert, { visible: true })
    assert.deepEqual(
      await readVisibleOpenerIds(control),
      availableOpeners,
      'A failed refresh must preserve every available app in menu order'
    )
    await control.command('waitFor', '[data-testid="open-local-workspace-option-file-manager"]')
    await closeOpenerMenu(control)
    assert.match(
      (await control.command('getText', alert)).trim(),
      /^(无法检测可用应用，请重试。|Couldn’t detect available apps\. Try again\.)$/
    )
    await captureScreenshot(control, 'workspace-openers-refresh-error.png', 'body')
    await gates.arm({ ...refresh, id: 'opener-retry', hold: false })
    await control.command('clickWhenEnabled', '[data-testid="workspace-opener-load-error-retry"]')
    const retry = await gates.wait('opener-retry')
    assert.equal(retry.deliveries, 1)
    assert.deepEqual(
      retry.value.result.filter(item => item.available).map(item => item.id),
      availableOpeners
    )
    await control.command('waitFor', alert, { visible: false })
  } finally {
    await gates.reset()
  }
}

async function verifyMacFileOpenerPicker(control, fileOpeners) {
  const menu = '[data-testid="workspace-file-open-file-picker-menu"]'
  const optionPrefix = 'workspace-file-open-file-option-'
  const timeoutMs = DEFAULT_STEP_TIMEOUT_MS
  await control.command(
    'clickWhenEnabled',
    '[data-testid="workspace-file-open-file-picker-button"]',
    {
      timeoutMs,
    }
  )
  await control.command('waitFor', menu + ' [data-testid^="' + optionPrefix + '"]', { timeoutMs })
  const testIds = JSON.parse(await control.command('getTestIdOrder', menu))
  assert.deepEqual(
    testIds.filter(testId => testId.startsWith(optionPrefix)),
    fileOpeners.applications.map(application => optionPrefix + application.path),
    'The file picker must display the system candidates in system order'
  )
  const icons = menu + ' img[src^="data:image/png;base64,"]'
  await control.command('waitFor', icons, { timeoutMs })
  const iconCount = Number(await control.command('getElementCount', icons))
  assert.equal(iconCount, fileOpeners.applications.length, 'Each system app must show its icon')
  if (fileOpeners.default_path) {
    const selected = menu + ' [data-testid^="' + optionPrefix + '"][aria-current="true"]'
    const defaultApplication = fileOpeners.applications.find(
      app => app.path === fileOpeners.default_path
    )
    assert.equal(await control.command('getText', selected), defaultApplication?.name)
    const buttonIcon = '[data-testid="workspace-file-open-file-button"] img'
    await control.command('waitFor', buttonIcon, { timeoutMs })
    assert.equal(
      await control.command('getAttribute', buttonIcon, { value: 'src' }),
      await control.command('getAttribute', selected + ' img', { value: 'src' }),
      'Open must show the same icon as the system default application in the picker'
    )
  }
  await control.command('press', menu, { key: 'Escape' })
  await control.command('waitFor', menu, { visible: false, timeoutMs })
}

async function orderOf(control, id) {
  return Number(
    await control.command('getAttribute', `[data-testid="workspace-opener-row-${id}"]`, {
      value: 'data-order',
    })
  )
}

async function visibilityOf(control, id) {
  return control.command('getAttribute', `[data-testid="workspace-opener-row-${id}"]`, {
    value: 'data-visible',
  })
}

async function countInSection(control, section, id) {
  return Number(
    await control.command(
      'getElementCount',
      `[data-testid="workspace-openers-${section}-section"] [data-testid="workspace-opener-row-${id}"]`
    )
  )
}

async function verifyIsolatedSurfaceWebview(control, timeoutMs) {
  const initialLocation = new URL(JSON.parse(await control.command('snapshot', 'body')).location)
  const initialAppPath = initialLocation.pathname.startsWith(APP_BASE_PATH + '/')
    ? initialLocation.pathname.slice(APP_BASE_PATH.length)
    : initialLocation.pathname
  const restoreMainPath = (initialAppPath || '/') + initialLocation.search
  try {
    const expectedHref = await control.command('mountIsolatedSurfaceProbe', 'body', {
      value: JSON.stringify({ ...ISOLATED_SURFACE_PROBE_POLICY, identity: 'e2e-isolated-device' }),
      timeoutMs,
    })
    // desktopWindowLabel is rendered by runtime-config from x-wework-window-label,
    // so 'isolated-surface' proves the guest label was registered for its first fetch.
    await waitForIsolatedProbeState(control, expectedHref, timeoutMs, 'initial isolated load')

    // Real main-window navigation must never mount nested workbench chrome in the guest.
    assert.equal(
      await control.command('navigate', 'body', { value: SETTINGS_PATH, timeoutMs }),
      SETTINGS_PATH
    )
    await control.command('waitFor', '[data-testid="workspace-openers-settings-page"]', {
      timeoutMs,
    })
    await waitForIsolatedProbeState(control, expectedHref, timeoutMs, 'main-window navigation')
    assert.equal(
      Number(await control.command('getElementCount', '.workspace-shell')),
      1,
      'Main window keeps exactly one workbench shell of its own'
    )

    // Guest history drift must converge back to the pinned target without workbench chrome.
    await control.command('driftIsolatedSurfaceProbe', 'body', {
      value: '/settings/browser',
      timeoutMs,
    })
    await waitForIsolatedProbeState(control, expectedHref, timeoutMs, 'guest route drift')

    // Regression: without a pinned target, an OIDC callback URL on the unavailable
    // page must show only its pathname and never expose query secrets in the DOM.
    const oidcQuery =
      '?code=e2e-sensitive-code-9f8e7d6c&state=e2e-oidc-state-55&access_token=e2e-sensitive-token-1a2b3c4d'
    await control.command('openIsolatedSurfaceProbeWithoutPin', 'body', {
      value: '/login/oidc' + oidcQuery,
      timeoutMs,
    })
    await waitForIsolatedUnavailablePath(control, '/login/oidc', timeoutMs, [
      'e2e-sensitive-code-9f8e7d6c',
      'e2e-sensitive-token-1a2b3c4d',
      'e2e-oidc-state-55',
      'access_token=',
    ])
  } finally {
    await control.command('unmountIsolatedSurfaceProbe', 'body', { timeoutMs })
    await control.command('navigate', 'body', { value: restoreMainPath, timeoutMs })
  }
}

async function waitForIsolatedProbeState(control, expectedHref, timeoutMs, step) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = JSON.parse(await control.command('inspectIsolatedSurfaceProbe', 'body', { timeoutMs }))
    if (
      last.connected === true &&
      last.label === 'isolated-surface' &&
      last.href === expectedHref &&
      last.hasIsolatedRoute === true &&
      last.shellCount === 0 &&
      last.tabAddCount === 0
    ) {
      return last
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(
    step +
      ': isolated guest did not reach the pinned surface state within ' +
      timeoutMs +
      'ms; expectedHref=' +
      expectedHref +
      '; last=' +
      JSON.stringify(last)
  )
}

async function waitForIsolatedUnavailablePath(
  control,
  expectedPath,
  timeoutMs,
  forbiddenFragments
) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = JSON.parse(await control.command('inspectIsolatedSurfaceProbe', 'body', { timeoutMs }))
    if (
      last.connected === true &&
      last.label === 'isolated-surface' &&
      last.hasUnavailableRoute === true &&
      last.unavailableCode === expectedPath &&
      forbiddenFragments.every(fragment => !String(last.unavailableText).includes(fragment))
    ) {
      return last
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(
    'isolated unavailable route did not render pathname-only text within ' +
      timeoutMs +
      'ms; expectedPath=' +
      expectedPath +
      '; last=' +
      JSON.stringify(last)
  )
}

export function createDesktopScenario(options) {
  let restartDesktopApp
  return {
    setRestartDesktopApp(value) {
      restartDesktopApp = value
    },
    prepareApp({ appEnvironment }) {
      appEnvironment.WEWORK_E2E_ISOLATED_SURFACE_POLICIES_JSON = JSON.stringify([
        ISOLATED_SURFACE_PROBE_POLICY,
      ])
    },
    async verify(control) {
      await verifyIsolatedSurfaceWebview(control, options.uiTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)
      assert.equal(
        typeof restartDesktopApp,
        'function',
        'The real Electron restart hook is missing'
      )
      const catalog = await invokeLocalHost(control, 'workspace.listOpeners')
      if (process.platform === 'darwin') {
        assert.ok(
          catalog.some(opener => opener.id === 'neovide'),
          'The macOS Neovide preset was not registered'
        )
        assert.ok(
          catalog.some(opener => opener.id === 'rex'),
          'The macOS Rex preset was not registered'
        )
        for (const id of ['zed', 'emacs', 'macvim']) {
          assert.ok(
            catalog.some(opener => opener.id === id),
            `The macOS ${id} preset was not registered`
          )
        }
      }
      if (process.platform === 'win32') {
        for (const id of [
          'zed',
          'neovide',
          'emacs',
          'intellij-idea',
          'pycharm',
          'webstorm',
          'goland',
          'clion',
          'rider',
          'phpstorm',
          'visual-studio',
          'editplus',
        ]) {
          assert.ok(
            catalog.some(opener => opener.id === id),
            `The Windows ${id} preset was not registered`
          )
        }
        assert.ok(
          !catalog.some(opener => opener.id === 'notepad-plus-plus'),
          'The removed Windows Notepad++ preset is still registered'
        )
      }

      const workspacePath = options.workspacePath
      assert.ok(workspacePath, 'The workspace-openers checkpoint requires a workspace path')
      await writeUnsentDraft(control, options.uiTimeoutMs)
      await createLocalProject(control, workspacePath, options.uiTimeoutMs)
      // Adding a project must keep the text and attachment that have not been sent.
      await waitForUnsentDraft(control, options.uiTimeoutMs)
      await clearUnsentDraft(control, options.uiTimeoutMs)
      await control.command('waitFor', '[data-testid="local-workspace-titlebar-control"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      const projectLocation = new URL(
        JSON.parse(await control.command('snapshot', 'body')).location
      ).pathname
      const availableOpeners = catalog.filter(opener => opener.available).map(opener => opener.id)
      await verifyOpenerRefreshRecovery(control, availableOpeners, options.captureScreenshot)
      assert.deepEqual(
        await readOpenerMenu(control, options.uiTimeoutMs),
        availableOpeners,
        'The workspace opener menu must follow the detected availability order'
      )
      assert.ok(
        availableOpeners.includes('file-manager'),
        'The file manager must be available in the opener menu'
      )
      await assert.rejects(
        () =>
          invokeLocalHost(control, 'workspace.open', {
            opener: 'file-manager',
            path: workspacePath + '.missing',
          }),
        /Workspace target not found/,
        'Opening a missing workspace must report the missing target'
      )

      const recoveryPath = join(workspacePath, RECOVERY_FILE_NAME)
      await writeFile(recoveryPath, RECOVERY_FILE_CONTENT)
      const htmlName = 'workspace-refresh.html'
      const htmlPath = join(workspacePath, htmlName)
      await writeFile(htmlPath, '<h1>Preview version one</h1>')
      await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
      await control.command('click', '[data-testid="right-workspace-file-option"]')
      await control.command('waitFor', '[data-testid="workspace-file-path"]', {
        text: workspacePath.replaceAll('\\', '/'),
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', `[data-item-path="${RECOVERY_FILE_NAME}"]`, {
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="workspace-file-editor-content"]', {
        text: RECOVERY_FILE_CONTENT,
        timeoutMs: options.uiTimeoutMs,
      })
      if (process.platform === 'darwin') {
        const fileOpeners = await invokeLocalHost(control, 'workspace.listFileOpeners', {
          path: recoveryPath,
        })
        assert.ok(
          fileOpeners.applications.length > 0,
          'macOS must provide apps for the text fixture'
        )
        await verifyMacFileOpenerPicker(control, fileOpeners)
      }
      await rm(recoveryPath, { force: true })
      await control.command('clickWhenEnabled', '[data-testid="workspace-file-open-file-button"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="workspace-file-action-error"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      const missingTargetError = await control.command(
        'getText',
        '[data-testid="workspace-file-action-error"]'
      )
      assert.ok(
        MISSING_TARGET_FRAGMENTS.some(fragment => missingTargetError.includes(fragment)),
        'Opening a deleted target must show the localized missing-target recovery message'
      )

      await writeFile(recoveryPath, RECOVERY_FILE_CONTENT)
      await control.command('clickWhenEnabled', '[data-testid="workspace-file-open-file-button"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="workspace-file-action-error"]', {
        visible: false,
        timeoutMs: options.uiTimeoutMs,
      })

      const refresh = '[data-testid="workspace-file-refresh-preview-button"]'
      const htmlFrame = '[data-testid="workspace-html-file-preview"] iframe'
      await control.command('clickWhenEnabled', `[data-item-path="${htmlName}"]`, {
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('waitFor', `${htmlFrame}[srcdoc*="Preview version one"]`, {
        visible: true,
        timeoutMs: options.uiTimeoutMs,
      })
      await writeFile(htmlPath, '<h1>Preview version two</h1>')
      await control.command('clickWhenEnabled', refresh, { timeoutMs: options.uiTimeoutMs })
      await control.command('waitFor', `${htmlFrame}[srcdoc*="Preview version two"]`, {
        visible: true,
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command(
        'clickWhenEnabled',
        '[data-testid="workspace-file-markdown-mode-button"]'
      )
      await control.command('waitFor', '[data-testid="workspace-file-editor-content"]', {
        text: 'Preview version two',
        timeoutMs: options.uiTimeoutMs,
      })
      await rm(htmlPath)
      await control.command('clickWhenEnabled', refresh, { timeoutMs: options.uiTimeoutMs })
      await control.command('waitFor', '[data-testid="workspace-file-preview-error"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      await writeFile(htmlPath, '<h1>Preview version three</h1>')
      await control.command('clickWhenEnabled', refresh, { timeoutMs: options.uiTimeoutMs })
      await control.command('waitFor', '[data-testid="workspace-file-editor-content"]', {
        text: 'Preview version three',
        timeoutMs: options.uiTimeoutMs,
      })

      // Reuse the selected source tab and cross the executor's prefix boundary.
      await writeFile(htmlPath, '<!--' + 'x'.repeat(256 * 1024) + '-->\n<h1>Streamed tail</h1>')
      await control.command('clickWhenEnabled', refresh, { timeoutMs: options.uiTimeoutMs })
      await control.command('clickWhenEnabled', '[data-testid="workspace-preview-next"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('waitFor', '[data-line]', {
        target: '[data-testid="workspace-file-preview-code-view"]',
        visible: true,
        text: 'Streamed tail',
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command(
        'clickWhenEnabled',
        '[data-testid="workspace-file-markdown-mode-button"]'
      )
      await control.command('waitFor', htmlFrame + '[src^="wework-preview://"]', {
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })

      const editingPath = join(workspacePath, EDITING_FILE_NAME)
      await writeFile(editingPath, EDITING_FILE_CONTENT)
      await control.command('clickWhenEnabled', '[data-testid="workspace-file-refresh-button"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', `[data-item-path="${EDITING_FILE_NAME}"]`, {
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="workspace-file-editor-content"]', {
        text: EDITING_FILE_CONTENT,
        timeoutMs: options.uiTimeoutMs,
      })
      await verifyWorkspaceFileEditing(control, editingPath, options.uiTimeoutMs)

      const canReorderOpeners = catalog.filter(opener => opener.available).length > 1

      await openOpenersSettingsFromNavigation(control)
      const targetId = 'file-manager'
      if (process.platform === 'darwin') {
        assert.equal(
          await control.command('getText', `[data-testid="workspace-opener-label-${targetId}"]`),
          'Finder',
          'The macOS file manager should use its user-facing Finder name'
        )
      }
      const initialOrder = await orderOf(control, targetId)
      if (canReorderOpeners) {
        const reorderableOpeners = []
        for (const opener of catalog.filter(item => item.available)) {
          const order = await orderOf(control, opener.id)
          if (order > 0) reorderableOpeners.push({ id: opener.id, order })
        }
        const reorderTarget = reorderableOpeners.at(-1)
        assert.ok(reorderTarget, 'A multi-opener catalog should expose a reorderable row')
        await control.command(
          'click',
          `[data-testid="workspace-opener-move-up-${reorderTarget.id}"]`
        )
        await control.command(
          'waitFor',
          `[data-testid="workspace-opener-row-${reorderTarget.id}"][data-order="${
            reorderTarget.order - 1
          }"]`
        )
      } else {
        assert.equal(
          initialOrder,
          0,
          'A single detected opener should hold the only order position'
        )
      }
      const targetOrderAfterReorder = await orderOf(control, targetId)

      await control.command('click', `[data-testid="workspace-opener-visible-${targetId}"]`)
      await control.command(
        'waitFor',
        `[data-testid="workspace-opener-row-${targetId}"][data-visible="false"]`
      )
      await control.command(
        'waitFor',
        `[data-testid="workspace-openers-hidden-section"] [data-testid="workspace-opener-row-${targetId}"]`
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `[data-testid="workspace-opener-move-up-${targetId}"]`
          )
        ),
        0,
        'Hidden apps should not expose ordering controls'
      )
      const refreshCompletedCount = Number(
        await control.command('getAttribute', '[data-testid="workspace-openers-refresh"]', {
          value: 'data-refresh-completed',
        })
      )
      await control.command('clickWhenEnabled', '[data-testid="workspace-openers-refresh"]')
      await control.command(
        'waitFor',
        `[data-testid="workspace-openers-refresh"][data-refresh-completed="${
          refreshCompletedCount + 1
        }"]:not([disabled])`
      )
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="workspace-openers-load-error"]')
        ),
        0,
        'The workspace opener refresh should complete successfully'
      )
      await control.command(
        'waitFor',
        `[data-testid="workspace-opener-row-${targetId}"][data-visible="false"]`
      )
      assert.equal(await countInSection(control, 'hidden', targetId), 1)

      await control.command('navigate', 'body', { value: projectLocation })
      await control.command('waitFor', '[data-testid="local-workspace-titlebar-control"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      assert.ok(
        !(await readOpenerMenu(control, options.uiTimeoutMs)).includes(targetId),
        'The opener menu must honor hidden preferences'
      )
      await closeOpenerMenu(control)
      await openOpenersSettings(control)

      await restartDesktopApp()
      await openOpenersSettings(control)
      assert.equal(await visibilityOf(control, targetId), 'false')
      assert.equal(await countInSection(control, 'visible', targetId), 0)
      assert.equal(await countInSection(control, 'hidden', targetId), 1)

      await control.command('click', `[data-testid="workspace-opener-visible-${targetId}"]`)
      await control.command(
        'waitFor',
        `[data-testid="workspace-openers-visible-section"] [data-testid="workspace-opener-row-${targetId}"][data-visible="true"]`
      )
      assert.equal(await orderOf(control, targetId), targetOrderAfterReorder)

      await control.command('click', `[data-testid="workspace-opener-visible-${targetId}"]`)
      await control.command(
        'waitFor',
        `[data-testid="workspace-openers-hidden-section"] [data-testid="workspace-opener-row-${targetId}"]`
      )

      await control.command('click', '[data-testid="workspace-openers-reset"]')
      await control.command(
        'waitFor',
        `[data-testid="workspace-openers-visible-section"] [data-testid="workspace-opener-row-${targetId}"][data-visible="true"]`
      )
      assert.equal(await countInSection(control, 'hidden', targetId), 0)
      await options.captureScreenshot(control, 'workspace-openers-managed.png', 'body')

      await control.command('navigate', 'body', { value: projectLocation })
      await control.command('waitFor', '[data-testid="local-workspace-titlebar-control"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      assert.deepEqual(
        await readOpenerMenu(control, options.uiTimeoutMs),
        availableOpeners,
        'Reset must restore the default opener menu order and visibility'
      )
      await closeOpenerMenu(control)
    },
  }
}
