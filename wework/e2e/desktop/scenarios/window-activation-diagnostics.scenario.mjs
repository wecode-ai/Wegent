import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { ACTIVE_COMPOSER_SELECTOR } from '../modules/shared.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'

const TOGGLE_TESTID = '[data-testid="developer-command-toggle-window-activation-logs"]'
const SHORTCUT_KEY = 'Meta+Alt+Shift+P'
const PREFERENCE_WRITE_TIMEOUT_MS = 15_000
// The composer is the readiness signal, but the ProseMirror editor cannot
// reliably take programmatic focus after menu interactions; press keys on the
// always-focusable workspace tab button instead. The shortcut listener lives
// on the window, so any focused element dispatches it.
const KEYBOARD_TARGET = '[data-testid="workspace-tab-select-fixed-task"]'
// The menu dialog traps focus on its command items; Escape must be pressed on
// the focused item itself, not on an element the trap will reclaim focus from.
const MENU_KEYBOARD_TARGET = '[data-command-id]'

function preferencesPath(electronUserDataDirectory) {
  return join(electronUserDataDirectory, 'app-preferences.json')
}

function candidateMainLogPaths(electronUserDataDirectory) {
  return [
    join(dirname(electronUserDataDirectory), 'electron-logs', 'wework-main.log'),
    join(electronUserDataDirectory, 'logs', 'wework-main.log'),
  ]
}

async function readPreferences(electronUserDataDirectory) {
  try {
    return JSON.parse(await readFile(preferencesPath(electronUserDataDirectory), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

async function readMainLog(electronUserDataDirectory) {
  for (const path of candidateMainLogPaths(electronUserDataDirectory)) {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return ''
}

async function openDeveloperCommandMenu(control, timeoutMs, expectedLabel) {
  // The composer appears only after the task view finishes loading; pressing
  // the shortcut before that races the workbench startup.
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { timeoutMs })
  await control.command('nativePress', KEYBOARD_TARGET, { key: SHORTCUT_KEY })
  // The command mounts with a neutral label until the host preference read settles.
  return control.command('waitFor', TOGGLE_TESTID, {
    visible: true,
    text: expectedLabel,
    timeoutMs: Math.min(5000, timeoutMs),
  })
}

async function clickWindowActivationToggle(control, timeoutMs) {
  await openDeveloperCommandMenu(control, timeoutMs)
  await control.command('click', TOGGLE_TESTID)
}

// The click returns before the menu's fire-and-forget run chain finishes the
// preference write; poll the persisted file for the observable outcome.
async function waitForPreference(electronUserDataDirectory, enabled, timeoutMs) {
  await waitForValue(
    () => readPreferences(electronUserDataDirectory),
    preferences => preferences.windowActivationDiagnosticsEnabled === enabled,
    `The window activation preference did not become ${enabled}`,
    Math.min(PREFERENCE_WRITE_TIMEOUT_MS, timeoutMs)
  )
}

// Attributed presentation records land asynchronously after the key press
// that focuses the window; poll the log for the observable record.
async function waitForActivationRecord(electronUserDataDirectory, before, timeoutMs) {
  await waitForValue(
    async () => (await readMainLog(electronUserDataDirectory)).slice(before.length),
    records => /\[window-activation\]/.test(records),
    'No window activation record was written while diagnostics were enabled',
    timeoutMs
  )
}

// Late flushes of pre-restart records must not leak into the post-restart
// slice; snapshot once the attribution records stop arriving.
async function waitForStableActivationRecords(electronUserDataDirectory, timeoutMs) {
  const countRecords = log => (log.match(/\[window-activation\]/g) ?? []).length
  let previous = countRecords(await readMainLog(electronUserDataDirectory))
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500))
    const current = countRecords(await readMainLog(electronUserDataDirectory))
    if (current === previous) return
    previous = current
  }
}

export function createDesktopScenario(options) {
  const { electronUserDataDirectory, restartDesktopApp, workbenchReadyTimeoutMs } = options
  assert.ok(electronUserDataDirectory, 'The diagnostics checkpoint needs the user data directory')
  return {
    async verify(control) {
      const timeoutMs = workbenchReadyTimeoutMs
      const initial = await readPreferences(electronUserDataDirectory)
      assert.notEqual(
        initial.windowActivationDiagnosticsEnabled,
        true,
        'The diagnostics toggle must default to disabled'
      )

      // Enable through the real hidden Developer Commands menu and preference bridge.
      await clickWindowActivationToggle(control, timeoutMs)
      await waitForPreference(electronUserDataDirectory, true, timeoutMs)

      // The persisted toggle must survive a restart and the main process must
      // write attribution records for the startup presentation paths.
      const logBeforeRestart = await readMainLog(electronUserDataDirectory)
      await restartDesktopApp({})
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      const persisted = await readPreferences(electronUserDataDirectory)
      assert.equal(persisted.windowActivationDiagnosticsEnabled, true)

      // The menu must reflect the persisted enabled state after the restart.
      // Opening it presses the shortcut, which focuses the window through the
      // attributed desktop-control path while diagnostics are enabled.
      const english = (await control.command('getAttribute', 'html', { value: 'lang' })).startsWith(
        'en'
      )
      const expectedLabel = english ? 'Disable Window Activation Logs' : '关闭窗口激活日志'
      const label = await openDeveloperCommandMenu(control, timeoutMs, expectedLabel)
      await control.command('nativePress', MENU_KEYBOARD_TARGET, { key: 'Escape' })
      assert.ok(
        label.startsWith(expectedLabel),
        'The enabled toggle must offer to disable after a restart'
      )
      await waitForActivationRecord(
        electronUserDataDirectory,
        logBeforeRestart,
        PREFERENCE_WRITE_TIMEOUT_MS
      )

      // Disable again through the menu and verify the persisted value flips back.
      await clickWindowActivationToggle(control, timeoutMs)
      await waitForPreference(electronUserDataDirectory, false, timeoutMs)

      // Disabled means zero cost: a restart writes no new attribution records.
      await waitForStableActivationRecords(electronUserDataDirectory, PREFERENCE_WRITE_TIMEOUT_MS)
      const logBeforeSecondRestart = await readMainLog(electronUserDataDirectory)
      await restartDesktopApp({})
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      const secondRecords = (await readMainLog(electronUserDataDirectory)).slice(
        logBeforeSecondRestart.length
      )
      assert.doesNotMatch(secondRecords, /\[window-activation\]/)
    },
  }
}
