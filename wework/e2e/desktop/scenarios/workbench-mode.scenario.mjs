import assert from 'node:assert/strict'

import { createWorkbenchHomeScenario } from '../modules/workbench-home.mjs'
import { verifyCustomModelOutputBudget } from '../modules/custom-model-output-budget.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { createNativeContentImportScenario } from '../modules/native-content-import.mjs'

const WORKBENCH_READY_TIMEOUT_MS = 120_000

async function openGeneralSettings(control) {
  await control.command('navigate', 'body', { value: '/settings' })
  await control.command('waitFor', '[data-testid="general-settings-page"]')
}

async function switchMode(control, mode) {
  const readyCount = control.readyCount
  await control.command('clickWhenEnabled', `[data-testid="general-workbench-mode-${mode}-button"]`)
  await control.command('clickWhenEnabled', '[data-testid="general-workbench-mode-confirm-button"]')

  let timeout
  const reconnectTimeout = new Promise((_, reject) => {
    timeout = setTimeout(
      () => reject(new Error(`Switching to ${mode} mode did not restart the plugin runtime`)),
      WORKBENCH_READY_TIMEOUT_MS
    )
  })
  try {
    await Promise.race([control.awaitReadyAfter(readyCount), reconnectTimeout])
  } finally {
    clearTimeout(timeout)
  }
  // Restart returns to the Home route. The control channel reconnects before
  // its plugin surface loads, so wait for the selected mode before navigating.
  await control.command(
    'waitFor',
    mode === 'focus' ? '[data-testid="focus-home"]' : '[data-testid="task-suggestion-categories"]',
    { timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
  )
}

async function assertMode(control, mode) {
  assert.equal(
    await control.command('getAttribute', `[data-testid="general-workbench-mode-${mode}-button"]`, {
      value: 'aria-checked',
    }),
    'true',
    `Workbench mode did not persist as ${mode}`
  )
}

export async function verifyGeneralSettingsDialogFocus(control) {
  await openGeneralSettings(control)
  await assertMode(control, 'developer')
  for (const [trigger, safeButton, dialog] of [
    [
      'general-external-content-import-button',
      'external-content-import-close-button',
      'external-content-import-dialog',
    ],
    [
      'general-workbench-mode-focus-button',
      'general-workbench-mode-confirm-button-cancel-button',
      'general-workbench-mode-confirm-button',
    ],
  ]) {
    await control.command('clickWhenEnabled', `[data-testid="${trigger}"]`)
    await waitForValue(
      () => control.command('getActiveElementTestId', 'body'),
      id => id === safeButton,
      `Opening ${trigger} should focus ${safeButton}`,
      DEFAULT_STEP_TIMEOUT_MS
    )
    await control.command('nativePress', `[data-testid="${safeButton}"]`, { key: 'Enter' })
    await control.command('waitFor', `[data-testid="${dialog}"]`, {
      visible: false,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  await assertMode(control, 'developer')
}

async function verifyCodexSignInSettingsEntry(control) {
  await openGeneralSettings(control)
  await control.command(
    'clickWhenEnabled',
    '[data-testid="general-external-content-import-button"]'
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="external-content-codex-sign-in-settings"]'
  )
  await control.command('waitFor', '[data-testid="model-settings-page"]')
  await control.command('clickWhenEnabled', '[data-testid="codex-account-details-toggle"]')
  await control.command('waitFor', '[data-testid="local-codex-login-button"]', {
    enabled: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function assertHome(control, mode) {
  await control.command('navigate', 'body', { value: '/' })
  await control.command(
    'waitFor',
    mode === 'focus' ? '[data-testid="focus-home"]' : '[data-testid="task-suggestion-categories"]'
  )
  const focusHomeCount = Number(
    await control.command('getElementCount', '[data-testid="focus-home"]')
  )
  const developerHomeCount = Number(
    await control.command('getElementCount', '[data-testid="task-suggestion-categories"]')
  )
  assert.equal(focusHomeCount, mode === 'focus' ? 1 : 0, `Unexpected focus home in ${mode} mode`)
  assert.equal(
    developerHomeCount,
    mode === 'developer' ? 1 : 0,
    `Unexpected developer home in ${mode} mode`
  )
}

export async function createDesktopScenario(options) {
  const workbenchHome = createWorkbenchHomeScenario(options)
  const nativeContentImport = createNativeContentImportScenario(options)
  return {
    ...workbenchHome,

    async prepareApp(context) {
      await workbenchHome.prepareApp(context)
      await nativeContentImport.prepare()
    },

    async verify(control) {
      await workbenchHome.verify(control)
      await nativeContentImport.verify(control)
      await verifyCustomModelOutputBudget(control, options.restartDesktopApp)
      await openGeneralSettings(control)
      await assertMode(control, 'developer')
      assert.equal(
        Number(await control.command('getElementCount', '[data-testid="settings-nav-worktrees"]')),
        1,
        'Developer mode did not expose Git settings'
      )
      await assertHome(control, 'developer')

      await verifyCodexSignInSettingsEntry(control)
      await verifyGeneralSettingsDialogFocus(control)
      await switchMode(control, 'focus')
      await openGeneralSettings(control)
      await assertMode(control, 'focus')
      assert.equal(
        Number(await control.command('getElementCount', '[data-testid="settings-nav-worktrees"]')),
        0,
        'Focus mode still exposed Git settings'
      )
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="settings-nav-git-hosting"]')
        ),
        0,
        'Focus mode still exposed code-hosting settings'
      )
      await assertHome(control, 'focus')

      await openGeneralSettings(control)
      await switchMode(control, 'developer')
      await openGeneralSettings(control)
      await assertMode(control, 'developer')
      assert.equal(
        Number(await control.command('getElementCount', '[data-testid="settings-nav-worktrees"]')),
        1,
        'Developer mode did not restore Git settings'
      )
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="settings-nav-git-hosting"]')
        ),
        1,
        'Developer mode did not restore code-hosting settings'
      )
      await assertHome(control, 'developer')
    },

    diagnostics() {
      return { workbenchMode: true, workbenchHome: workbenchHome.diagnostics() }
    },
  }
}
