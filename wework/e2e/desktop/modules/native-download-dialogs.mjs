import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const ACTIVE_WEBVIEW_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"] [data-testid="workspace-browser-electron-webview-placeholder"]'
const POPUP_MENU_WINDOW_TYPES = new Set([
  '_NET_WM_WINDOW_TYPE_POPUP_MENU',
  '_NET_WM_WINDOW_TYPE_MENU',
  '_NET_WM_WINDOW_TYPE_DROPDOWN_MENU',
])

let diagnosticSequence = 0

const windowsHelper = fileURLToPath(new URL('./windows-download-dialog.ps1', import.meta.url))
let nativeAssembly

// Compile the Win32 bindings once per test process, outside the observation window.
// Each invocation still checks the live owner PID, including after a browser restart.
async function compileWindowsInput() {
  const directory = mkdtempSync(join(tmpdir(), 'wework-dialog-'))
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }))
  const assembly = join(directory, 'DownloadDialogInput.dll')
  await execute(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      windowsHelper,
      '-Action',
      'compile',
      '-AssemblyPath',
      assembly,
    ],
    { timeout: 6_000 }
  ).catch(error => {
    if (!error.killed) throw error
    throw new Error('Windows native input compilation timed out after 6000ms', { cause: error })
  })
  return assembly
}

async function windowsDownloadDialog(control, action, { timeoutMs, signal, args = [], env = {} }) {
  nativeAssembly ??= compileWindowsInput()
  const assembly = await nativeAssembly
  const processTimeout = timeoutMs + 4_000
  const { stdout } = await execute(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      windowsHelper,
      '-AssemblyPath',
      assembly,
      '-AppProcessId',
      String(control.applicationProcessId),
      '-Action',
      action,
      '-TimeoutMs',
      String(timeoutMs),
      ...args,
    ],
    {
      encoding: 'utf8',
      timeout: processTimeout,
      signal,
      env: {
        ...process.env,
        WEWORK_E2E_DOWNLOAD_FIXTURE_ORIGIN: new URL(control.url).origin,
        ...env,
      },
    }
  ).catch(error => {
    if (!error.killed || signal?.aborted) throw error
    const stage =
      error.stderr?.match(/dialog-stage:[a-z]+@\d+ms/g)?.join(', ') || 'no stage reported'
    throw new Error(
      `Windows native download dialog ${action} timed out after ${processTimeout}ms (${stage})`,
      {
        cause: error,
      }
    )
  })
  return stdout.trim() ? JSON.parse(stdout) : undefined
}

function downloadDialogsForApp(control, timeoutMs = 2_000) {
  return process.platform === 'win32'
    ? windowsDownloadDialog(control, 'list', { timeoutMs })
    : listVisibleDialogsForPid(control.applicationProcessId, timeoutMs)
}

export function moveWindowsWindowPointer(control, { x, y }, click = false) {
  return windowsDownloadDialog(control, click ? 'click-pointer' : 'move-pointer', {
    timeoutMs: 2_000,
    args: ['-X', String(Math.round(x)), '-Y', String(Math.round(y))],
  })
}

function isVanishedX11Window(error) {
  return error?.code === 1 && /BadWindow \(invalid Window parameter\)/.test(error.stderr ?? '')
}

function isEmptyXdotoolSearch(error) {
  return error?.code === 1 && !(error.stderr ?? '').trim()
}

function isInterruptedXdotoolSearch(error) {
  const stderr = error?.stderr ?? ''
  return (
    isVanishedX11Window(error) ||
    (error?.code === 1 &&
      /BadDrawable \(invalid Pixmap or Window parameter\)/.test(stderr) &&
      /\(X_GetGeometry\)/.test(stderr))
  )
}

async function xdotoolSearch(args, timeoutMs) {
  const deadline = performance.now() + timeoutMs
  let timeout = timeoutMs
  while (true) {
    try {
      const { stdout } = await execute('xdotool', ['search', ...args], {
        encoding: 'utf8',
        timeout,
      })
      return stdout.trim().split(/\s+/).filter(Boolean)
    } catch (error) {
      if (isEmptyXdotoolSearch(error)) return []
      timeout = Math.ceil(deadline - performance.now())
      if (!isInterruptedXdotoolSearch(error) || timeout <= 0) throw error
    }
  }
}

