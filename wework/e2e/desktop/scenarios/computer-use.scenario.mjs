import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitForValue } from '../modules/wait.mjs'
import { verifyComputerUseHostMenu } from '../modules/computer-use-host-menu.mjs'
import { verifyComputerUseCancellation } from '../modules/computer-use-cancellation.mjs'
import { createComputerUseLateEnable } from '../modules/computer-use-late-enable.mjs'
import {
  verifyComputerUseConversation,
  verifyComputerUseScriptState,
} from '../modules/computer-use-script-state.mjs'
import {
  revokeComputerUseApp,
  verifyComputerUseAppAccess,
  verifyComputerUsePreview,
  workbenchWindow,
} from '../modules/computer-use-preview.mjs'

const PAGE_SELECTOR = '[data-testid="computer-use-settings-page"]'
const TOGGLE_SELECTOR = '[data-testid="computer-use-enabled-toggle"]'
const RUNTIME_FILE = 'computer-use-bridge.json'
const WORKBENCH_READY_TIMEOUT_MS = 180_000

async function waitForAttribute(control, selector, name, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = null
  while (Date.now() < deadline) {
    latest = await control.command('getAttribute', selector, { value: name })
    if (latest === expected) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`${selector} ${name} did not become ${expected}; latest=${latest}`)
}

async function readRuntimeRecord(executorHome, timeoutMs) {
  const path = join(executorHome, 'runtime', RUNTIME_FILE)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const contents = await readFile(path, 'utf8').catch(() => '')
    if (contents) return JSON.parse(contents)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return null
}

/** Exercise the live permission state without asking the OS to change any grants. */
async function verifyPermissionGuide(control, timeoutMs) {
  const guide = async value =>
    JSON.parse(await control.command('computerUsePanel', 'body', { value }))
  const trigger = '[data-testid="computer-use-permission-guide-toggle"]'
  const request = '[data-testid="computer-use-request-permissions"]'
  await control.command('scrollIntoView', trigger)
  await control.command('waitFor', trigger, { visible: true, timeoutMs })
  const missing = Number(await control.command('getElementCount', request)) > 0
  await waitForAttribute(control, trigger, 'aria-expanded', String(missing), timeoutMs)
  if (missing) {
    await control.command('waitFor', request, { enabled: true, visible: true, timeoutMs })
    const setup = '[data-testid="computer-use-setup"]'
    const dialog = '[data-testid="computer-use-setup-dialog"]'
    await control.command('clickWhenEnabled', setup)
    await control.command('waitFor', dialog, { visible: true, timeoutMs })
    for (const permission of ['control', 'recording']) {
      await control.command('waitFor', `[data-testid="computer-use-setup-${permission}"]`, {
        visible: true,
        timeoutMs,
      })
    }
    const allowControl = '[data-testid="computer-use-setup-allow-control"]'
    const controlMissing = Number(await control.command('getElementCount', allowControl)) > 0
    const allow = controlMissing
      ? allowControl
      : '[data-testid="computer-use-setup-allow-recording"]'
    await control.command('focusMainWindow', 'body')
    await control.command('clickWhenEnabled', allow)
    const panel = await waitForValue(
      () => guide('inspect-guide'),
      state => state.visible && state.draggable,
      'Allow did not open the guide',
      5000
    )
    assert.equal(panel.permission, controlMissing ? 'accessibility' : 'screenRecording')
    assert.equal(panel.stepCount, 5)
    assert.equal(panel.highlighted, '3')
    assert.equal(panel.granted, false)
    assert.equal(panel.focused, false)
    await guide('select-guide-step')
    const selected = await waitForValue(
      () => guide('inspect-guide'),
      state => state.highlighted === '1',
      'The selected step did not highlight',
      1500
    )
    assert.equal(selected.granted, false, 'Selecting a step must not change permission')
    await guide('close-guide')
    await waitForValue(
      async () => JSON.parse(await control.command('getWindowFocusSnapshot', 'body')),
      state => state.mainFocused,
      'Back did not return focus to setup',
      2000
    )
    await control.command('waitFor', allow, { enabled: true, visible: true, timeoutMs })
    await control.command('click', '[data-testid="computer-use-setup-close"]')
    await control.command('waitFor', dialog, { visible: false, timeoutMs })
  }
  const reveal = '[data-testid="computer-use-reveal-permission-app"]'
  for (const open of [!missing, missing, !missing, missing]) {
    await control.command('scrollIntoView', trigger)
    await control.command('click', trigger)
    await waitForAttribute(control, trigger, 'aria-expanded', String(open), timeoutMs)
    await control.command('waitFor', reveal, { visible: open, timeoutMs })
    if (open) {
      for (const kind of ['accessibility', 'screen-recording']) {
        const button = `[data-testid="computer-use-open-${kind}-settings-button"]`
        await control.command('scrollIntoView', button)
        await control.command('waitFor', button, { visible: true, enabled: true, timeoutMs })
        await control.command('focusMainWindow', 'body')
        await control.command('click', button)
        const panel = await waitForValue(
          () => guide('inspect-guide'),
          state => state.visible && state.draggable,
          'Missing ' + kind + ' guide or its app icon',
          5000
        )
        assert.equal(panel.permission, kind === 'accessibility' ? kind : 'screenRecording')
        assert.equal(panel.canReveal, true, 'The app row must offer a clickable Finder action')
        assert.equal(panel.canCopyPath, true, 'The guide must support the system file picker')
        assert.equal(panel.canFinish, panel.granted, 'Done must be available only after access')
        assert.equal(panel.focused, false, 'The guide took focus from System Settings')
        assert.equal(panel.fits, true, 'The guide content overflowed the panel')
        await guide('close-guide')
        await waitForValue(
          () => guide('inspect-guide'),
          state => !state.visible,
          'Guide did not close',
          1500
        )
        await control.command('focusMainWindow', 'body')
      }
    }
  }
}

