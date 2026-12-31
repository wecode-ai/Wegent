import assert from 'node:assert/strict'
import { verifyTrayPositionPersistence } from './tray-position.mjs'
import { waitForClosedStartupSplash, waitForWindowState } from '../modules/native-window-state.mjs'
import { sendPrompt } from '../modules/conversation-navigation.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  DEFAULT_STEP_TIMEOUT_MS,
  FRESH_CHAT_COMPLETION_TEXT,
  FRESH_CHAT_PROMPT,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { processIsAlive } from '../process-lifecycle.mjs'

const shortcutPage = '/tray-lifecycle/keyboard.html'

async function verifyFocusedBrowserClose(control, modifier, shell) {
  const tab = '[data-testid="right-workspace-browser-tab-3"]'
  const panel = `${shell} [data-testid="workspace-browser-panel"]:not(.hidden)`
  const address = `${panel} [data-testid="workspace-browser-url-input"]`
  await control.command('waitFor', `${tab}[aria-selected="true"]`)
  await control.command('waitFor', address, { visible: true })
  const label = await control.command('getAttribute', panel, {
    value: 'data-embedded-browser-label',
    visible: true,
  })
  assert.ok(label.trim(), 'An empty browser label would send the shortcut to the host')
  await control.command('fill', address, { value: `${control.url}${shortcutPage}` })
  await control.command('submit', address)
  const readPage = () =>
    control.command('getEmbeddedBrowserWindowValue', 'body', {
      value: JSON.stringify({ label, key: 'shortcutProbe' }),
    })
  await waitForValue(
    readPage,
    value => value === 'ready',
    'Shortcut page did not load',
    DEFAULT_STEP_TIMEOUT_MS
  )
  const pressInPage = key => control.command('pressWindowKey', 'body', { key, value: label })
  const webview = `webview[data-wework-browser-label="${label}"]`
  await control.command('waitFor', webview, { visible: true })
  await control.command('focusMainWindow', 'body')
  await control.command('focus', webview)
  await pressInPage('x')
  await waitForValue(
    readPage,
    value => value === 'focused',
    'The embedded page did not receive native keyboard input with focus',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await pressInPage(`${modifier}+W`)
  await control.command('waitFor', tab, { visible: false })
  assert.equal(Number(await control.command('getElementCount', tab)), 0)
}

async function verifyTerminalShortcut(
  control,
  { modifier, terminal, pid, pressFromTerminal },
  files
) {
  if (modifier === 'Control') {
    // Read at the shell boundary so the assertion does not depend on PSReadLine keybindings.
    await control.command('terminalInput', terminal, {
      value:
        'Write-Output "<read:$PID>"; Write-Output ("<key:{0}>" -f [int]([Console]::ReadKey($true).KeyChar))\r',
    })
    await waitForValue(
      () => control.command('getTerminalText', terminal),
      text => text.includes(`<read:${pid}>`),
      'PowerShell did not start the shortcut probe',
      DEFAULT_STEP_TIMEOUT_MS
    )
  }
  await pressFromTerminal('W')
  await control.command('waitFor', `${files}[aria-selected="true"]`)
  if (modifier === 'Control') {
    await control.command('nativePress', `${terminal} .xterm-helper-textarea`, { key: 'x' })
    const code = await waitForValue(
      async () => /<key:(\d+)>/.exec(await control.command('getTerminalText', terminal))?.[1],
      Boolean,
      'PowerShell did not report the first key after Ctrl+W',
      DEFAULT_STEP_TIMEOUT_MS
    )
    assert.equal(Number(code), 'x'.charCodeAt(0), 'Ctrl+W leaked through xterm to PowerShell')
  }
}

async function verifyRightTabCloseOrder(control, shell, context) {
  const { modifier, pid, pressFromTerminal } = context
  const files = '[data-testid="right-workspace-file-tab"]'
  const firstBrowser = '[data-testid="right-workspace-browser-tab-1"]'
  const secondBrowser = '[data-testid="right-workspace-browser-tab-2"]'

  // Keep the original terminal-origin checks and close one extra tab from its own page.
  await pressFromTerminal('T')
  await control.command('waitFor', `${firstBrowser}[aria-selected="true"]`)
  await pressFromTerminal('Alt+F')
  await control.command('waitFor', `${files}[aria-selected="true"]`)
  await pressFromTerminal('T')
  await control.command('waitFor', `${secondBrowser}[aria-selected="true"]`)
  await pressFromTerminal('T')
  await verifyFocusedBrowserClose(control, modifier, shell)
  await control.command('waitFor', `${secondBrowser}[aria-selected="true"]`)
  assert.ok(processIsAlive(pid), 'Closing the focused page stopped the terminal')
  await control.command('click', '[data-testid="right-workspace-browser-tab-1-select-button"]')
  await control.command('waitFor', `${firstBrowser}[aria-selected="true"]`)
  await verifyTerminalShortcut(control, context, files)
  assert.equal(Number(await control.command('getElementCount', firstBrowser)), 0)
  await pressFromTerminal('W')
  await control.command('waitFor', `${secondBrowser}[aria-selected="true"]`)
  assert.equal(Number(await control.command('getElementCount', files)), 0)
  await pressFromTerminal('W')
  await control.command('waitFor', `${shell}[data-panel-present="false"]`)
  assert.equal(Number(await control.command('getElementCount', secondBrowser)), 0)
}

async function readShellPid(control, terminal, platform) {
  await control.command('waitFor', `${terminal} .xterm-helper-textarea`)
  await control.command('terminalInput', terminal, {
    value: platform === 'win32' ? 'Write-Output "<shell:$PID>"\r' : 'echo "<shell:$$>"\r',
  })
  // The echoed command contains a variable. Only the running shell prints the numeric PID.
  const pid = await waitForValue(
    async () =>
      Number(/<shell:(\d+)>/.exec(await control.command('getTerminalText', terminal))?.[1]),
    value => value > 0,
    'The bottom terminal did not print its shell PID',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.ok(processIsAlive(pid), 'The bottom terminal shell must be running before close')
  return pid
}

async function verifyTerminalCloseOrder(control, platform, modifier) {
  const pane = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
  const shell = `${pane} [data-testid="right-workspace-panel-shell"]`
  const bottom = `${pane} [data-testid="bottom-workspace-panel"]`
  const terminal = `${bottom} [data-testid="embedded-local-terminal"]:not([hidden])`
  const input = `${terminal} .xterm-helper-textarea`
  const pressFromTerminal = key =>
    control.command('nativePress', input, { key: `${modifier}+${key}` })
  const closeTerminal = async pid => {
    await pressFromTerminal('W')
    await waitForValue(
      () => processIsAlive(pid),
      alive => !alive,
      `The close shortcut left terminal shell ${pid} running`,
      DEFAULT_STEP_TIMEOUT_MS
    )
  }

  await control.command('clickWhenEnabled', '[data-testid="toggle-bottom-workspace-panel-button"]')
  const first = await readShellPid(control, terminal, platform)
  const sessionId = await control.command('getAttribute', terminal, { value: 'data-session-id' })
  assert.ok(sessionId)
  await verifyRightTabCloseOrder(control, shell, {
    modifier,
    terminal,
    pid: first,
    pressFromTerminal,
  })
  await control.command('waitFor', `${bottom}[aria-hidden="false"]`)
  assert.equal(
    await control.command('getAttribute', terminal, { value: 'data-session-id' }),
    sessionId
  )
  assert.ok(processIsAlive(first), 'Closing the right workspace stopped the bottom terminal')
  console.info(
    `[tray-lifecycle] ${modifier}+W closed the focused page and right tabs, preserving the shell`
  )
  await control.command(
    'clickWhenEnabled',
    `${bottom} [data-testid="workspace-terminal-new-tab-button"]`
  )
  await control.command('clickWhenEnabled', '[data-testid="workspace-add-terminal-option"]')
  const second = await readShellPid(
    control,
    `${terminal}:not([data-session-id="${sessionId}"])`,
    platform
  )
  assert.notEqual(first, second)
  await closeTerminal(second)
  await control.command('waitFor', `${terminal}[data-session-id="${sessionId}"]`)
  assert.ok(processIsAlive(first), 'Closing the active terminal also stopped the other shell')
  await closeTerminal(first)
  await control.command('waitFor', `${bottom}[aria-hidden="true"]`)
}

async function verifyWorkspaceCloseShortcut(control, workspacePath, platform) {
  const modifier = platform === 'win32' ? 'Control' : 'Meta'
  const activeTab = '[data-testid^="workspace-tab-select-task-"][aria-selected="true"]'
  assert.equal(
    JSON.parse(
      await control.command('activateApplicationMenu', 'body', {
        value: JSON.stringify({ id: 'file.newTaskTab' }),
      })
    ),
    true
  )
  await control.command('waitFor', activeTab)
  const tabId = await control.command('getAttribute', activeTab, { value: 'data-testid' })
  const task = `[data-testid="${tabId}"]`
  await createSingleRootLocalProject(control, workspacePath, 'close-shortcut')
  await verifyTerminalCloseOrder(control, platform, modifier)

  const dialog = '[data-testid="projects-create-button-menu"]'
  const localOption = `${dialog} [data-testid="project-create-local-option"]`
  await control.command('clickWhenEnabled', '[data-testid="projects-create-button"]', {
    visible: true,
  })
  await control.command('waitFor', localOption, { visible: true })
  await control.command('nativePress', localOption, { key: `${modifier}+W` })
  await control.command('waitFor', dialog, { visible: false })
  assert.equal(await control.command('getAttribute', task, { value: 'aria-selected' }), 'true')

  await control.command('nativePress', `${task}[aria-selected="true"]`, { key: `${modifier}+W` })
  await control.command('waitFor', task, { visible: false })
  assert.equal(Number(await control.command('getElementCount', task)), 0)
  await verifyMainTaskCloseShortcut(control, `${modifier}+W`)
}

async function verifyMainTaskCloseShortcut(control, key) {
  const mainTab = '[data-testid="workspace-tab-select-fixed-task"]'
  const home = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-empty-composer-frame"]`
  const input = `${home} [data-testid="chat-message-input"]`
  await control.command('clickWhenEnabled', mainTab)
  await control.command('waitFor', `${mainTab}[aria-selected="true"]`)
  await control.command('waitFor', input, { visible: true })
  const readyCount = control.readyCount
  if (process.env.WEWORK_E2E_WITHOUT_CODEX !== '1') {
    control.setScenario('fresh_chat')
    await selectE2EModel(control)
    await sendPrompt(control, ACTIVE_COMPOSER_SELECTOR, FRESH_CHAT_PROMPT)
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      {
        text: FRESH_CHAT_COMPLETION_TEXT,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, { key })
    await control.command('waitFor', input, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
    const windowState = JSON.parse(await control.command('getNativeWindowState', 'body'))
    assert.ok(windowState.visible && !windowState.minimized, 'Leaving a chat hid the window')
    assert.equal(await control.command('getAttribute', mainTab, { value: 'aria-selected' }), 'true')
    console.info(`[tray-lifecycle] ${key} returned from a conversation to the new chat composer`)
  }

  // The first close in this checkpoint already confirmed the close-to-tray preference.
  await control.command('nativePress', input, { key })
  await waitForWindowState(
    control,
    state => !state.visible,
    `${key} on new chat did not hide the main window`,
    DEFAULT_STEP_TIMEOUT_MS
  )
  await control.command('activateTray', 'body', { value: JSON.stringify({ type: 'click' }) })
  await waitForWindowState(
    control,
    state => state.visible && !state.minimized,
    'The tray did not restore the main window after the close shortcut',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await control.command('waitFor', input, { visible: true })
  assert.equal(control.readyCount, readyCount, 'Closing to tray reloaded the renderer')
  console.info(`[tray-lifecycle] ${key} on new chat closed to tray and restored without a reload`)
}

async function waitForRoute(control, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = ''
  while (Date.now() < deadline) {
    latest = await control.command('getRoute', 'body')
    if (latest === expected) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`Expected route ${expected}, received ${latest}`)
}

export async function createDesktopScenario({
  appIdentifier,
  captureScreenshot,
  uiTimeoutMs,
  workspacePath,
}) {
  let restartDesktopApp
  return {
    supportsWithoutCodex: true,
    appEnvironment: { WEWORK_E2E_STARTUP_SPLASH_HOLD_MS: '6000' },
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },
    handleHttp(request, response, url) {
      if (request.method !== 'GET' || url.pathname !== shortcutPage) return false
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><title>Shortcut probe</title><body>Keyboard target<script>
        window.shortcutProbe = 'ready'
        addEventListener('keydown', event => {
          if (event.isTrusted && event.code === 'KeyX' && document.hasFocus()) {
            window.shortcutProbe = 'focused'
          }
        })
      </script></body>`)
      return true
    },
    async verify(control) {
      await waitForClosedStartupSplash(control, uiTimeoutMs)
      // Native fixture sizes must work even on a shorter macOS display.
      const originalWindowSize = await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 1280, height: 1200 }),
      })
      await control.command('setMainWindowSize', 'body', { value: originalWindowSize })
      const tray = JSON.parse(await control.command('getTraySnapshot', 'body'))
      assert.equal(tray.created, true, 'The Electron Tray was not created')
      assert.match(
        tray.guid,
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        'The Electron Tray did not expose a persistent application GUID'
      )
      assert.ok(
        tray.menu.some(item => item.id === 'settings'),
        'The Electron Tray did not expose Settings'
      )
      assert.ok(
        tray.menu.some(item => item.id === 'quit'),
        'The Electron Tray did not expose Quit'
      )

      assert.equal(
        JSON.parse(
          await control.command('activateTray', 'body', {
            value: JSON.stringify({ type: 'menu-item', menuItemId: 'settings' }),
          })
        ),
        true,
        'The Electron Tray Settings action was not activated'
      )
      await waitForRoute(control, '/settings', uiTimeoutMs)

      const readyCountBeforeClose = control.readyCount
      await control.command('requestMainWindowClose', 'body')
      await control.command('waitFor', '[data-testid="runtime-task-close-confirm-overlay"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', '[data-testid="runtime-task-close-confirm-button"]')
      const hidden = await waitForWindowState(
        control,
        state => !state.visible,
        'Confirming close-to-tray did not hide the Electron window',
        uiTimeoutMs
      )
      if (hidden.platform === 'darwin') {
        assert.equal(hidden.dockVisible, false, 'Closing to Tray did not hide the macOS Dock icon')
      }

      await control.command('activateTray', 'body', {
        value: JSON.stringify({ type: 'click' }),
      })
      const restored = await waitForWindowState(
        control,
        state => state.visible && !state.minimized,
        'Clicking the Electron Tray did not restore the main window',
        uiTimeoutMs
      )
      if (restored.platform === 'darwin') {
        assert.equal(restored.dockVisible, true, 'Restoring from Tray did not show the Dock icon')
      }
      await waitForRoute(control, '/settings', uiTimeoutMs)
      assert.equal(
        control.readyCount,
        readyCountBeforeClose,
        'Restoring a hidden window unnecessarily reloaded its renderer'
      )
      await captureScreenshot(control, 'tray-lifecycle-restored.png', 'body')
      if (restored.platform === 'darwin' || restored.platform === 'win32') {
        await verifyWorkspaceCloseShortcut(control, workspacePath, restored.platform)
      }
      if (restored.platform === 'darwin') {
        await verifyTrayPositionPersistence(control, appIdentifier, restartDesktopApp)
      }
    },

    diagnostics() {
      return { trayLifecycle: true }
    },
  }
}