async function readWindowProperties(windowId, timeoutMs) {
  try {
    const { stdout } = await execute(
      'xprop',
      [
        '-id',
        windowId,
        '_NET_WM_WINDOW_TYPE',
        '_NET_WM_NAME',
        'WM_NAME',
        'WM_CLASS',
        '_NET_WM_PID',
      ],
      { encoding: 'utf8', timeout: timeoutMs }
    )
    const typeLine = stdout.match(/_NET_WM_WINDOW_TYPE\(ATOM\)\s*=\s*(.+)/)?.[1] ?? ''
    const utf8Name = stdout.match(/_NET_WM_NAME\(UTF8_STRING\)\s*=\s*"(.*)"/)?.[1]
    const wmName = stdout.match(/WM_NAME\(STRING\)\s*=\s*"(.*)"/)?.[1]
    const pidText = stdout.match(/_NET_WM_PID\(CARDINAL\)\s*=\s*(\d+)/)?.[1]
    return {
      windowId,
      types: typeLine
        .split(',')
        .map(part => part.trim())
        .filter(Boolean),
      title: utf8Name ?? wmName ?? '',
      pid: pidText ? Number(pidText) : null,
      raw: stdout,
    }
  } catch (error) {
    if (isVanishedX11Window(error)) return null
    if (error?.code === 1 && /BadWindow|no such window/i.test(error.stderr ?? '')) return null
    throw error
  }
}

async function listVisibleWindowsForPid(pid, timeoutMs = 2_000) {
  return xdotoolSearch(['--all', '--onlyvisible', '--pid', String(pid)], timeoutMs)
}

async function listVisiblePopupMenus(pid, timeoutMs = 2_000) {
  const candidates = new Set([
    ...(await listVisibleWindowsForPid(pid, timeoutMs)),
    ...(await xdotoolSearch(['--all', '--onlyvisible', '--classname', '.'], timeoutMs)),
  ])
  const results = []
  for (const windowId of candidates) {
    const props = await readWindowProperties(windowId, timeoutMs)
    if (props?.types.some(type => POPUP_MENU_WINDOW_TYPES.has(type))) {
      results.push(windowId)
    }
  }
  return results
}

export async function listVisibleDialogsForPid(pid, timeoutMs = 2_000) {
  const windows = await listVisibleWindowsForPid(pid, timeoutMs)
  const dialogs = []
  for (const windowId of windows) {
    const props = await readWindowProperties(windowId, timeoutMs)
    if (props?.types.includes('_NET_WM_WINDOW_TYPE_DIALOG')) {
      dialogs.push(props)
    }
  }
  return dialogs
}

