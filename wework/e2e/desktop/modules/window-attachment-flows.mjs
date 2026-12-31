import {
  distanceFromBottom,
  distanceFromTop,
  getElementMetrics,
  getSingleElementMetrics,
  waitForBottomMetrics,
  waitForNewTaskRow,
  waitForSnapshot,
  waitForTopMetrics,
} from './conversation-layout.mjs'

import {
  reopenCurrentTurnNavigationTask,
  sendPrompt,
  verifyTurnNavigationTracksVisibleTurnMessages,
} from './conversation-navigation.mjs'

import { waitForBlankConversation } from './memory-tool-flows.mjs'
import { verifyStandaloneTaskPreview } from './sidebar-hover.mjs'
import { logDesktopE2eSignal, processExitDiagnostics } from '../process-lifecycle.mjs'
import { invokeLocalHost } from './runtime-request.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { collectRuntimeQueueEvidence } from './runtime-queue-evidence.mjs'
import { readPersistedRuntimeWorkPresentations } from './runtime-task-evidence.mjs'
import { waitForValue } from './wait.mjs'

import {
  ACTIVE_SWITCH_MODEL_RETRY_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  ATTACHMENT_ONLY_COMPLETION_TEXT,
  ATTACHMENT_ONLY_FILENAME,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  FRESH_CHAT_COMPLETION_TEXT,
  FRESH_CHAT_PROMPT,
  IMAGE_ARTIFACT_BASE64,
  PROVIDER_SWITCH_COMPLETION,
  PROVIDER_SWITCH_LUNA_LABELS,
  PROVIDER_SWITCH_LUNA_OPTION_IDS,
  PROVIDER_SWITCH_OFFICIAL_LABEL,
  PROVIDER_SWITCH_OFFICIAL_OPTION_ID,
  PROVIDER_SWITCH_PROMPT,
  PROVIDER_SWITCH_REASONING_COMPLETION,
  PROVIDER_SWITCH_REASONING_PROMPT,
  PROVIDER_SWITCH_RESUME_COMPLETION,
  PROVIDER_SWITCH_RESUME_PROMPT,
  TURN_NAVIGATION_REGRESSION_COMPLETION_PREFIX,
  TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX,
  TURN_NAVIGATION_REGRESSION_TURN_COUNT,
  WINDOW_LIFECYCLE_COMPLETION_TEXT,
  WINDOW_LIFECYCLE_PROMPT,
  WINDOW_LIFECYCLE_SCROLL_MARKER,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  commandOutput,
  ensureModelOptionVisible,
  join,
  processIsAlive,
  prepareDesktopAppQuit,
  reactivateMacApplication,
  readFile,
  requestMacosApplicationQuit,
  resultDir,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  waitForExecutorRuntimeEvidence,
  waitForLogPattern,
  waitForMacosSleepAssertion,
  withTimeout,
  writeFile,
} from './shared.mjs'

import { captureVerificationScreenshot } from './workspace-flows.mjs'
import { waitForWindowState } from './native-window-state.mjs'

const MODEL_RESPONSE_TIMEOUT_MS = Math.max(DEFAULT_STEP_TIMEOUT_MS, 30_000)
const MODEL_REQUEST_TIMEOUT_MS = Math.max(DEFAULT_STEP_TIMEOUT_MS, 30_000)
// The desktop stop budget is five seconds; a runtime that can exit on its own
// must beat it, otherwise the app force-kills the tree and the window hangs.
const RUNTIME_SELF_EXIT_TIMEOUT_MS = 4_000
// Quitting during startup tears down an in-flight runtime and its child
// processes, so allow longer than the shared step budget for the process exit.
const STARTUP_QUIT_TIMEOUT_MS = 20_000

async function waitForProcessExit(processId, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    if (!processIsAlive(processId)) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(message)
}

async function waitForProcessExitWithin(processId, timeoutMs, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (!processIsAlive(processId)) return Date.now() - startedAt
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  const diagnostics = processExitDiagnostics({ pid: processId, exitCode: null, signalCode: null })
  throw new Error(`${message}: ${JSON.stringify(diagnostics)}`)
}

function desktopWindowLogPath() {
  return join(resultDir, 'app.log')
}

async function waitForInlineStyleValue(control, selector, property, expected, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    const value = await control.command('getInlineStyle', selector, { value: property })
    if (value === expected) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(message)
}

export async function openTaskBrowser(control) {
  const browserInputSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-url-input"]`
  let snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  if (!snapshot.testIds.includes('workspace-browser-url-input')) {
    if (!snapshot.testIds.includes('right-workspace-browser-option')) {
      await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
      snapshot = await waitForSnapshot(
        control,
        value =>
          value.testIds.includes('right-workspace-browser-option') ||
          value.testIds.includes('right-workspace-new-tab-button'),
        'The right workspace did not expose a browser launcher',
        DEFAULT_STEP_TIMEOUT_MS,
        ACTIVE_WORKBENCH_SELECTOR
      )
    }
    if (!snapshot.testIds.includes('right-workspace-browser-option')) {
      await control.command('click', '[data-testid="right-workspace-new-tab-button"]')
      await control.command('waitFor', '[data-testid="right-workspace-browser-option"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
    }
    await control.command('click', '[data-testid="right-workspace-browser-option"]')
  }
  await control.command('waitFor', browserInputSelector, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', browserInputSelector, {
    value: new URL(control.url).origin,
  })
  await control.command('submit', browserInputSelector)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-native-view"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', '[data-testid="workspace-browser-electron-webview"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function openBrowserForModelSwitchWarning(control) {
  await openTaskBrowser(control)
  await control.command('waitFor', '[data-testid="right-workspace-resize-handle"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('drag', '[data-testid="right-workspace-resize-handle"]', {
    target: ACTIVE_SWITCH_MODEL_RETRY_SELECTOR,
  })
}

