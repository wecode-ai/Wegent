import assert from 'node:assert/strict'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { invokeLocalHost } from '../modules/runtime-request.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'

const SETTINGS_PATH = '/settings/coding/openers'
const RECOVERY_FILE_NAME = 'workspace-openers-recovery.txt'
const RECOVERY_FILE_CONTENT = 'Workspace opener recovery target'
const LINUX_OPENED_MARKER_NAME = 'workspace-openers-opened.txt'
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

async function readOpenerMenu(control, timeoutMs) {
  await control.command('clickWhenEnabled', '[data-testid="open-local-workspace-picker-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="open-local-workspace-picker-menu"]', {
    timeoutMs,
  })
  const testIds = JSON.parse(
    await control.command('getTestIdOrder', '[data-testid="open-local-workspace-picker-menu"]')
  )
  return testIds
    .filter(testId => testId.startsWith('open-local-workspace-option-'))
    .map(testId => testId.slice('open-local-workspace-option-'.length))
}

async function closeOpenerMenu(control) {
  await control.command('press', '[data-testid="open-local-workspace-picker-menu"]', {
    key: 'Escape',
  })
  await control.command('waitFor', '[data-testid="open-local-workspace-picker-menu"]', {
    visible: false,
  })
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

async function completedCount(control, selector) {
  return Number(await control.command('getAttribute', selector, { value: 'data-open-completed' }))
}

async function waitForOpenCompleted(control, selector, previousCount, timeoutMs) {
  await control.command('waitFor', `${selector}[data-open-completed="${previousCount + 1}"]`, {
    timeoutMs,
  })
}

async function prepareLinuxOpenerFixture(appEnvironment, resultDir) {
  if (process.platform !== 'linux') return async () => {}

  const fixtureRoot = join(resultDir, 'linux-opener')
  const config = join(fixtureRoot, 'config')
  const data = join(fixtureRoot, 'data')
  const applications = join(data, 'applications')
  const desktopId = 'wework-workspace-opener.desktop'
  const launcher = join(fixtureRoot, 'opener')
  const openedMarker = join(resultDir, LINUX_OPENED_MARKER_NAME)
  const quote = value => "'" + value.replaceAll("'", "'\''") + "'"

  await Promise.all([mkdir(config, { recursive: true }), mkdir(applications, { recursive: true })])
  await writeFile(
    launcher,
    `#!/bin/sh
printf '%s\n' "$@" > ${quote(openedMarker)}
`,
    { mode: 0o700 }
  )
  await writeFile(
    join(applications, desktopId),
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Wework E2E Opener',
      `Exec=${launcher} %f`,
      'MimeType=inode/directory;text/plain;',
      'NoDisplay=true',
      '',
    ].join('\\n')
  )
  await writeFile(
    join(config, 'mimeapps.list'),
    `[Default Applications]
inode/directory=${desktopId}
text/plain=${desktopId}
`
  )
  Object.assign(appEnvironment, { XDG_CONFIG_HOME: config, XDG_DATA_HOME: data })

  return async () => {
    await rm(launcher, { force: true })
    await rm(config, { recursive: true, force: true })
    await rm(data, { recursive: true, force: true })
  }
}

async function countInSection(control, section, id) {
  return Number(
    await control.command(
      'getElementCount',
      `[data-testid="workspace-openers-${section}-section"] [data-testid="workspace-opener-row-${id}"]`
    )
  )
}