async function verifyBridge(record) {
  const response = await fetch(`http://${record.address}/computer`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${record.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ action: 'listTools' }),
  })
  const body = await response.json()
  assert.equal(response.ok, true, `Computer use bridge returned HTTP ${response.status}`)
  assert.equal(body.ok, true, `Computer use bridge failed: ${JSON.stringify(body)}`)
  assert.ok(
    body.data.some(tool => tool.name === 'list_apps'),
    'CUA did not publish the expected desktop application tool'
  )
}

async function waitForRuntimeRecordRemoved(executorHome, timeoutMs) {
  const path = join(executorHome, 'runtime', RUNTIME_FILE)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (
      await access(path)
        .then(() => false)
        .catch(() => true)
    )
      return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail('Disabled computer use left its private bridge record on disk')
}

async function assertBridgeStopped(record) {
  if (!record) return
  await assert.rejects(
    fetch(`http://${record.address}/computer`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${record.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'listTools' }),
      signal: AbortSignal.timeout(1_000),
    }),
    'Disabled computer use left its private bridge reachable'
  )
}

/** Kill the actual native worker and recover through the existing settings UI. */
export async function verifyDriverCrashRecovery(control, runtime, executorHome, timeoutMs) {
  const snapshot = JSON.parse(await control.command('getOwnedProcessSnapshot', 'body'))
  assert.equal(snapshot.applicationPid, runtime.pid, 'Process diagnostics must belong to this host')
  const workers = snapshot.processes.filter(
    candidate =>
      candidate.parentPid === runtime.pid &&
      candidate.detail?.includes('computer-use-driver-worker.js')
  )
  assert.equal(workers.length, 1, 'Expected one native worker owned by the Wework main process')
  assert.notEqual(workers[0].pid, runtime.pid, 'Native tools must run outside the main process')
  process.kill(workers[0].pid, 'SIGKILL')

  await control.command('waitFor', '[data-testid="computer-use-settings-error"]', { timeoutMs })
  await waitForRuntimeRecordRemoved(executorHome, timeoutMs)
  await assertBridgeStopped(runtime)
  await control.command('waitFor', '[data-testid="app-shell"]', { timeoutMs })

  await control.command('click', TOGGLE_SELECTOR)
  await control.command('waitFor', TOGGLE_SELECTOR, { timeoutMs })
  await waitForAttribute(control, TOGGLE_SELECTOR, 'aria-checked', 'false', timeoutMs)
  await control.command('click', TOGGLE_SELECTOR)
  await control.command('waitFor', TOGGLE_SELECTOR, { timeoutMs })
  await waitForAttribute(control, TOGGLE_SELECTOR, 'aria-checked', 'true', timeoutMs)
  const recovered = await readRuntimeRecord(executorHome, timeoutMs)
  assert.ok(recovered, 'Re-enabling computer use did not restore its private bridge')
  assert.equal(recovered.pid, runtime.pid, 'Native worker failure restarted the main application')
  assert.ok(recovered.token !== runtime.token, 'A recovered bridge reused old authorization')
  await verifyBridge(recovered)
  console.log('[computer-use] Real native worker termination, cleanup, and recovery verified')
  return recovered
}

