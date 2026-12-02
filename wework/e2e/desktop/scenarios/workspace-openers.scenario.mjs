import assert from 'node:assert/strict'

import { invokeLocalHost } from '../modules/runtime-request.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'

const SETTINGS_PATH = '/settings/coding/openers'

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

export function createDesktopScenario(options) {
  let restartDesktopApp
  return {
    setRestartDesktopApp(value) {
      restartDesktopApp = value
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
    },
  }
}