export function createDesktopScenario(options) {
  let restartDesktopApp
  let cleanupLinuxOpenerFixture
  return {
    setRestartDesktopApp(value) {
      restartDesktopApp = value
    },
    appEnvironment: {},
    async prepareApp({ appEnvironment }) {
      cleanupLinuxOpenerFixture = await prepareLinuxOpenerFixture(appEnvironment, options.resultDir)
    },
    async cleanup() {
      await cleanupLinuxOpenerFixture?.()
    },
    async verify(control) {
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
      await createLocalProject(control, workspacePath, options.uiTimeoutMs)
      await control.command('waitFor', '[data-testid="local-workspace-titlebar-control"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      const projectLocation = new URL(
        JSON.parse(await control.command('snapshot', 'body')).location
      ).pathname
      const availableOpeners = catalog.filter(opener => opener.available).map(opener => opener.id)
      assert.deepEqual(
        await readOpenerMenu(control, options.uiTimeoutMs),
        availableOpeners,
        'The workspace opener menu must follow the detected availability order'
      )
      assert.ok(
        availableOpeners.includes('file-manager'),
        'The file manager must be available in the opener menu'
      )
      const workspaceOpenButton = '[data-testid="open-code-server-titlebar-button"]'
      const workspaceOpenCount = await completedCount(control, workspaceOpenButton)
      await control.command('click', '[data-testid="open-local-workspace-option-file-manager"]')
      await waitForOpenCompleted(
        control,
        workspaceOpenButton,
        workspaceOpenCount,
        options.uiTimeoutMs
      )
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="code-server-error-dialog"]')
        ),
        0,
        'Opening an existing workspace target must complete without an opener error'
      )
      if (process.platform === 'linux') {
        assert.equal(
          await readFile(join(options.resultDir, LINUX_OPENED_MARKER_NAME), 'utf8'),
          workspacePath + String.fromCharCode(10),
          'The Linux workspace opener fixture must receive the workspace path'
        )
      }

      const missingWorkspacePath = `${workspacePath}.missing`
      await rename(workspacePath, missingWorkspacePath)
      try {
        const missingWorkspaceOpenCount = await completedCount(control, workspaceOpenButton)
        await control.command(
          'clickWhenEnabled',
          '[data-testid="open-code-server-titlebar-button"]',
          { timeoutMs: options.uiTimeoutMs }
        )
        const launchError = await control.command(
          'waitFor',
          '[data-testid="code-server-error-dialog"]',
          { timeoutMs: options.uiTimeoutMs }
        )
        assert.ok(
          MISSING_TARGET_FRAGMENTS.some(fragment => launchError.includes(fragment)),
          'Opening a missing workspace must show the localized recovery message'
        )
        await waitForOpenCompleted(
          control,
          workspaceOpenButton,
          missingWorkspaceOpenCount,
          options.uiTimeoutMs
        )
        await control.command('click', '[data-testid="close-code-server-error-dialog-button"]')
        await control.command('waitFor', '[data-testid="code-server-error-dialog"]', {
          visible: false,
          timeoutMs: options.uiTimeoutMs,
        })
      } finally {
        await rename(missingWorkspacePath, workspacePath)
      }

      const fileOpenButton = '[data-testid="workspace-file-open-file-button"]'
      let fileOpenCount = await completedCount(control, fileOpenButton)

      const recoveryPath = join(workspacePath, RECOVERY_FILE_NAME)
      await writeFile(recoveryPath, RECOVERY_FILE_CONTENT)
      await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
      await control.command('click', '[data-testid="right-workspace-file-option"]')
      await control.command('waitFor', '[data-testid="workspace-file-path"]', {
        text: workspacePath.replaceAll('\\', '/'),
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('click', `[data-item-path="${RECOVERY_FILE_NAME}"]`)
      await control.command('waitFor', '[data-testid="workspace-file-editor-content"]', {
        text: RECOVERY_FILE_CONTENT,
        timeoutMs: options.uiTimeoutMs,
      })
      await rm(recoveryPath, { force: true })
      await control.command('clickWhenEnabled', '[data-testid="workspace-file-open-file-button"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="workspace-file-action-error"]', {
        timeoutMs: options.uiTimeoutMs,
      })
      await waitForOpenCompleted(control, fileOpenButton, fileOpenCount, options.uiTimeoutMs)
      fileOpenCount += 1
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
      await waitForOpenCompleted(control, fileOpenButton, fileOpenCount, options.uiTimeoutMs)
      fileOpenCount += 1
      await control.command('waitFor', '[data-testid="workspace-file-action-error"]', {
        visible: false,
        timeoutMs: options.uiTimeoutMs,
      })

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