async function findMainWindowForPid(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const windows = await listVisibleWindowsForPid(pid, 2_000)
    for (const windowId of windows) {
      const props = await readWindowProperties(windowId, 1_500)
      if (!props) continue
      if (
        props.types.includes('_NET_WM_WINDOW_TYPE_NORMAL') ||
        (!props.types.includes('_NET_WM_WINDOW_TYPE_DIALOG') &&
          !props.types.includes('_NET_WM_WINDOW_TYPE_POPUP_MENU'))
      ) {
        return windowId
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for visible Electron main window for pid ${pid}`)
}

export async function activateLinuxMainWindow(control, timeoutMs = 5_000) {
  const pid = control.applicationProcessId
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'An isolated Electron PID is required')
  await control.command('focusMainWindow', 'body')
  const windowId = await findMainWindowForPid(pid, timeoutMs)
  await execute('xdotool', ['windowactivate', '--sync', windowId], {
    encoding: 'utf8',
    timeout: 3_000,
  })
  return windowId
}

export async function moveLinuxWindowPointer(windowId, { x, y }, clickButton) {
  const args = ['mousemove', '--window', windowId, String(Math.round(x)), String(Math.round(y))]
  if (clickButton !== undefined) args.push('click', '--clearmodifiers', String(clickButton))
  await execute('xdotool', args, { encoding: 'utf8', timeout: 3_000 })
  if (clickButton !== undefined) {
    try {
      const { stdout } = await execute(
        'xdotool',
        ['getactivewindow', 'getmouselocation', '--shell'],
        { encoding: 'utf8', timeout: 1_000 }
      )
      console.info('[desktop-e2e-native-click]', {
        windowId,
        x,
        y,
        clickButton,
        state: stdout.trim(),
      })
    } catch (error) {
      console.info('[desktop-e2e-native-click]', {
        windowId,
        x,
        y,
        clickButton,
        error: String(error),
      })
    }
  }
}

export async function inspectLinuxPointer(windowId) {
  const [{ stdout: activeWindow }, { stdout: location }] = await Promise.all([
    execute('xdotool', ['getactivewindow'], { encoding: 'utf8', timeout: 1_000 }),
    execute('xdotool', ['getmouselocation', '--shell'], { encoding: 'utf8', timeout: 1_000 }),
  ])
  return {
    windowId,
    activeWindow: activeWindow.trim(),
    state: location.trim(),
    capturedAt: new Date().toISOString(),
  }
}

export async function pressLinuxPointer(button = 1) {
  await execute('xdotool', ['mousedown', '--clearmodifiers', String(button)], {
    encoding: 'utf8',
    timeout: 3_000,
  })
}

export async function releaseLinuxPointer(button = 1) {
  await execute('xdotool', ['mouseup', '--clearmodifiers', String(button)], {
    encoding: 'utf8',
    timeout: 3_000,
  })
}

export async function clickLinuxPointer(button = 1, waitForPress) {
  const options = { encoding: 'utf8', timeout: 3_000 }
  const number = String(button)
  if (!waitForPress) {
    await execute('xdotool', ['click', '--clearmodifiers', number], options)
    return
  }
  try {
    await execute('xdotool', ['mousedown', number], options)
    await waitForPress()
  } finally {
    await execute('xdotool', ['mouseup', number], options)
  }
}

async function captureNativeDiagnostics(pid, resultDir, stepName, targetWindowId = null) {
  const diagnostics = { pid, stepName, windows: [], screenshot: null }
  try {
    const candidateIds = new Set([
      ...(await listVisibleWindowsForPid(pid, 2_000)),
      ...(await xdotoolSearch(['--all', '--onlyvisible', '--classname', '.'], 2_000)),
    ])
    for (const windowId of candidateIds) {
      const props = await readWindowProperties(windowId, 1_500)
      if (props) {
        diagnostics.windows.push({
          windowId: props.windowId,
          pid: props.pid,
          title: props.title,
          types: props.types,
        })
      }
    }
  } catch (error) {
    diagnostics.windowLookupError = String(error)
  }
  if (resultDir) {
    const screenshotPath = join(
      resultDir,
      `native-download-dialog-${++diagnosticSequence}-${stepName.replace(/[^a-z0-9_-]/gi, '-')}.png`
    )
    try {
      await execute('import', ['-window', targetWindowId ?? 'root', screenshotPath], {
        encoding: 'utf8',
        timeout: 2_000,
      })
      diagnostics.screenshot = screenshotPath
    } catch {
      // ImageMagick import may not be available in every environment.
    }
  }
  console.error('[native-download-dialog-diagnostics]', JSON.stringify(diagnostics))
  return diagnostics
}

async function waitForWindowToClose(pid, windowId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const visible = await listVisibleWindowsForPid(pid, 2_000)
    if (!visible.includes(windowId)) return true
    await new Promise(resolve => setTimeout(resolve, 80))
  }
  return false
}

export async function assertNoNativeSaveDialog(control, existingDialogIds = new Set()) {
  if (!['linux', 'win32'].includes(process.platform)) return
  const dialogs = await downloadDialogsForApp(control)
  const unexpected = dialogs.filter(dialog => !existingDialogIds.has(dialog.windowId))
  assert.deepEqual(
    unexpected.map(dialog => ({ windowId: dialog.windowId, title: dialog.title })),
    [],
    'Unexpected native save dialog appeared during direct download'
  )
}

export async function triggerEmbeddedBrowserContextMenuItem({
  bridgeCall,
  control,
  downCount,
  windowsMenuLabels,
  resultDir,
  stepName,
  targetSelector,
  timeoutMs = 8_000,
}) {
  const pid = control.applicationProcessId
  const onWindows = process.platform === 'win32'
  if (onWindows) await control.command('focusMainWindow', 'body')
  const mainWindowId = onWindows ? null : await activateLinuxMainWindow(control, timeoutMs)

  const webviewMetrics = JSON.parse(
    await control.command('getElementMetrics', ACTIVE_WEBVIEW_SELECTOR)
  )
  assert.equal(
    webviewMetrics.length,
    1,
    `Expected exactly one active embedded browser webview for ${stepName}`
  )
  const webviewRect = webviewMetrics[0]

  const elementEval = await bridgeCall({
    action: 'evaluate',
    expression: `(() => {
      const element = document.querySelector(${JSON.stringify(targetSelector)})
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    })()`,
    timeoutMs: 5_000,
  })
  const elementRect = elementEval?.value ?? elementEval?.result ?? null
  assert.ok(
    elementRect && elementRect.width > 0 && elementRect.height > 0,
    `Failed to resolve embedded browser target rect for ${targetSelector}: ${JSON.stringify(elementEval)}`
  )

  const x = Math.round(webviewRect.left + elementRect.left + elementRect.width / 2)
  const y = Math.round(webviewRect.top + elementRect.top + elementRect.height / 2)
  if (onWindows) {
    assert.ok(windowsMenuLabels?.length, 'The native menu item must have a Windows label')
    await bridgeCall({
      action: 'evaluate',
      expression: `(() => {
        window.__e2eDownloadContextTarget = null
        window.addEventListener('contextmenu', event => {
          window.__e2eDownloadContextTarget = {
            id: event.target?.id, tag: event.target?.tagName,
            x: event.clientX, y: event.clientY, trusted: event.isTrusted,
          }
        }, { once: true, capture: true })
      })()`,
      timeoutMs: 5_000,
    })
    try {
      return await windowsDownloadDialog(control, 'context-menu', {
        timeoutMs,
        args: ['-X', String(x), '-Y', String(y)],
        env: { WEWORK_E2E_DOWNLOAD_MENU_LABELS: JSON.stringify(windowsMenuLabels) },
      })
    } catch (error) {
      const hit = await bridgeCall({
        action: 'evaluate',
        expression: 'window.__e2eDownloadContextTarget',
        timeoutMs: 5_000,
      }).catch(diagnosticError => ({ error: diagnosticError.message }))
      throw new Error(
        `Native menu for ${targetSelector} received guest event ${JSON.stringify(hit)}: ${error.message}`,
        { cause: error }
      )
    }
  }
  const existingPopups = new Set(await listVisiblePopupMenus(pid))

  await moveLinuxWindowPointer(mainWindowId, { x, y }, 3)

  const menuDeadline = Date.now() + Math.min(timeoutMs, 5_000)
  let menuWindowId = null
  while (Date.now() < menuDeadline) {
    const popups = await listVisiblePopupMenus(pid, 1_500)
    const created = popups.find(windowId => !existingPopups.has(windowId))
    if (created) {
      menuWindowId = created
      break
    }
    await new Promise(resolve => setTimeout(resolve, 80))
  }
  if (!menuWindowId) {
    const diagnostics = await captureNativeDiagnostics(pid, resultDir, `${stepName}-menu`)
    throw new Error(
      `Timed out waiting for native embedded-browser context menu (${stepName}) at (${x}, ${y}): ${JSON.stringify(diagnostics)}`
    )
  }

  const keys = [...Array.from({ length: downCount }, () => 'Down'), 'Return']
  await execute('xdotool', ['key', '--clearmodifiers', '--delay', '50', ...keys], {
    encoding: 'utf8',
    timeout: 4_000,
  })

  const closeDeadline = Date.now() + 4_000
  while (Date.now() < closeDeadline) {
    const popups = await listVisiblePopupMenus(pid, 1_500)
    if (!popups.includes(menuWindowId)) return { menuWindowId, x, y }
    await new Promise(resolve => setTimeout(resolve, 80))
  }
  const diagnostics = await captureNativeDiagnostics(
    pid,
    resultDir,
    `${stepName}-menu-stuck`,
    menuWindowId
  )
  throw new Error(
    `Native context menu did not close after selecting item (${stepName}): ${JSON.stringify(diagnostics)}`
  )
}

async function handleNativeSaveDialogWindow({
  action,
  existingDialogIds,
  pid,
  resultDir,
  savePath,
  signal,
  stepName,
  timeoutMs,
}) {
  const appearDeadline = Date.now() + timeoutMs
  let dialog = null
  while (Date.now() < appearDeadline) {
    if (signal.aborted) return null
    const visibleDialogs = await listVisibleDialogsForPid(pid, 1_500)
    const created = visibleDialogs.find(candidate => !existingDialogIds.has(candidate.windowId))
    if (created) {
      dialog = created
      break
    }
    await new Promise(resolve => setTimeout(resolve, 80))
  }

  if (signal.aborted) return null
  if (!dialog) {
    const diagnostics = await captureNativeDiagnostics(pid, resultDir, `${stepName}-missing`)
    throw new Error(
      `Timed out waiting for native OS save dialog (${stepName}): ${JSON.stringify(diagnostics)}`
    )
  }

  await execute('xdotool', ['windowactivate', '--sync', dialog.windowId], {
    encoding: 'utf8',
    timeout: 3_000,
  })
  await execute('xdotool', ['windowfocus', '--sync', dialog.windowId], {
    encoding: 'utf8',
    timeout: 3_000,
  })

  if (action === 'cancel') {
    await execute('xdotool', ['key', '--clearmodifiers', 'Escape'], {
      encoding: 'utf8',
      timeout: 3_000,
    })
    let closed = await waitForWindowToClose(pid, dialog.windowId, 2_000)
    if (!closed) {
      await execute('xdotool', ['key', '--clearmodifiers', 'Escape'], {
        encoding: 'utf8',
        timeout: 3_000,
      })
      closed = await waitForWindowToClose(pid, dialog.windowId, 3_000)
    }
    if (!closed) {
      const diagnostics = await captureNativeDiagnostics(
        pid,
        resultDir,
        `${stepName}-cancel-stuck`,
        dialog.windowId
      )
      throw new Error(
        `Native OS save dialog did not close after Escape (${stepName}): ${JSON.stringify(diagnostics)}`
      )
    }
    return dialog
  }

  if (savePath) {
    await execute('xdotool', ['key', '--clearmodifiers', 'ctrl+l'], {
      encoding: 'utf8',
      timeout: 3_000,
    })
    await execute('xdotool', ['key', '--clearmodifiers', 'ctrl+a', 'BackSpace'], {
      encoding: 'utf8',
      timeout: 3_000,
    })
    await execute('xdotool', ['type', '--clearmodifiers', '--delay', '5', '--', savePath], {
      encoding: 'utf8',
      timeout: 5_000,
    })
  }

  await execute('xdotool', ['key', '--clearmodifiers', 'Return'], {
    encoding: 'utf8',
    timeout: 3_000,
  })
  let closed = await waitForWindowToClose(pid, dialog.windowId, 1_500)
  if (!closed) {
    await execute('xdotool', ['key', '--clearmodifiers', 'Return'], {
      encoding: 'utf8',
      timeout: 3_000,
    })
    closed = await waitForWindowToClose(pid, dialog.windowId, 2_000)
  }
  if (!closed) {
    await execute('xdotool', ['key', '--clearmodifiers', 'alt+s'], {
      encoding: 'utf8',
      timeout: 3_000,
    })
    closed = await waitForWindowToClose(pid, dialog.windowId, 2_500)
  }
  if (!closed) {
    const diagnostics = await captureNativeDiagnostics(
      pid,
      resultDir,
      `${stepName}-save-stuck`,
      dialog.windowId
    )
    throw new Error(
      `Native OS save dialog did not close after confirming save (${stepName}): ${JSON.stringify(diagnostics)}`
    )
  }
  return dialog
}

export async function withNativeSaveDialog(
  control,
  triggerDownload,
  { action, savePath = null, suggestedName, resultDir = null, stepName, timeoutMs = 10_000 }
) {
  assert.ok(
    ['linux', 'win32'].includes(process.platform),
    'Native save-dialog E2E automation requires Linux or Windows'
  )
  const pid = control.applicationProcessId
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'An isolated Electron PID is required')
  if (process.platform === 'win32' && action === 'save') {
    assert.ok(suggestedName && savePath, 'Expected the suggested name and the chosen path')
  }

  const existingDialogIds = new Set(
    (await downloadDialogsForApp(control)).map(dialog => dialog.windowId)
  )
  const abort = new AbortController()
  const dialogPromise =
    process.platform === 'win32'
      ? windowsDownloadDialog(control, action, {
          timeoutMs,
          signal: abort.signal,
          env: {
            WEWORK_E2E_DOWNLOAD_EXISTING_DIALOGS: JSON.stringify([...existingDialogIds]),
            WEWORK_E2E_DOWNLOAD_SUGGESTED_NAME: suggestedName ?? '',
            WEWORK_E2E_DOWNLOAD_SAVE_PATH: savePath ?? '',
          },
        })
      : handleNativeSaveDialogWindow({
          action,
          existingDialogIds,
          pid,
          resultDir,
          savePath,
          signal: abort.signal,
          stepName,
          timeoutMs,
        })
  try {
    // The baseline read prepared the bindings. Start the observer before dispatching input.
    const [dialog] = await Promise.all([dialogPromise, Promise.resolve().then(triggerDownload)])
    assert.ok(dialog, `Native OS save dialog did not complete (${stepName})`)
    return dialog
  } catch (error) {
    throw new Error(`Native OS save dialog step failed (${stepName}): ${error.message}`, {
      cause: error,
    })
  } finally {
    abort.abort()
    await dialogPromise.catch(() => {})
  }
}