export function createDesktopScenario(options) {
  const { captureScreenshot, executorHome, uiTimeoutMs, workbenchReadyTimeoutMs } = options
  const lateEnable = createComputerUseLateEnable(options)
  let executorBinary
  return {
    setExecutorBinary(binary) {
      executorBinary = binary
    },
    handleHttp: lateEnable.handleHttp,

    async verify(control) {
      await control.command('waitFor', '[data-testid="app-shell"]', {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await control.command('navigate', 'body', { value: '/settings/computer-use' })
      await control.command('waitFor', PAGE_SELECTOR, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', TOGGLE_SELECTOR, { timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="computer-use-settings-error"]')
        ),
        0,
        'Computer use failed to load its native driver'
      )

      const nativeState = JSON.parse(await control.command('getNativeWindowState', 'body'))
      if (!['darwin', 'linux', 'win32'].includes(nativeState.platform)) {
        return
      }

      await control.command('ensureLocalModelCatalogReady', 'body', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await lateEnable.prepare(control)
      await control.command('click', TOGGLE_SELECTOR)
      await control.command('waitFor', TOGGLE_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForAttribute(control, TOGGLE_SELECTOR, 'aria-checked', 'true', uiTimeoutMs)

      await control.command('navigate', 'body', { value: '/' })
      await control.command('navigate', 'body', { value: '/settings/computer-use' })
      await control.command('waitFor', TOGGLE_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForAttribute(control, TOGGLE_SELECTOR, 'aria-checked', 'true', uiTimeoutMs)

      if (nativeState.platform === 'darwin') await verifyPermissionGuide(control, uiTimeoutMs)
      let runtime = await readRuntimeRecord(
        executorHome,
        nativeState.platform === 'darwin' ? 1_000 : uiTimeoutMs
      )
      const appAccess = ['darwin', 'win32'].includes(nativeState.platform)
      if (runtime) {
        await verifyBridge(runtime)
        const target = await workbenchWindow(control, runtime)
        if (appAccess)
          await verifyComputerUseConversation(
            control,
            executorBinary,
            join(executorHome, 'runtime', RUNTIME_FILE),
            target,
            uiTimeoutMs
          )
        if (appAccess) await verifyComputerUseAppAccess(control, runtime, uiTimeoutMs, target)
        await verifyComputerUseScriptState({
          executorBinary,
          recordPath: join(executorHome, 'runtime', RUNTIME_FILE),
          target,
          timeoutMs: uiTimeoutMs,
        })
        await lateEnable.verify(control, runtime)
        runtime = await verifyDriverCrashRecovery(control, runtime, executorHome, uiTimeoutMs)
        await lateEnable.verify(control, runtime, true)
      }
      if (runtime && nativeState.platform === 'darwin') {
        await verifyComputerUseHostMenu(control, runtime, uiTimeoutMs, captureScreenshot)
      }
      if (runtime) await verifyComputerUseCancellation(control, runtime, uiTimeoutMs)
      if (nativeState.platform !== 'darwin') {
        assert.ok(runtime, 'Enabled computer use did not publish its private bridge')
      }
      await verifyComputerUsePreview(control, runtime, uiTimeoutMs, nativeState.platform)
      if (runtime && appAccess) await revokeComputerUseApp(control, uiTimeoutMs)

      await captureScreenshot(control, 'computer-use-settings.png', PAGE_SELECTOR)
      await control.command('click', TOGGLE_SELECTOR)
      await control.command('waitFor', TOGGLE_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForAttribute(control, TOGGLE_SELECTOR, 'aria-checked', 'false', uiTimeoutMs)
      await waitForRuntimeRecordRemoved(executorHome, uiTimeoutMs)
      await assertBridgeStopped(runtime)
      if (runtime) await lateEnable.verifyDisabled(control)

      await control.command('navigate', 'body', { value: '/' })
      await control.command('navigate', 'body', { value: '/settings/computer-use' })
      await control.command('waitFor', TOGGLE_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForAttribute(control, TOGGLE_SELECTOR, 'aria-checked', 'false', uiTimeoutMs)
    },

    diagnostics() {
      return { computerUse: true, lateEnable: lateEnable?.diagnostics() }
    },
  }
}