async function verifyCrossProviderSwitchRetry(control, composerSelector) {
  control.setScenario('provider_switch_retry')
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control, PROVIDER_SWITCH_LUNA_OPTION_IDS, PROVIDER_SWITCH_LUNA_LABELS)
  await sendPrompt(control, composerSelector, PROVIDER_SWITCH_PROMPT)
  await control.command('waitFor', ACTIVE_SWITCH_MODEL_RETRY_SELECTOR, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    control.scenarioRequests.get('provider_switch_retry')?.length,
    1,
    'The failed Luna turn was unexpectedly sent more than once'
  )
  const sourceAddress = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).pane
    ?.currentRuntimeTask
  assert.ok(sourceAddress?.taskId, 'The failed turn did not expose its owning task')
  const source = await requestExecutor(
    control,
    'runtime.tasks.get',
    { taskId: sourceAddress.taskId },
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal(source.success, true)
  assert.ok(source.task.threadId, 'The failed turn did not retain its native thread')
  assert.equal(source.task.runtimeHandle.modelProviderRouting, 'thread')

  await openBrowserForModelSwitchWarning(control)
  await control.command('scrollIntoView', ACTIVE_SWITCH_MODEL_RETRY_SELECTOR)
  await control.command('clickWhenEnabled', ACTIVE_SWITCH_MODEL_RETRY_SELECTOR, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="model-selector-menu"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await ensureModelOptionVisible(
    control,
    `model-option-${PROVIDER_SWITCH_OFFICIAL_OPTION_ID}`,
    ACTIVE_SWITCH_MODEL_RETRY_SELECTOR,
    'openai'
  )
  const modelPickerMetrics = await getSingleElementMetrics(
    control,
    '[data-testid="model-selector-menu"]',
    'The narrow-pane model picker'
  )
  const viewportMetrics = await getSingleElementMetrics(
    control,
    ACTIVE_WORKBENCH_SELECTOR,
    'The desktop viewport'
  )
  const rightPanelMetrics = await getSingleElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`,
    'The right workspace panel'
  )
  const browserHostMetrics = await getSingleElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-native-view"]`,
    'The embedded browser host'
  )
  assert.ok(
    modelPickerMetrics.top >= 64 && modelPickerMetrics.bottom <= viewportMetrics.bottom - 16,
    `The narrow-pane model picker exceeded the desktop viewport: ${JSON.stringify({
      modelPickerMetrics,
      viewportMetrics,
    })}`
  )
  assert.ok(
    modelPickerMetrics.width >= 240 &&
      modelPickerMetrics.left >= 16 &&
      modelPickerMetrics.right <= viewportMetrics.right - 16 &&
      modelPickerMetrics.right <= rightPanelMetrics.left - 16 &&
      modelPickerMetrics.right <= browserHostMetrics.left - 16,
    `The narrow-pane model picker was compressed or overlapped the right workspace panel: ${JSON.stringify(
      {
        browserHostMetrics,
        modelPickerMetrics,
        rightPanelMetrics,
      }
    )}`
  )
  await waitForInlineStyleValue(
    control,
    '[data-testid="workspace-browser-electron-webview"]',
    'pointer-events',
    'none',
    'The model flyout did not block interaction with the embedded browser'
  )
  await captureVerificationScreenshot(control, 'model-switch-browser-picker-open.png')
  const officialModelSelector = `[data-testid="model-option-${PROVIDER_SWITCH_OFFICIAL_OPTION_ID}"][data-model-provider-id="openai"]`
  await control.command('waitFor', officialModelSelector, {
    text: PROVIDER_SWITCH_OFFICIAL_LABEL,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', officialModelSelector)
  await control.command('waitFor', '[data-testid="model-switch-warning-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForInlineStyleValue(
    control,
    '[data-testid="workspace-browser-electron-webview"]',
    'pointer-events',
    'none',
    'The model switch dialog did not block interaction with the embedded browser'
  )
  await captureVerificationScreenshot(control, 'model-switch-browser-dialog-open.png')
  await control.command('clickWhenEnabled', '[data-testid="model-switch-warning-confirm-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('model-switch-warning-dialog') &&
      snapshot.testIds.includes('workspace-browser-native-view'),
    'The model switch dialog did not restore the embedded browser',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await waitForInlineStyleValue(
    control,
    '[data-testid="workspace-browser-electron-webview"]',
    'pointer-events',
    'auto',
    'The embedded browser remained blocked after the model switch dialog closed'
  )
  await captureVerificationScreenshot(control, 'model-switch-browser-dialog-closed.png')
  try {
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: PROVIDER_SWITCH_COMPLETION,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  } catch (error) {
    try {
      const evidence = await collectRuntimeQueueEvidence(
        control,
        source.task.taskId,
        DEFAULT_STEP_TIMEOUT_MS
      )
      await writeFile(
        join(resultDir, 'provider-switch-queue-evidence.json'),
        `${JSON.stringify({ stage: 'completion-failed', ...evidence }, null, 2)}\n`,
        'utf8'
      )
    } catch {
      console.error('[desktop-e2e] Provider-switch queue evidence could not be written')
    }
    throw error
  }
  assert.equal(
    control.scenarioRequests.get('provider_switch_retry')?.length,
    2,
    'The cross-provider retry did not make one Luna request and one official GPT request'
  )
  const officialIdentity = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    .pane?.currentRuntimeTask
  assert.equal(officialIdentity?.taskId, source.task.taskId)
  const officialTask = await requestExecutor(
    control,
    'runtime.tasks.get',
    { taskId: source.task.taskId },
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal(officialTask.success, true)
  assert.equal(officialTask.task.threadId, source.task.threadId)
  await control.command('waitFor', '[data-testid="model-selector-button"]', {
    text: PROVIDER_SWITCH_OFFICIAL_LABEL,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await selectE2EModel(control, PROVIDER_SWITCH_LUNA_OPTION_IDS, PROVIDER_SWITCH_LUNA_LABELS)
  await sendPrompt(control, composerSelector, PROVIDER_SWITCH_RESUME_PROMPT)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: PROVIDER_SWITCH_RESUME_COMPLETION,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    control.scenarioRequests.get('provider_switch_retry')?.length,
    3,
    'Resuming the loaded official thread with Luna did not make exactly one additional request'
  )
  const resumedIdentity = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    .pane?.currentRuntimeTask
  assert.equal(resumedIdentity?.taskId, source.task.taskId)
  const resumedTask = await requestExecutor(
    control,
    'runtime.tasks.get',
    { taskId: source.task.taskId },
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal(resumedTask.success, true)
  assert.equal(resumedTask.task.threadId, source.task.threadId)

  await selectE2EModel(
    control,
    PROVIDER_SWITCH_OFFICIAL_OPTION_ID,
    PROVIDER_SWITCH_OFFICIAL_LABEL,
    '',
    'openai'
  )
  await sendPrompt(control, composerSelector, PROVIDER_SWITCH_REASONING_PROMPT)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: PROVIDER_SWITCH_REASONING_COMPLETION,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    control.scenarioRequests.get('provider_switch_retry')?.length,
    4,
    'Switching the reasoned Luna thread to official GPT did not make exactly one additional request'
  )
  const reasoningTask = await requestExecutor(
    control,
    'runtime.tasks.get',
    { taskId: source.task.taskId },
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal(reasoningTask.success, true)
  assert.equal(reasoningTask.task.threadId, source.task.threadId)
}

async function verifyRuntimeTaskNotificationNavigation({
  composerSelector,
  control,
  taskRowTestId,
  taskAddress,
}) {
  assert.equal(
    taskAddress?.taskId,
    taskRowTestId.replace('runtime-local-task-row-', ''),
    'The notification navigation fixture did not expose the expected active task'
  )
  assert.ok(taskAddress?.deviceId, 'The notification navigation fixture did not expose a device ID')

  await control.command('click', '[data-testid="new-chat-button"]')
  await waitForBlankConversation(control, composerSelector)
  const tabsBefore = JSON.parse(await control.command('snapshot', 'body'))
    .testIds.filter(testId => testId.startsWith('workspace-tab-select-'))
    .sort()
  assert.ok(tabsBefore.length > 0, 'The notification fixture has no workspace tabs')
  await control.command('closeMainWindowToTray', 'body')
  await waitForWindowState(
    control,
    state => !state.visible,
    'The notification fixture did not hide the main window',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await control.command('activateRuntimeTaskCompletionNotification', 'body', {
    value: JSON.stringify({
      deviceId: taskAddress.deviceId,
      taskId: taskAddress.taskId,
    }),
  })
  await waitForWindowState(
    control,
    state => state.visible && !state.minimized,
    'Activating the task notification did not restore the main window',
    DEFAULT_STEP_TIMEOUT_MS
  )

  const startedAt = Date.now()
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    const currentTask = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      .workbench?.currentRuntimeTask
    if (
      currentTask?.deviceId === taskAddress.deviceId &&
      currentTask?.taskId === taskAddress.taskId
    ) {
      const tabsAfter = JSON.parse(await control.command('snapshot', 'body'))
        .testIds.filter(testId => testId.startsWith('workspace-tab-select-'))
        .sort()
      assert.deepEqual(tabsAfter, tabsBefore, 'The task notification created a duplicate tab')
      return
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  assert.fail('Activating the task completion notification did not open its runtime task')
}

async function waitForCurrentRuntimeTask(control, taskId) {
  const startedAt = Date.now()
  let currentRuntimeTask = null
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    currentRuntimeTask = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      .workbench?.currentRuntimeTask
    if (currentRuntimeTask?.taskId === taskId && currentRuntimeTask.deviceId) {
      return currentRuntimeTask
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(
    `The running task address did not settle before notification verification: ${JSON.stringify(
      currentRuntimeTask
    )}`
  )
}

async function readConversationCacheStats(control) {
  const snapshot = await control.command('performanceSnapshot', 'body', {
    value: JSON.stringify({ collectMemory: false }),
  })
  return JSON.parse(snapshot).runtimeConversationCache
}

async function verifyBackgroundTaskWindowLifecycle({
  app,
  appBundlePath,
  appIdentifier,
  composerSelector,
  control,
  executorLogPath,
  restartDesktopApp,
  setPhase,
}) {
  const lifecycleScreenshotName = name => `window-lifecycle-${name}`
  setPhase('popout-window-lifecycle')
  await verifyPopoutWindowLifecycle(control, composerSelector)
  setPhase('close-request-without-running-task')
  await control.command('requestMainWindowClose', 'body')
  await control.command('waitFor', '[data-testid="runtime-task-close-confirm-overlay"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('press', 'body', { key: 'Escape' })
  const closeCancelledSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.ok(
    !closeCancelledSnapshot.testIds.includes('runtime-task-close-confirm-overlay'),
    'The close-to-tray prompt remained open after cancelling'
  )
  setPhase('background-streaming-task')
  control.setScenario('window_lifecycle')
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control)
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    WINDOW_LIFECYCLE_PROMPT,
    'window_lifecycle',
    MODEL_REQUEST_TIMEOUT_MS
  )
  await withTimeout(
    control.awaitWindowLifecycleResponseStarted(),
    DEFAULT_STEP_TIMEOUT_MS,
    'Timed out waiting for the streaming response to start'
  )
  const sleepInhibitorEvidence = []
  let runningAssertionIds = []
  if (process.platform === 'darwin') {
    runningAssertionIds = await waitForMacosSleepAssertion(app.pid, true)
    sleepInhibitorEvidence.push({
      stage: 'task-running',
      assertionIds: runningAssertionIds,
    })
  }
  const runningTaskSnapshot = await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.some(testId => testId.startsWith('runtime-local-task-running-')),
    'The running task was not available before closing the window'
  )
  const runningTaskTestId = runningTaskSnapshot.testIds.find(testId =>
    testId.startsWith('runtime-local-task-running-')
  )
  assert.ok(runningTaskTestId, 'The running task indicator was not found')
  const taskRowTestId = runningTaskTestId.replace(
    'runtime-local-task-running-',
    'runtime-local-task-row-'
  )
  const taskAddress = await waitForCurrentRuntimeTask(
    control,
    taskRowTestId.replace('runtime-local-task-row-', '')
  )

  await getSingleElementMetrics(control, ACTIVE_WORKBENCH_SELECTOR, 'The running conversation pane')
  await control.command('click', '[data-testid="new-chat-button"]')
  await waitForBlankConversation(control, composerSelector)

  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('01-task-running-in-background-before-window-close.png')
  )

  if (process.platform === 'darwin') {
    setPhase('close-to-tray-and-reopen')
    const readyCountBeforeClose = control.readyCount
    const controlClientIdBeforeClose = control.ready?.clientId
    assert.ok(
      controlClientIdBeforeClose,
      'The original WebView did not register a control client ID'
    )
    const readyEvidenceBeforeClose = await waitForExecutorRuntimeEvidence(control, executorLogPath)
    const executorProcessId = readyEvidenceBeforeClose.processIds.at(-1)
    assert.ok(executorProcessId, 'The desktop runtime did not include an executor process ID')
    assert.equal(processIsAlive(app.pid), true, 'The Wework process was not alive before close')
    assert.equal(
      processIsAlive(executorProcessId),
      true,
      'The executor process was not alive before close'
    )

    await control.command('requestMainWindowClose', 'body')
    await control.command('waitFor', '[data-testid="runtime-task-close-confirm-overlay"]', {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('click', '[data-testid="runtime-task-close-confirm-button"]')
    await waitForLogPattern(desktopWindowLogPath(app.pid), /windowWillClose:/)
    assert.equal(processIsAlive(app.pid), true, 'Closing to tray terminated the Wework process')
    assert.equal(
      processIsAlive(executorProcessId),
      true,
      'Closing to tray terminated the executor process'
    )
    const backgroundAssertionIds = await waitForMacosSleepAssertion(app.pid, true)
    assert.deepEqual(
      backgroundAssertionIds,
      runningAssertionIds,
      'The macOS sleep assertion changed while the task remained active'
    )
    sleepInhibitorEvidence.push({
      stage: 'window-closed-to-tray',
      assertionIds: backgroundAssertionIds,
    })

    await reactivateMacApplication(appIdentifier, appBundlePath)
    await waitForWindowVisibility(control, { mainVisible: true })
    assert.equal(
      control.ready?.clientId,
      controlClientIdBeforeClose,
      'Closing to tray replaced the retained Electron renderer'
    )
    // Electron retains its renderer when hidden; reload to verify retired-client isolation.
    await control.command('reloadMainWindow', 'body')
    await withTimeout(
      control.awaitReadyAfter(readyCountBeforeClose),
      WORKBENCH_READY_TIMEOUT_MS,
      'The reloaded Wework WebView did not reconnect to the desktop controller'
    )
    assert.notEqual(
      control.ready?.clientId,
      controlClientIdBeforeClose,
      'The reloaded WebView reused the closed control client identity'
    )
    const reopenedTaskWait = control.command('waitFor', `[data-testid="${taskRowTestId}"]`, {
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    const staleClientPoll = await fetch(
      `${control.controlUrl}/commands?clientId=${encodeURIComponent(controlClientIdBeforeClose)}`
    )
    assert.equal(
      staleClientPoll.status,
      204,
      'A closed WebView control client was able to steal a replacement WebView command'
    )
    await reopenedTaskWait
    const readyEvidenceAfterReopen = await waitForExecutorRuntimeEvidence(control, executorLogPath)
    assert.deepEqual(
      readyEvidenceAfterReopen.processIds,
      [executorProcessId],
      'Reopening the window spawned or attached to a different executor process'
    )
    assert.equal(
      processIsAlive(executorProcessId),
      true,
      'The original executor process was not alive after reopening the window'
    )
    await writeFile(
      join(resultDir, 'stdio-lifecycle-verification.json'),
      `${JSON.stringify(
        {
          appProcessId: app.pid,
          executorProcessId,
          executorReadyLogCount: readyEvidenceAfterReopen.processIds.length,
          webviewReadyCountBeforeClose: readyCountBeforeClose,
          webviewReadyCountAfterReopen: control.readyCount,
          appAliveAfterReopen: processIsAlive(app.pid),
          executorAliveAfterReopen: processIsAlive(executorProcessId),
        },
        null,
        2
      )}\n`
    )
    await captureVerificationScreenshot(
      control,
      lifecycleScreenshotName('02-window-reopened-task-still-running.png')
    )
  }

  await waitForBlankConversation(control, composerSelector)
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('03-background-task-after-reopen.png')
  )
  control.releaseWindowLifecycleResponse()
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(runningTaskTestId),
    'The background task did not settle while another pane was active'
  )
  const unreadTaskTestId = taskRowTestId.replace(
    'runtime-local-task-row-',
    'runtime-local-task-unread-dot-'
  )
  await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.includes(unreadTaskTestId),
    'The settled background task did not become unread'
  )
  setPhase('first-turn-task-notification-navigation')
  await verifyRuntimeTaskNotificationNavigation({
    composerSelector,
    control,
    taskRowTestId,
    taskAddress,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('message-assistant') &&
      snapshot.text.includes(WINDOW_LIFECYCLE_COMPLETION_TEXT) &&
      !snapshot.testIds.includes(unreadTaskTestId) &&
      !snapshot.testIds.includes('thinking-indicator'),
    'The first-turn notification did not open the completed task and mark it read',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  const initiallyOpenedMetrics = await waitForBottomMetrics(
    control,
    '[data-testid="desktop-workbench-content"]',
    'The initially opened completed conversation scroll container'
  )
  assert.ok(
    distanceFromBottom(initiallyOpenedMetrics) <= 2,
    'A previously unopened completed conversation did not open at the bottom'
  )
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('04-background-task-latest-state-after-switch.png')
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: WINDOW_LIFECYCLE_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('04a-task-notification-opened-target.png')
  )
  if (process.platform === 'darwin') {
    const assertionIds = await waitForMacosSleepAssertion(app.pid, false)
    sleepInhibitorEvidence.push({ stage: 'task-completed', assertionIds })
    await writeFile(
      join(resultDir, 'sleep-inhibitor-lifecycle-verification.json'),
      `${JSON.stringify({ appProcessId: app.pid, stages: sleepInhibitorEvidence }, null, 2)}\n`
    )
  }

  setPhase('completed-task-reopen')
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.text.includes(WINDOW_LIFECYCLE_COMPLETION_TEXT) &&
      !snapshot.testIds.includes('pause-response-button') &&
      !snapshot.testIds.includes(runningTaskTestId) &&
      snapshot.testIds.includes('send-message-button'),
    'The completed task became busy again after reopening its continuable conversation',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('05-completed-task-reopened-idle.png')
  )

  const reopenedBottomMetrics = await waitForBottomMetrics(
    control,
    '[data-testid="desktop-workbench-content"]',
    'The reopened bottom-pinned conversation scroll container'
  )
  assert.ok(
    distanceFromBottom(reopenedBottomMetrics) <= 2,
    'A conversation that was previously at the bottom did not reopen at the bottom'
  )

  setPhase('completed-task-scroll-position')
  const middleMarkdownSelector = [
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-scroll-anchor]`,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-markdown-window-placeholder]`,
  ].join(', ')
  await control.command('waitFor', middleMarkdownSelector, {
    text: WINDOW_LIFECYCLE_SCROLL_MARKER,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('scrollIntoViewAsUser', middleMarkdownSelector, {
    text: WINDOW_LIFECYCLE_SCROLL_MARKER,
  })
  await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000))
  const middlePositionBeforeSwitch = await getSingleElementMetrics(
    control,
    '[data-testid="desktop-workbench-content"]',
    'The middle-position conversation scroll container before switching'
  )
  const middleDistanceBeforeSwitch = distanceFromBottom(middlePositionBeforeSwitch)
  assert.ok(
    distanceFromTop(middlePositionBeforeSwitch) > 100,
    'The long conversation did not leave the top before testing position restoration'
  )
  assert.ok(
    middleDistanceBeforeSwitch > 100,
    'The long conversation did not leave the bottom before testing position restoration'
  )
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('06-task-middle-position-before-switch.png')
  )

  control.setScenario('fresh_chat')
  const taskRowsBeforeFreshChat = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )
  await control.command('click', '[data-testid="runtime-chat-section-new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control)
  await sendPrompt(control, composerSelector, FRESH_CHAT_PROMPT)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: FRESH_CHAT_COMPLETION_TEXT,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const freshTaskRowTestId = await waitForNewTaskRow(
    control,
    taskRowsBeforeFreshChat,
    'WEWORK_DESKTOP_E2E_FRESH_CHAT'
  )
  const shortConversationMetrics = await getSingleElementMetrics(
    control,
    '[data-testid="desktop-workbench-content"]',
    'The short conversation scroll container'
  )
  assert.ok(
    shortConversationMetrics.scrollHeight <= shortConversationMetrics.clientHeight + 1,
    `The short conversation overflowed by ${shortConversationMetrics.scrollHeight - shortConversationMetrics.clientHeight}px`
  )
  await getSingleElementMetrics(
    control,
    ACTIVE_WORKBENCH_SELECTOR,
    'The switched conversation pane'
  )
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('07-switched-to-new-task.png')
  )
  await verifyStandaloneTaskPreview(
    control,
    freshTaskRowTestId.replace('runtime-local-task-row-', '')
  )

  await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', middleMarkdownSelector, {
    text: WINDOW_LIFECYCLE_SCROLL_MARKER,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000))
  const middlePositionAfterSwitch = await getSingleElementMetrics(
    control,
    '[data-testid="desktop-workbench-content"]',
    'The middle-position conversation scroll container after switching back'
  )
  const middleDistanceAfterSwitch = distanceFromBottom(middlePositionAfterSwitch)
  assert.ok(
    distanceFromTop(middlePositionAfterSwitch) > 100,
    'The restored long conversation unexpectedly returned to the top'
  )
  assert.ok(
    middleDistanceAfterSwitch > 100,
    'The restored long conversation unexpectedly returned to the bottom'
  )
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('08-task-middle-position-after-switch-back.png')
  )
  assert.ok(
    Math.abs(middleDistanceAfterSwitch - middleDistanceBeforeSwitch) <= 32,
    `The middle distance from bottom moved from ${middleDistanceBeforeSwitch}px to ${middleDistanceAfterSwitch}px`
  )

  setPhase('turn-navigation-virtualized-anchor')
  control.setScenario('turn_navigation')
  for (let index = 0; index < TURN_NAVIGATION_REGRESSION_TURN_COUNT; index += 1) {
    const turnNumber = index + 1
    const completionText = `${TURN_NAVIGATION_REGRESSION_COMPLETION_PREFIX}_${turnNumber}`
    await sendPrompt(
      control,
      composerSelector,
      `${TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX}_${turnNumber}`
    )
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      { text: completionText, timeoutMs: MODEL_RESPONSE_TIMEOUT_MS }
    )
    await control.command('waitFor', composerSelector, {
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }

  const firstTurnMarkerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-marker"][data-turn-index="0"]`
  await control.command('waitFor', firstTurnMarkerSelector, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', firstTurnMarkerSelector)
  await control.command('waitFor', `${firstTurnMarkerSelector}[data-active="true"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const navigationTopMetrics = await waitForTopMetrics(
    control,
    '[data-testid="desktop-workbench-content"]',
    'The conversation after jumping to the first virtualized turn'
  )
  assert.ok(
    navigationTopMetrics.scrollHeight > navigationTopMetrics.clientHeight * 4,
    'The turn navigation regression conversation was not long enough to exercise virtualization'
  )
  await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
    text: WINDOW_LIFECYCLE_PROMPT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(
    control,
    lifecycleScreenshotName('09-first-virtualized-turn-navigation-target.png')
  )
  setPhase('archived-task-cache-eviction')
  const cacheBeforeArchive = await readConversationCacheStats(control)
  const freshTaskId = freshTaskRowTestId.replace('runtime-local-task-row-', '')
  await control.command('click', `[data-testid="runtime-local-task-archive-${freshTaskId}"]`)
  await control.command(
    'waitFor',
    `[data-testid="runtime-local-task-archive-toast-${freshTaskId}"]`,
    {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  // Start the archive request budget after the undo window closes.
  await control.command(
    'waitFor',
    `[data-testid="runtime-local-task-archive-toast-${freshTaskId}"]`,
    { visible: false, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  const archivedTaskSelector = `[data-testid="${freshTaskRowTestId}"]`
  const archiveRowRemovalStartedAt = Date.now()
  let archivedTaskRowCount = 1
  while (Date.now() - archiveRowRemovalStartedAt < DEFAULT_STEP_TIMEOUT_MS) {
    archivedTaskRowCount = Number(await control.command('getElementCount', archivedTaskSelector))
    if (archivedTaskRowCount === 0) break
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  assert.equal(archivedTaskRowCount, 0, 'The archived task remained mounted in the sidebar')
  const archiveEvictionStartedAt = Date.now()
  let cacheAfterArchive = cacheBeforeArchive
  while (Date.now() - archiveEvictionStartedAt < DEFAULT_STEP_TIMEOUT_MS) {
    cacheAfterArchive = await readConversationCacheStats(control)
    if (cacheAfterArchive.messageEntries < cacheBeforeArchive.messageEntries) break
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  assert.ok(
    cacheAfterArchive.messageEntries < cacheBeforeArchive.messageEntries,
    `Archiving retained conversation messages (${cacheBeforeArchive.messageEntries} -> ${cacheAfterArchive.messageEntries})`
  )
  assert.ok(
    cacheAfterArchive.scrollSnapshotEntries <= cacheBeforeArchive.scrollSnapshotEntries &&
      cacheAfterArchive.virtualMeasurementEntries <= cacheBeforeArchive.virtualMeasurementEntries,
    'Archiving increased retained conversation view state'
  )
  await writeFile(
    join(resultDir, 'conversation-switching-cache-eviction.json'),
    `${JSON.stringify({ before: cacheBeforeArchive, after: cacheAfterArchive }, null, 2)}\n`,
    'utf8'
  )
  const activeApp = await reopenCurrentTurnNavigationTask(
    control,
    composerSelector,
    restartDesktopApp,
    TURN_NAVIGATION_REGRESSION_TURN_COUNT,
    TURN_NAVIGATION_REGRESSION_TURN_COUNT + 1
  )
  await verifyTurnNavigationTracksVisibleTurnMessages(control)
  if (process.platform === 'darwin') {
    setPhase('quit-after-close-to-tray')
    const appProcessId = activeApp.pid
    const desktopLogPath = desktopWindowLogPath(appProcessId)
    const desktopLogLengthBeforeClose = (await readFile(desktopLogPath, 'utf8').catch(() => ''))
      .length
    await control.command('closeMainWindowToTray', 'body')
    await waitForLogPattern(desktopLogPath, /windowWillClose:/, {
      fromOffset: desktopLogLengthBeforeClose,
    })
    assert.equal(
      processIsAlive(appProcessId),
      true,
      'Closing the main window to tray terminated Wework before the quit request'
    )

    await prepareDesktopAppQuit(activeApp)
    requestMacosApplicationQuit(appProcessId)
    await waitForProcessExit(
      appProcessId,
      'Wework remained alive after quitting from macOS while the main window was closed to tray'
    )
    const forcedExitApp = await restartDesktopApp()
    const runtimeDiagnostics = JSON.parse(
      await control.command('getDesktopRuntimeDiagnostics', 'body')
    )
    const forcedExitDshPid = Number(runtimeDiagnostics.coreDshPid)
    const forcedExitExecutorPid = Number(runtimeDiagnostics.executorPid)
    assert.ok(forcedExitDshPid > 0, 'Core DSH PID was unavailable before forced Electron exit')
    assert.ok(forcedExitExecutorPid > 0, 'Executor PID was unavailable before forced Electron exit')

    await prepareDesktopAppQuit(forcedExitApp)
    logDesktopE2eSignal({ action: 'force-exit-app', pid: forcedExitApp.pid, signal: 'SIGKILL' })
    process.kill(forcedExitApp.pid, 'SIGKILL')
    await Promise.all([
      waitForProcessExit(forcedExitApp.pid, 'Wework remained alive after the forced Electron exit'),
      waitForProcessExit(
        forcedExitDshPid,
        'Core DSH remained alive after its Electron owner exited'
      ),
      waitForProcessExit(
        forcedExitExecutorPid,
        'Executor remained alive after its Electron owner exited'
      ),
    ])
    await writeFile(
      join(resultDir, 'forced-electron-exit-lifecycle.json'),
      `${JSON.stringify(
        {
          appProcessId: forcedExitApp.pid,
          coreDshProcessId: forcedExitDshPid,
          executorProcessId: forcedExitExecutorPid,
          appAlive: processIsAlive(forcedExitApp.pid),
          coreDshAlive: processIsAlive(forcedExitDshPid),
          executorAlive: processIsAlive(forcedExitExecutorPid),
        },
        null,
        2
      )}\n`
    )
    await restartDesktopApp()
  } else {
    setPhase('quit-with-close-to-tray-disabled')
    const quitAppPid = activeApp.pid
    const quitDiagnostics = JSON.parse(
      await control.command('getDesktopRuntimeDiagnostics', 'body')
    )
    const quitExecutorPid = Number(quitDiagnostics.executorPid)
    assert.ok(quitExecutorPid > 0, 'Executor PID was unavailable before quitting Wework')
    assert.equal(
      processIsAlive(quitExecutorPid),
      true,
      'The executor process was not alive before quitting Wework'
    )
    await control.command('setAppPreferences', 'body', {
      value: JSON.stringify({ closeToTrayEnabled: false }),
    })

    await prepareDesktopAppQuit(activeApp)
    await control.command('requestMainWindowClose', 'body')
    const executorExitMs = await waitForProcessExitWithin(
      quitExecutorPid,
      RUNTIME_SELF_EXIT_TIMEOUT_MS,
      'The executor did not exit on its own after its Wework owner quit; it had to be force-killed'
    )
    const appExitMs = await waitForProcessExitWithin(
      quitAppPid,
      DEFAULT_STEP_TIMEOUT_MS,
      'Wework remained alive after quitting with close-to-tray disabled'
    )
    assert.equal(
      processIsAlive(quitExecutorPid),
      false,
      'The executor outlived its Wework owner after quit'
    )
    await writeFile(
      join(resultDir, 'quit-runtime-lifecycle.json'),
      `${JSON.stringify(
        {
          appProcessId: quitAppPid,
          executorProcessId: quitExecutorPid,
          executorExitMs,
          appExitMs,
          runtimeSelfExitTimeoutMs: RUNTIME_SELF_EXIT_TIMEOUT_MS,
        },
        null,
        2
      )}\n`
    )
    await restartDesktopApp()
    await control.command('setAppPreferences', 'body', {
      value: JSON.stringify({ closeToTrayEnabled: true }),
    })
  }

  // Regression: quitting while the startup splash is still on screen must exit the
  // app. The splash refuses native window closes until the workbench reports
  // readiness, and that guard used to cancel app.quit() and strand the app on the
  // splash with its runtime already torn down.
  setPhase('quit-during-startup-splash')
  const startupQuitApp = await restartDesktopApp({
    appEnvironmentOverrides: { WEWORK_E2E_STARTUP_SPLASH_HOLD_MS: '60000' },
  })
  const startupSplash = JSON.parse(await control.command('getStartupSplashSnapshot', 'body'))
  assert.notEqual(
    startupSplash.state,
    'closed',
    'The startup splash had already closed before the quit-during-startup request'
  )
  await prepareDesktopAppQuit(startupQuitApp)
  if (process.platform === 'darwin') {
    requestMacosApplicationQuit(startupQuitApp.pid)
  } else {
    const tray = JSON.parse(await control.command('getTraySnapshot', 'body'))
    assert.ok(
      tray.menu.some(item => item.id === 'quit'),
      'The Electron Tray did not expose Quit during startup'
    )
    // Quitting tears the desktop host bridge down while this request is still in
    // flight, so the renderer does not always deliver a command result. The
    // process exit below is what proves the Tray Quit action was processed.
    void control
      .command('activateTray', 'body', {
        value: JSON.stringify({ type: 'menu-item', menuItemId: 'quit' }),
      })
      .catch(() => undefined)
  }
  const startupQuitExitMs = await waitForProcessExitWithin(
    startupQuitApp.pid,
    STARTUP_QUIT_TIMEOUT_MS,
    'Wework stayed on the startup splash after the quit request during startup'
  )
  await writeFile(
    join(resultDir, 'quit-during-startup.json'),
    `${JSON.stringify(
      {
        appProcessId: startupQuitApp.pid,
        platform: process.platform,
        startupSplash,
        appExitMs: startupQuitExitMs,
      },
      null,
      2
    )}\n`
  )

  // Regression: while the splash is up it is the only visible window, so its
  // native close button must quit the app too. Refusing the close without
  // acting on it left the user staring at a window that ignored them. The
  // harness holds the splash on screen, because it otherwise closes as soon as
  // the workbench reports readiness, before the controller can command it.
  setPhase('close-during-startup-splash')
  const startupCloseApp = await restartDesktopApp({
    appEnvironmentOverrides: { WEWORK_E2E_STARTUP_SPLASH_HOLD_MS: '60000' },
  })
  const closeSplash = JSON.parse(await control.command('getStartupSplashSnapshot', 'body'))
  assert.notEqual(
    closeSplash.state,
    'closed',
    'The startup splash had already closed before the close-during-startup request'
  )
  await prepareDesktopAppQuit(startupCloseApp)
  await control.command('requestStartupSplashClose', 'body')
  const startupCloseExitMs = await waitForProcessExitWithin(
    startupCloseApp.pid,
    STARTUP_QUIT_TIMEOUT_MS,
    'Wework ignored its startup splash close button and kept running'
  )
  await writeFile(
    join(resultDir, 'close-during-startup.json'),
    `${JSON.stringify(
      {
        appProcessId: startupCloseApp.pid,
        platform: process.platform,
        startupSplash: closeSplash,
        appExitMs: startupCloseExitMs,
      },
      null,
      2
    )}\n`
  )
  await restartDesktopApp({
    appEnvironmentOverrides: { WEWORK_E2E_STARTUP_SPLASH_HOLD_MS: '' },
  })
  return taskRowTestId
}

async function verifyPopoutWindowLifecycle(control, composerSelector) {
  // Native acknowledges the hide without blocking the main renderer’s next control poll.
  await invokeLocalHost(control, 'e2e.hideMainWindow')
  try {
    await waitForWindowVisibility(control, { mainVisible: false })
    await verifyPopoutWithMainHidden(control)
  } finally {
    control.activateWindow('main')
    await control.command('restoreMainWindow', 'body')
  }
  await control.command('waitFor', composerSelector, {
    visible: true,
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
}

async function waitForWindowVisibility(control, expected) {
  const startedAt = Date.now()
  while (true) {
    const snapshot = JSON.parse(await control.command('getWindowFocusSnapshot', 'body'))
    if (Object.entries(expected).every(([key, value]) => snapshot[key] === value)) return snapshot
    assert.ok(
      Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS,
      `Window visibility did not settle: ${JSON.stringify({ expected, snapshot })}`
    )
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
}

async function dismissPopoutWithEscape(control) {
  await control.commandForWindow('popout-window', 'pressWindowKey', 'body', { key: 'Escape' })
  await waitForWindowVisibility(control, { mainVisible: false, popoutVisible: false })
}

async function verifyPopoutWithMainHidden(control) {
  const readyCountBeforePopout = control.readyCount
  const popoutAlreadyRegistered = control.controlClientsByWindow.has('popout-window')
  await control.command('showPopoutWindow', 'body', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  if (!popoutAlreadyRegistered) {
    const ready = await withTimeout(
      control.awaitReadyAfter(readyCountBeforePopout),
      WORKBENCH_READY_TIMEOUT_MS,
      'The Popout Window did not register its WebView'
    )
    assert.equal(ready.windowLabel, 'popout-window')
  }
  control.activateWindow('main')
  const initialPopout = JSON.parse(await control.command('getWindowFocusSnapshot', 'body'))
  assert.equal(initialPopout.popoutVisible, true, 'Popout Window did not become visible')
  assert.equal(
    initialPopout.mainVisible,
    false,
    'Opening the Popout Window revealed the main window'
  )
  assert.equal(
    initialPopout.mainFocused,
    false,
    'Opening the Popout Window focused the main window'
  )
  assert.ok(initialPopout.popoutWindowId, 'Popout Window identity was unavailable')
  assert.ok(initialPopout.popoutWebContentsId, 'Popout Window WebContents identity was unavailable')
  assert.equal(initialPopout.popoutBounds.width, 470)
  assert.equal(initialPopout.popoutBounds.height, 112)
  try {
    const overlayPopout = JSON.parse(
      await control.command('setPopoutWindowMode', 'body', { value: 'menu' })
    )
    assert.equal(overlayPopout.popoutBounds.width, initialPopout.popoutBounds.width)
    assert.ok(overlayPopout.popoutBounds.height > initialPopout.popoutBounds.height)
    const collapsedPopout = JSON.parse(
      await control.command('setPopoutWindowMode', 'body', { value: 'composer' })
    )
    assert.equal(collapsedPopout.popoutBounds.height, initialPopout.popoutBounds.height)

    const expandedPopout = JSON.parse(
      await control.command('setPopoutWindowMode', 'body', { value: 'conversation' })
    )
    assert.ok(expandedPopout.popoutBounds.width > initialPopout.popoutBounds.width)
    assert.ok(expandedPopout.popoutBounds.height > initialPopout.popoutBounds.height)
    assert.equal(expandedPopout.popoutWindowId, initialPopout.popoutWindowId)
    const restoredPopout = JSON.parse(
      await control.command('setPopoutWindowMode', 'body', { value: 'composer' })
    )
    assert.deepEqual(
      [restoredPopout.popoutBounds.width, restoredPopout.popoutBounds.height],
      [initialPopout.popoutBounds.width, initialPopout.popoutBounds.height]
    )
    if (process.platform === 'darwin') {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 2_000))
      const dataUrl = await control.command('capturePopoutWindow', 'body', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const prefix = 'data:image/png;base64,'
      assert.ok(dataUrl.startsWith(prefix), 'Popout Window capture did not return PNG data')
      const png = Buffer.from(dataUrl.slice(prefix.length), 'base64')
      assert.ok(png.length > 10_000, 'Popout Window capture did not contain rendered controls')
      await writeFile(join(resultDir, 'window-lifecycle-00-popout-window.png'), png)
    }
    await dismissPopoutWithEscape(control)
  } finally {
    await control.command('dismissPopoutWindow', 'body')
  }
  const hiddenPopout = JSON.parse(await control.command('getWindowFocusSnapshot', 'body'))
  assert.equal(hiddenPopout.popoutVisible, false, 'Dismissed Popout Window remained visible')
  assert.equal(
    hiddenPopout.popoutWindowId,
    initialPopout.popoutWindowId,
    'Dismissing the Popout Window replaced its native window'
  )
  assert.equal(
    hiddenPopout.popoutWebContentsId,
    initialPopout.popoutWebContentsId,
    'Dismissing the Popout Window replaced its WebContents'
  )
  await control.command('showPopoutWindow', 'body', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const reopenedPopout = JSON.parse(await control.command('getWindowFocusSnapshot', 'body'))
  try {
    assert.equal(reopenedPopout.popoutVisible, true, 'Reopened Popout Window was not visible')
    assert.equal(
      reopenedPopout.mainVisible,
      false,
      'Reopening the Popout Window revealed the main window'
    )
    assert.equal(
      reopenedPopout.popoutWindowId,
      initialPopout.popoutWindowId,
      'Reopened Popout Window did not reuse its hidden native window'
    )
    assert.equal(
      reopenedPopout.popoutWebContentsId,
      initialPopout.popoutWebContentsId,
      'Reopened Popout Window did not reuse its hidden WebContents'
    )
    if (process.platform === 'darwin') {
      const dataUrl = await control.command('capturePopoutWindow', 'body', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const prefix = 'data:image/png;base64,'
      assert.ok(
        dataUrl.startsWith(prefix),
        'Reopened Popout Window capture did not return PNG data'
      )
      const png = Buffer.from(dataUrl.slice(prefix.length), 'base64')
      assert.ok(png.length > 10_000, 'Reopened Popout Window was not immediately rendered')
      await writeFile(join(resultDir, 'window-lifecycle-01-popout-window-reopened.png'), png)
    }
    await verifyPopoutConversation(control)
  } finally {
    await control.command('dismissPopoutWindow', 'body')
  }
}

async function verifyPopoutConversation(control) {
  const popoutControl = {
    command: (...args) => control.commandForWindow('popout-window', ...args),
  }
  const composer = '[data-testid="chat-message-input"]'
  await popoutControl.command('waitFor', composer, {
    visible: true,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  assert.equal(
    Number(
      await popoutControl.command('getElementCount', '[data-testid="workbench-split-layout"]')
    ),
    0,
    'The Popout Window must not restore a separate split-layout session'
  )
  control.setScenario('fresh_chat')
  await selectE2EModel(popoutControl)
  try {
    await sendPrompt(popoutControl, composer, FRESH_CHAT_PROMPT)
  } catch (error) {
    const selectors = [
      '[data-testid="popout-workbench-page"]',
      '.popout-window-content',
      '[data-testid="project-chat-composer-form"]',
      composer,
      '[data-testid="send-message-button"]',
    ]
    const [window, ...elements] = await Promise.allSettled([
      control.command('getWindowFocusSnapshot', 'body'),
      ...selectors.map(selector => getElementMetrics(popoutControl, selector)),
    ])
    console.error('[window-lifecycle] Failed compact-window submission', {
      window,
      elements: Object.fromEntries(selectors.map((selector, index) => [selector, elements[index]])),
    })
    throw error
  }
  await popoutControl.command('waitFor', '[data-testid="message-user"]', {
    text: FRESH_CHAT_PROMPT,
    visible: true,
  })
  await popoutControl.command(
    'waitFor',
    '[data-testid="popout-workbench-page"][data-popout-mode="conversation"]',
    { visible: true }
  )
  const resizeStartedAt = Date.now()
  while (true) {
    const windowSnapshot = JSON.parse(await control.command('getWindowFocusSnapshot', 'body'))
    if (windowSnapshot.popoutBounds.height === 640) break
    assert.ok(
      Date.now() - resizeStartedAt < DEFAULT_STEP_TIMEOUT_MS,
      'The Popout Window did not expand after sending a message'
    )
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  const message = await getSingleElementMetrics(
    popoutControl,
    '[data-testid="message-user"]',
    'The sent Popout Window message'
  )
  const viewport = await getSingleElementMetrics(
    popoutControl,
    '[data-testid="desktop-workbench-content"]',
    'The Popout Window conversation viewport'
  )
  assert.ok(
    message.bottom > viewport.top && message.top < viewport.bottom && viewport.height > 112,
    'The sent message was clipped inside the compact composer window'
  )
  await popoutControl.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    visible: true,
    timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(popoutControl, 'window-lifecycle-02-popout-conversation.png')
  await dismissPopoutWithEscape(control)
  await control.command('showPopoutWindow', 'body')
  await popoutControl.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    visible: true,
  })
  await popoutControl.command('click', '[data-testid="popout-window-new-chat-button"]')
  await popoutControl.command(
    'waitFor',
    '[data-testid="popout-workbench-page"][data-popout-mode="composer"]',
    { visible: true }
  )
  assert.equal(
    Number(await popoutControl.command('getElementCount', '[data-testid="message-assistant"]')),
    0,
    'Starting a new Popout Window chat retained the previous conversation'
  )
}

async function attachAndSendOnlyFile(control, composerSelector) {
  await control.command('dropFile', composerSelector, {
    filename: ATTACHMENT_ONLY_FILENAME,
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-image-preview"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
}

async function verifyAttachmentComposerClearsOnSubmit({ composerSelector, control }) {
  control.holdScenarioResponse('attachment_submit_cleanup')
  control.setScenario('attachment_submit_cleanup')
  await control.command('fill', composerSelector, {
    value: 'WEWORK_DESKTOP_E2E_ATTACHMENT_SUBMIT_CLEANUP',
  })
  await control.command('dropFile', composerSelector, {
    filename: ATTACHMENT_ONLY_FILENAME,
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('attachment-badge') &&
      !snapshot.testIds.includes('uploading-attachment-badge'),
    'The attachment cleanup fixture did not finish staging'
  )

  try {
    await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.awaitScenarioRequestCount('attachment_submit_cleanup', 1)

    assert.equal(
      await control.command('getValue', composerSelector),
      '',
      'Submitting text with an image did not clear the composer text immediately'
    )
    const submittedSnapshot = JSON.parse(
      await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
    )
    assert.equal(
      submittedSnapshot.testIds.includes('attachment-badge'),
      false,
      'Submitting text with an image left the attachment in the composer'
    )
  } finally {
    control.releaseScenarioResponse('attachment_submit_cleanup')
  }
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: `${ATTACHMENT_ONLY_COMPLETION_TEXT}_SUBMIT_CLEANUP`,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function waitForDurableAttachmentPreviews(executorHome, taskIds) {
  const attachmentsByTask = await waitForValue(
    () =>
      readPersistedRuntimeWorkPresentations(executorHome, taskIds).map(
        ({ taskId, presentations }) => ({
          taskId,
          attachments: presentations.flatMap(presentation =>
            (presentation.attachments ?? []).filter(
              attachment => attachment.filename === ATTACHMENT_ONLY_FILENAME
            )
          ),
        })
      ),
    rows => rows.every(({ attachments }) => attachments.length > 0),
    'The attachment-only tasks did not persist durable attachment previews',
    DEFAULT_STEP_TIMEOUT_MS
  )
  for (const { attachments } of attachmentsByTask) {
    for (const attachment of attachments) {
      assert.equal(
        attachment.local_preview_url,
        attachment.local_path,
        'A persisted local attachment retained a transient preview URL'
      )
      assert.ok(
        !attachment.local_preview_url.startsWith('blob:'),
        'A persisted local attachment retained a renderer-scoped Blob URL'
      )
    }
  }
}

function readGitStatus(workspacePath) {
  return commandOutput('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: workspacePath,
  })
}

async function verifyAttachmentOnlySidebarLifecycle({
  app,
  appBundlePath,
  appIdentifier,
  composerSelector,
  control,
  executorHome,
  prepareConversation,
  verifySubmittedTask,
  verifyTaskAttachments,
  workspacePath,
}) {
  const gitStatusBefore = workspacePath ? readGitStatus(workspacePath) : null
  const verifiedTasks = []
  control.setScenario('attachment_only')
  await prepareConversation?.()
  const rowsBeforeAttachmentOnly = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )

  await attachAndSendOnlyFile(control, composerSelector)
  await captureVerificationScreenshot(control, '01-attachment-only-first-submitted.png')
  await control.awaitScenarioRequestCount('attachment_only', 1)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: `${ATTACHMENT_ONLY_COMPLETION_TEXT}_1`,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const firstVerifiedTask = await verifySubmittedTask?.()
  const firstVerifiedRow = firstVerifiedTask
    ? `runtime-local-task-row-${firstVerifiedTask.taskId}`
    : null
  if (firstVerifiedTask) verifiedTasks.push(firstVerifiedTask)
  const firstSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      firstVerifiedRow
        ? snapshot.testIds.includes(firstVerifiedRow)
        : snapshot.testIds.some(
            testId =>
              testId.startsWith('runtime-local-task-row-') && !rowsBeforeAttachmentOnly.has(testId)
          ),
    'The first attachment-only task did not appear in the sidebar'
  )
  const firstTaskRow =
    firstVerifiedRow ??
    firstSnapshot.testIds.find(
      testId =>
        testId.startsWith('runtime-local-task-row-') && !rowsBeforeAttachmentOnly.has(testId)
    )
  assert.ok(firstTaskRow, 'The first attachment-only task row was not found')
  await captureVerificationScreenshot(control, '02-attachment-only-first-completed.png')

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  await prepareConversation?.()
  await attachAndSendOnlyFile(control, composerSelector)
  await captureVerificationScreenshot(control, '03-attachment-only-second-submitted.png')
  await control.awaitScenarioRequestCount('attachment_only', 2)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: `${ATTACHMENT_ONLY_COMPLETION_TEXT}_2`,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const secondVerifiedTask = await verifySubmittedTask?.()
  const secondVerifiedRow = secondVerifiedTask
    ? `runtime-local-task-row-${secondVerifiedTask.taskId}`
    : null
  if (secondVerifiedTask) verifiedTasks.push(secondVerifiedTask)
  await verifyTaskAttachments?.(verifiedTasks)
  if (workspacePath) {
    assert.equal(
      readGitStatus(workspacePath),
      gitStatusBefore,
      'Uploading remote device attachments changed the project Git status'
    )
  }

  const twoTaskSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes(firstTaskRow) &&
      (secondVerifiedRow
        ? snapshot.testIds.includes(secondVerifiedRow)
        : snapshot.testIds.some(
            testId =>
              testId.startsWith('runtime-local-task-row-') &&
              testId !== firstTaskRow &&
              !rowsBeforeAttachmentOnly.has(testId)
          )),
    'A same-title attachment-only task disappeared after the authoritative sidebar refresh'
  )
  const secondTaskRow =
    secondVerifiedRow ??
    twoTaskSnapshot.testIds.find(
      testId =>
        testId.startsWith('runtime-local-task-row-') &&
        testId !== firstTaskRow &&
        !rowsBeforeAttachmentOnly.has(testId)
    )
  assert.ok(secondTaskRow, 'The second attachment-only task row was not found')
  const expectedRows = [firstTaskRow, secondTaskRow]
  if (executorHome) {
    await waitForDurableAttachmentPreviews(
      executorHome,
      expectedRows.map(row => row.slice('runtime-local-task-row-'.length))
    )
  }
  await captureVerificationScreenshot(control, '04-attachment-only-two-tasks-after-refresh.png')

  if (process.platform === 'darwin') {
    const desktopLogPath = desktopWindowLogPath(app.pid)
    const desktopLogLengthBeforeClose = (await readFile(desktopLogPath, 'utf8').catch(() => ''))
      .length
    await control.command('closeMainWindowToTray', 'body')
    await waitForLogPattern(desktopLogPath, /windowWillClose:/, {
      fromOffset: desktopLogLengthBeforeClose,
    })
    await reactivateMacApplication(appIdentifier, appBundlePath)
    const readyCountBeforeReload = control.readyCount
    await control.command('reloadMainWindow', 'body')
    await withTimeout(
      control.awaitReadyAfter(readyCountBeforeReload),
      WORKBENCH_READY_TIMEOUT_MS,
      'The reloaded Wework WebView did not reconnect during attachment-only verification'
    )
    await control.command('restoreMainWindow', 'body')
  } else {
    await control.command('navigate', '/')
  }

  for (const testId of expectedRows) {
    await control.command('waitFor', `[data-testid="${testId}"]`, {
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
  }
  await control.command('clickWhenEnabled', `[data-testid="${secondTaskRow}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: `${ATTACHMENT_ONLY_COMPLETION_TEXT}_2`,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-image-preview"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await captureVerificationScreenshot(control, '05-attachment-only-current-image-after-reopen.png')

  await control.command('clickWhenEnabled', `[data-testid="${firstTaskRow}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: `${ATTACHMENT_ONLY_COMPLETION_TEXT}_1`,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-image-preview"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await captureVerificationScreenshot(control, '06-attachment-only-first-image-after-reopen.png')

  const requests = control.scenarioRequests.get('attachment_only') ?? []
  assert.equal(requests.length, 2, 'Attachment-only flow did not send exactly two model requests')
  for (const request of requests) {
    const serialized = JSON.stringify(request.body)
    assert.ok(
      serialized.includes(ATTACHMENT_ONLY_FILENAME),
      'The attachment filename was not forwarded to the real Codex request'
    )
  }
}

export {
  verifyCrossProviderSwitchRetry,
  verifyBackgroundTaskWindowLifecycle,
  verifyPopoutWindowLifecycle,
  attachAndSendOnlyFile,
  verifyAttachmentComposerClearsOnSubmit,
  verifyAttachmentOnlySidebarLifecycle,
}
