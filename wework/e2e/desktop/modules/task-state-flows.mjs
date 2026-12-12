import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { setNativeCatalogOverride } from './model-catalog-recovery.mjs'
import {
  countTextOccurrences,
  createCheckpointTaskFixture,
  getSingleElementMetrics,
  waitForNewTaskRow,
  waitForSnapshot,
} from './conversation-layout.mjs'

import { inputUserMessageTexts } from './desktop-server.mjs'

import { assertConversationTextOrder } from './conversation-navigation.mjs'
import { createDevtoolsClient } from '../../../scripts/ai-verify-devtools.mjs'

import { ensureTaskRowVisible } from './memory-tool-flows.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import {
  findRuntimeWorkTask,
  readPersistedRuntimeWorkTask,
  waitForForkTaskRow,
} from './runtime-task-evidence.mjs'
import {
  expandAllReadConversations,
  verifyActiveConversationSurvivesCollapse,
  verifyCollapseReadConversations,
} from './read-conversation-flows.mjs'

import {
  ACTIVE_WORKBENCH_SELECTOR,
  BACKGROUND_COMPLETION_RESTORE_PROMPT,
  BACKGROUND_COMPLETION_RESTORE_TEXT,
  BACKGROUND_FOLLOW_UP_RESTORE_PROMPT,
  BACKGROUND_FOLLOW_UP_RESTORE_TEXT,
  COMPLETION_TEXT,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  FORK_ENCRYPTED_CONTENT,
  FORK_FOLLOW_UP_COMPLETION_TEXT,
  FORK_FOLLOW_UP_PROMPT,
  LOCAL_MODEL_CASES,
  REQUEST_USER_INPUT_COMPLETION_TEXT,
  REQUEST_USER_INPUT_PROMPT,
  REQUEST_USER_INPUT_QUESTION,
  REQUEST_USER_INPUT_ASYNC_ANSWER,
  REQUEST_USER_INPUT_ASYNC_BUSY_ANSWER,
  REQUEST_USER_INPUT_ASYNC_BUSY_COMPLETION_TEXT,
  REQUEST_USER_INPUT_ASYNC_BUSY_PROMPT,
  REQUEST_USER_INPUT_ASYNC_BUSY_QUESTION,
  REQUEST_USER_INPUT_ASYNC_COMPLETION_TEXT,
  REQUEST_USER_INPUT_ASYNC_PROMPT,
  REQUEST_USER_INPUT_ASYNC_QUESTION,
  REQUEST_USER_INPUT_FREE_TEXT_PROMPT,
  REQUEST_USER_INPUT_FREE_TEXT_QUESTION,
  REQUEST_USER_INPUT_FREE_TEXT_ANSWER,
  REQUEST_USER_INPUT_FREE_TEXT_COMPLETE,
  REQUEST_USER_INPUT_ASYNC_WAITING_TEXT,
  RUNNING_FORK_COMPLETION_TEXT,
  RUNNING_FORK_FOLLOW_UP_PROMPT,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  withTimeout,
  writeFile,
} from './shared.mjs'
import { waitForValue } from './wait.mjs'

import { captureVerificationScreenshot, waitForWorkbenchDebugState } from './workspace-flows.mjs'

async function verifyBackgroundCompletionRestore({
  composerSelector,
  control,
  otherTaskRowTestId,
  newChatSelector = '[data-testid="new-chat-button"]',
  resultDir,
  verifyModifierWheel = true,
  verifyCompletedTask,
}) {
  const knownTaskRows = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )
  control.setScenario('background_completion_restore')
  await control.command('clickWhenEnabled', newChatSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    BACKGROUND_COMPLETION_RESTORE_PROMPT,
    'background_completion_restore'
  )
  await withTimeout(
    control.awaitBackgroundCompletionRestoreResponseStarted(),
    DEFAULT_STEP_TIMEOUT_MS,
    'Timed out waiting for the background-completion response to start'
  )
  const taskRowTestId = await waitForNewTaskRow(
    control,
    knownTaskRows,
    'WEWORK_DESKTOP_E2E_BACKGROUND_COMPLETION_RESTORE'
  )
  const taskId = taskRowTestId.replace('runtime-local-task-row-', '')
  const runningTaskTestId = `runtime-local-task-running-${taskId}`
  await control.command('waitFor', `[data-testid="${runningTaskTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await ensureTaskRowVisible(control, otherTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${otherTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  control.releaseBackgroundCompletionRestoreResponse()
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(runningTaskTestId),
    'The background-completion task did not settle while another conversation was active'
  )

  await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.taskId === taskId &&
      snapshot.pane?.transcript?.loading === false,
    'The completed background conversation did not finish hydrating after switching back'
  )
  const restoredSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.text.includes(BACKGROUND_COMPLETION_RESTORE_TEXT) &&
      !snapshot.testIds.includes('assistant-stopped-notice') &&
      !snapshot.testIds.includes('thinking-indicator'),
    'Switching back restored the completed background turn as stopped or streaming',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  assert.equal(
    countTextOccurrences(restoredSnapshot.text, BACKGROUND_COMPLETION_RESTORE_TEXT),
    1,
    'Switching back duplicated the completed background assistant message'
  )

  const taskRow = `[data-testid="${taskRowTestId}"]`
  const pinnedSection = '[data-testid="sidebar-pinned-section"]'
  const pinnedTaskRow = `${pinnedSection} ${taskRow}`
  const pinButton = `[data-testid="runtime-local-task-mark-${taskId}"]`
  await control.command('hover', taskRow)
  await control.command('clickWhenEnabled', pinButton)
  await control.command('waitFor', pinnedTaskRow, { visible: true })

  control.setScenario('background_follow_up_restore')
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    BACKGROUND_FOLLOW_UP_RESTORE_PROMPT,
    'background_follow_up_restore'
  )
  await withTimeout(
    control.awaitBackgroundFollowUpRestoreResponseStarted(),
    DEFAULT_STEP_TIMEOUT_MS,
    'Timed out waiting for the background follow-up response to start'
  )
  await control.command('waitFor', `[data-testid="${runningTaskTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${pinnedTaskRow} [data-testid="${runningTaskTestId}"]`
      )
    ),
    1,
    'The running follow-up must remain in the pinned section'
  )
  await control.command('clickWhenEnabled', `[data-testid="${otherTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  control.releaseBackgroundFollowUpRestoreResponse()
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(runningTaskTestId),
    'The background follow-up did not settle while another conversation was active'
  )

  await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.taskId === taskId &&
      snapshot.pane?.transcript?.loading === false,
    'The background follow-up did not finish hydrating after switching back'
  )
  const followUpSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.text.includes(BACKGROUND_COMPLETION_RESTORE_TEXT) &&
      snapshot.text.includes(BACKGROUND_FOLLOW_UP_RESTORE_PROMPT) &&
      snapshot.text.includes(BACKGROUND_FOLLOW_UP_RESTORE_TEXT) &&
      !snapshot.testIds.includes('assistant-stopped-notice') &&
      !snapshot.testIds.includes('thinking-indicator'),
    'Switching back lost or unsettled the completed background follow-up',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  assert.equal(
    Number(await control.command('getElementCount', pinnedTaskRow)),
    1,
    'The settled follow-up must remain in the pinned section'
  )
  await control.command('hover', pinnedTaskRow)
  await control.command('clickWhenEnabled', `${pinnedSection} ${pinButton}`)
  await control.command('waitFor', pinnedTaskRow, { visible: false })
  const conversationMessageSelector = [
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
  ].join(', ')
  const followUpMessagesText = await control.command('getText', conversationMessageSelector)
  assertConversationTextOrder(followUpMessagesText, [
    BACKGROUND_COMPLETION_RESTORE_PROMPT,
    BACKGROUND_COMPLETION_RESTORE_TEXT,
    BACKGROUND_FOLLOW_UP_RESTORE_PROMPT,
    BACKGROUND_FOLLOW_UP_RESTORE_TEXT,
  ])
  for (const text of [
    BACKGROUND_COMPLETION_RESTORE_PROMPT,
    BACKGROUND_COMPLETION_RESTORE_TEXT,
    BACKGROUND_FOLLOW_UP_RESTORE_PROMPT,
    BACKGROUND_FOLLOW_UP_RESTORE_TEXT,
  ]) {
    assert.equal(
      countTextOccurrences(followUpMessagesText, text),
      1,
      `Switching back duplicated "${text}"`
    )
  }

  const readyCountBeforeReload = control.readyCount
  await control.command('reloadMainWindow', 'body')
  await withTimeout(
    control.awaitReadyAfter(readyCountBeforeReload),
    WORKBENCH_READY_TIMEOUT_MS,
    'The reloaded Wework WebView did not reconnect to the desktop controller'
  )
  await control.command('waitFor', `[data-testid="${taskRowTestId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.taskId === taskId &&
      snapshot.pane?.transcript?.loading === false,
    'Reloading did not restore the completed background conversation'
  )
  const reloadedSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.text.includes(BACKGROUND_COMPLETION_RESTORE_TEXT) &&
      snapshot.text.includes(BACKGROUND_FOLLOW_UP_RESTORE_PROMPT) &&
      snapshot.text.includes(BACKGROUND_FOLLOW_UP_RESTORE_TEXT) &&
      !snapshot.testIds.includes('assistant-stopped-notice') &&
      !snapshot.testIds.includes('thinking-indicator'),
    'Reloading lost or unsettled the completed background turns',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  const reloadedMessagesText = await control.command('getText', conversationMessageSelector)
  assertConversationTextOrder(reloadedMessagesText, [
    BACKGROUND_COMPLETION_RESTORE_PROMPT,
    BACKGROUND_COMPLETION_RESTORE_TEXT,
    BACKGROUND_FOLLOW_UP_RESTORE_PROMPT,
    BACKGROUND_FOLLOW_UP_RESTORE_TEXT,
  ])
  for (const text of [
    BACKGROUND_COMPLETION_RESTORE_PROMPT,
    BACKGROUND_COMPLETION_RESTORE_TEXT,
    BACKGROUND_FOLLOW_UP_RESTORE_PROMPT,
    BACKGROUND_FOLLOW_UP_RESTORE_TEXT,
  ]) {
    assert.equal(
      countTextOccurrences(reloadedMessagesText, text),
      1,
      `Reloading duplicated "${text}"`
    )
  }

  if (verifyModifierWheel) {
    await verifyModifierWheelConversation({ composerSelector, control, resultDir })
  }

  const completedTaskDebugSnapshot = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body')
  )
  const completedTaskAddress = completedTaskDebugSnapshot.workbench?.currentRuntimeTask
  assert.equal(
    completedTaskAddress?.taskId,
    taskId,
    'The completed task address was unavailable before My Work lifecycle verification'
  )
  await verifyCompletedTask?.(taskId)
  await control.command('dispatchRuntimeLifecycleEvent', 'body', {
    value: JSON.stringify({
      address: completedTaskAddress,
      type: 'transcript_received',
      transcript: {
        taskId,
        messages: [],
        running: true,
        turns: [],
      },
    }),
  })
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes(taskRowTestId) && !snapshot.testIds.includes(runningTaskTestId),
    'A stale running transcript revived the completed task'
  )

  await control.command('navigate', 'body', { value: '/' })
  await control.command('waitFor', '[data-testid="workspace-tab-strip"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
  const taskViewMenuButton = '[data-testid="runtime-task-view-menu-button"]'
  await control.command('waitFor', taskViewMenuButton, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', taskViewMenuButton)
  await control.command('click', '[data-testid="runtime-task-view-board"]')
  const completedColumnSelector = '[data-testid="cloud-todo-column-in_review"]'
  await control.command('scrollIntoView', completedColumnSelector)
  await control.command('waitFor', completedColumnSelector, {
    text: 'WEWORK_DESKTOP_E2E_BACKGROUND_COMPLETION_RESTORE',
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const runningColumnText = await control.command(
    'getText',
    '[data-testid="cloud-todo-column-in_progress"]'
  )
  assert.equal(
    runningColumnText.includes('WEWORK_DESKTOP_E2E_BACKGROUND_COMPLETION_RESTORE'),
    false,
    'The local task board revived a completed task from the stale running transcript'
  )
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', `[data-testid="${taskRowTestId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await verifySidebarShortcutNumbering({
    composerSelector,
    control,
    newChatSelector,
    resultDir,
    taskRowTestId,
    verifyModifierWheel,
  })
}

async function expandVisibleProjectTaskLists(control) {
  const expandSelector =
    '[data-testid^="project-runtime-tasks-expand-"]:not([inert] *, [aria-hidden="true"] *)'
  for (let step = 0; step < 6; step++) {
    if (Number(await control.command('getElementCount', expandSelector)) === 0) return
    await control.command('click', expandSelector)
  }
}

async function getVisibleShortcutTaskTestIds(control, viewport) {
  const ordered = JSON.parse(await control.command('getTestIdOrder', viewport))
  const candidates = ordered.filter(
    testId =>
      testId.startsWith('runtime-local-task-open-') ||
      testId.startsWith('local-harness-session-row-')
  )
  const visible = []
  for (const testId of candidates) {
    const count = Number(
      await control.command(
        'getElementCount',
        `[data-testid="${testId}"][data-sidebar-shortcut-task]:not([inert] *, [aria-hidden="true"] *)`
      )
    )
    if (count > 0) visible.push(testId)
  }
  return visible
}

async function ensureMinimumVisibleShortcutTasks({
  composerSelector,
  control,
  minimumCount,
  newChatSelector,
}) {
  const visibleTaskSelector = '[data-sidebar-shortcut-task]:not([inert] *, [aria-hidden="true"] *)'
  const createdTaskIds = []
  for (let attempt = 0; attempt < minimumCount + 4; attempt++) {
    await expandVisibleProjectTaskLists(control)
    if (Number(await control.command('getElementCount', visibleTaskSelector)) >= minimumCount) {
      return createdTaskIds
    }
    const createdRowTestId = await createCheckpointTaskFixture(
      control,
      composerSelector,
      newChatSelector
    )
    const createdTaskId = createdRowTestId.replace('runtime-local-task-row-', '')
    createdTaskIds.push(createdTaskId)
    await waitForSnapshot(
      control,
      snapshot => !snapshot.testIds.includes(`runtime-local-task-running-${createdTaskId}`),
      `Shortcut boundary fixture task ${createdTaskId} did not settle`
    )
  }
  await expandVisibleProjectTaskLists(control)
  const finalCount = Number(await control.command('getElementCount', visibleTaskSelector))
  assert.ok(
    finalCount >= minimumCount,
    `Expected at least ${minimumCount} visible shortcut tasks, found ${finalCount}`
  )
  return createdTaskIds
}

async function assertNumberedBoundary({
  control,
  firstRowSelector,
  ninthRowSelector,
  numberedTaskSelector,
  tenthRowSelector,
}) {
  assert.equal(
    Number(await control.command('getElementCount', numberedTaskSelector)),
    9,
    'Holding the modifier should number only the first nine visible tasks'
  )
  const firstBadgeContent = await control.command('getComputedStyleValue', firstRowSelector, {
    target: '::after',
    value: 'content',
  })
  assert.match(
    firstBadgeContent,
    /counter\(/,
    'Holding the modifier should display the task position on the trailing slot'
  )
  const modifierHint = process.platform === 'darwin' ? '⌘' : 'Ctrl+'
  assert.ok(
    firstBadgeContent.includes(modifierHint),
    `The badge should show the modifier hint ${modifierHint}, got: ${firstBadgeContent}`
  )
  assert.match(
    await control.command('getComputedStyleValue', ninthRowSelector, {
      target: '::after',
      value: 'content',
    }),
    /counter\(/,
    'Holding the modifier should display a badge on the ninth task'
  )
  assert.equal(
    await control.command('getComputedStyleValue', tenthRowSelector, {
      target: '::after',
      value: 'content',
    }),
    'none',
    'Holding the modifier should not display a badge on the tenth task'
  )
}

async function verifyModifierWheelScroll({
  control,
  resultDir,
  scrollerSelector,
  composerSelector,
  modifierKey,
  beforeScrollTop,
  beforeDevicePixelRatio,
}) {
  const client = await createDevtoolsClient(resultDir, DEFAULT_STEP_TIMEOUT_MS)
  const origin = await control.command('getLocationOrigin', 'body')
  const target = (await client({ action: 'targets' })).find(
    entry =>
      entry.type === 'window' &&
      entry.url.startsWith(origin + '/wework/app/') &&
      !entry.url.includes('startup-splash')
  )?.id
  assert.ok(target, 'The modifier-wheel regression must run against the real renderer')
  const renderer = (method, params) => client({ action: 'command', target, method, params })
  const rendererJson = async expression =>
    (await renderer('Runtime.evaluate', { returnByValue: true, expression })).result.value
  const modifierMask = modifierKey === 'Meta' ? 4 : 2
  const geometry = await rendererJson(`(() => {
      const scroller = document.querySelector(${JSON.stringify(scrollerSelector)})
      if (!scroller) return null
      const rect = scroller.getBoundingClientRect()
      return {
        x: Math.floor(rect.left + rect.width / 2),
        y: Math.floor(rect.top + rect.height / 2),
        scrollTop: scroller.scrollTop,
        devicePixelRatio: window.devicePixelRatio,
        hit: scroller.contains(document.elementFromPoint(
          Math.floor(rect.left + rect.width / 2),
          Math.floor(rect.top + rect.height / 2)
        )),
      }
    })()`)
  assert.ok(
    geometry?.hit,
    `The conversation was not hit-testable for native wheel input: ${JSON.stringify(geometry)}`
  )
  assert.equal(
    geometry.scrollTop,
    beforeScrollTop,
    'The conversation moved after the pre-wheel geometry read'
  )

  await control.command('nativeKeyDownOnly', composerSelector, { key: modifierKey })
  try {
    const keyPreparedScrollTop = await rendererJson(`(() => {
      const scroller = document.querySelector(${JSON.stringify(scrollerSelector)})
      return scroller ? scroller.scrollTop : null
    })()`)
    assert.equal(
      typeof keyPreparedScrollTop,
      'number',
      'The conversation scroll position was unavailable after key preparation'
    )
    await rendererJson(`(() => {
        window.__weworkModifierWheelEvent = null
        window.addEventListener(
          'wheel',
          event => {
            window.__weworkModifierWheelEvent = {
              metaKey: event.metaKey,
              ctrlKey: event.ctrlKey,
            }
          },
          { once: true, passive: true }
        )
      })()`)
    await renderer('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: geometry.x,
      y: geometry.y,
      deltaX: 0,
      deltaY: 240,
      modifiers: modifierMask,
    })
    const after = await waitForValue(
      async () =>
        rendererJson(`(() => {
          const scroller = document.querySelector(${JSON.stringify(scrollerSelector)})
          return scroller && {
            scrollTop: scroller.scrollTop,
            devicePixelRatio: window.devicePixelRatio,
          }
        })()`),
      value => value?.scrollTop > keyPreparedScrollTop + 20,
      'A modifier-assisted native wheel event did not scroll the conversation',
      DEFAULT_STEP_TIMEOUT_MS
    )
    assert.equal(
      after.devicePixelRatio,
      beforeDevicePixelRatio,
      'Modifier-assisted wheel input changed the page zoom factor'
    )
    const observedWheelEvent = await rendererJson('window.__weworkModifierWheelEvent')
    assert.ok(
      observedWheelEvent,
      'The conversation did not observe the modifier-assisted wheel event'
    )
    assert.equal(
      observedWheelEvent.metaKey,
      modifierKey === 'Meta',
      'The dispatched wheel event did not carry the Meta modifier'
    )
    assert.equal(
      observedWheelEvent.ctrlKey,
      modifierKey === 'Control',
      'The dispatched wheel event did not carry the Control modifier'
    )
    const evidence = {
      before: geometry,
      after: { ...after, keyPreparedScrollTop },
      modifierKey,
      observedWheelEvent,
    }
    await writeFile(
      join(resultDir, 'modifier-wheel-scroll.json'),
      `${JSON.stringify(evidence, null, 2)}
`,
      'utf-8'
    )
    return evidence
  } finally {
    await client({ action: 'detach', target })
    await control.command('nativeKeyUp', composerSelector, { key: modifierKey })
  }
}

function taskRowSelectorForButton(buttonTestId) {
  return `[data-sidebar-task-row]:has(> [data-testid="${buttonTestId}"])`
}

async function verifyModifierWheelConversation({ composerSelector, control, resultDir }) {
  const conversationScrollerSelector = '[data-testid="desktop-workbench-content"]'
  const conversationScroller = await getSingleElementMetrics(
    control,
    conversationScrollerSelector,
    'The modifier-wheel conversation scroll container'
  )
  assert.ok(
    conversationScroller.scrollHeight > conversationScroller.clientHeight + 100,
    `The conversation had insufficient scroll room for modifier-wheel input (${conversationScroller.scrollHeight}px/${conversationScroller.clientHeight}px)`
  )
  await control.command('scrollToRatioAsUser', conversationScrollerSelector, {
    value: '0.5',
  })
  const conversationMiddle = await getSingleElementMetrics(
    control,
    conversationScrollerSelector,
    'The conversation after moving away from the boundary'
  )
  assert.ok(
    conversationMiddle.scrollTop > 100 &&
      conversationMiddle.scrollHeight -
        conversationMiddle.clientHeight -
        conversationMiddle.scrollTop >
        100,
    `The conversation did not reach a middle scroll position before modifier-wheel input (${conversationMiddle.scrollTop}px)`
  )

  await verifyModifierWheelScroll({
    control,
    resultDir,
    scrollerSelector: conversationScrollerSelector,
    composerSelector,
    modifierKey: process.platform === 'darwin' ? 'Meta' : 'Control',
    beforeScrollTop: conversationMiddle.scrollTop,
    beforeDevicePixelRatio: conversationMiddle.devicePixelRatio,
  })
}

async function verifySidebarShortcutNumbering({
  composerSelector,
  control,
  newChatSelector,
  resultDir,
  taskRowTestId,
  verifyModifierWheel = true,
}) {
  const firstTask = '[data-sidebar-shortcut-task]:not([inert] *, [aria-hidden="true"] *)'
  const numberedTaskSelector =
    '[data-sidebar-shortcut-task][data-sidebar-shortcut-numbered]:not([inert] *, [aria-hidden="true"] *)'
  const sidebar = '[data-testid="desktop-sidebar"]'
  const viewport = '[data-testid="sidebar-worklists-scroll"]:not([inert] *, [aria-hidden="true"] *)'
  const primary = process.platform === 'darwin' ? 'Meta' : 'Control'
  const timeout = { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }

  const createdTaskIds = await ensureMinimumVisibleShortcutTasks({
    composerSelector,
    control,
    minimumCount: 10,
    newChatSelector,
  })
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, timeout)
  await control.command('waitFor', `[data-testid="${taskRowTestId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  const visibleTaskIds = await getVisibleShortcutTaskTestIds(control, viewport)
  assert.ok(
    visibleTaskIds.length >= 10,
    `Expected at least 10 visible shortcut tasks, found ${visibleTaskIds.length}`
  )
  const buttonId = await control.command('getAttribute', firstTask, { value: 'data-testid' })
  assert.ok(buttonId.startsWith('runtime-local-task-open-'), 'Expected a numbered conversation')
  assert.equal(buttonId, visibleTaskIds[0], 'Expected first shortcut task to match DOM order')
  const ninthButtonId = visibleTaskIds[8]
  const ninthSelector = `[data-testid="${ninthButtonId}"]`
  const tenthSelector = `[data-testid="${visibleTaskIds[9]}"]`
  const firstTitleSelector = `[data-testid="runtime-local-task-title-${buttonId.replace(
    'runtime-local-task-open-',
    ''
  )}"]`
  const readFirstTitleMetrics = async () => {
    const metrics = JSON.parse(await control.command('getElementMetrics', firstTitleSelector))
    assert.ok(metrics[0], 'Expected to find the first task title element')
    return metrics[0]
  }
  const titleMetricsBefore = await readFirstTitleMetrics()

  await control.command('nativeKeyDownOnly', composerSelector, { key: primary })
  const holdWatchDeadline = Date.now() + 150
  while (Date.now() < holdWatchDeadline) {
    assert.equal(
      Number(await control.command('getElementCount', `${viewport}[data-show-task-numbers]`)),
      0,
      'A quick modifier tap must not reveal task numbers during the hold'
    )
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  await control.command('nativeKeyUp', composerSelector, { key: primary })
  const releaseWatchDeadline = Date.now() + 600
  while (Date.now() < releaseWatchDeadline) {
    assert.equal(
      Number(await control.command('getElementCount', `${viewport}[data-show-task-numbers]`)),
      0,
      'A quick modifier tap must not reveal task numbers after the release'
    )
    await new Promise(resolve => setTimeout(resolve, 50))
  }

  for (const dismiss of ['release', 'blur']) {
    let released = false
    try {
      if (dismiss === 'release') {
        const elapsedMs = Number(
          await control.command('measureTaskShortcutReveal', composerSelector, {
            key: primary,
            target: viewport,
            ...timeout,
          })
        )
        assert.ok(
          elapsedMs >= 400,
          `Task numbers appeared ${elapsedMs} ms after the native keydown, before the 400 ms hold delay`
        )
      } else {
        await control.command('nativeKeyDownOnly', composerSelector, { key: primary })
      }
      await control.command('waitFor', `${viewport}[data-show-task-numbers]`, timeout)
      await assertNumberedBoundary({
        control,
        firstRowSelector: taskRowSelectorForButton(buttonId),
        ninthRowSelector: taskRowSelectorForButton(ninthButtonId),
        numberedTaskSelector,
        tenthRowSelector: taskRowSelectorForButton(visibleTaskIds[9]),
      })
      if (dismiss === 'release') {
        const shown = await readFirstTitleMetrics()
        assert.equal(
          shown.left,
          titleMetricsBefore.left,
          'Showing shortcut numbers must not shift the task title'
        )
        assert.equal(
          shown.width,
          titleMetricsBefore.width,
          'Showing shortcut numbers must not change the task title width'
        )
      }
      if (dismiss === 'blur') await control.command('blurMainWindow', 'body')
      else {
        await control.command('nativeKeyUp', composerSelector, { key: primary })
        released = true
      }
      await control.command('waitFor', `${viewport}:not([data-show-task-numbers])`, timeout)
      if (dismiss === 'release') {
        const hidden = await readFirstTitleMetrics()
        assert.equal(
          hidden.left,
          titleMetricsBefore.left,
          'Hiding shortcut numbers must not move the task title'
        )
        assert.equal(
          hidden.width,
          titleMetricsBefore.width,
          'Hiding shortcut numbers must not change the task title width'
        )
      }
      assert.equal(
        Number(await control.command('getElementCount', numberedTaskSelector)),
        0,
        'Dismissing the modifier should clear numbered task markers'
      )
    } finally {
      if (!released) {
        await control.command('nativeKeyUp', composerSelector, { key: primary })
      }
    }
  }

  const topNineTaskIds = visibleTaskIds
    .slice(0, 9)
    .filter(id => id.startsWith('runtime-local-task-open-'))
    .map(id => id.replace('runtime-local-task-open-', ''))
  const shiftTaskId = createdTaskIds.find(id => topNineTaskIds.includes(id)) ?? topNineTaskIds[0]
  assert.ok(shiftTaskId, 'Expected a top-nine runtime task to exercise live list changes')
  const shiftRowSelector = `[data-testid="runtime-local-task-row-${shiftTaskId}"]`
  const shiftArchiveSelector = `[data-testid="runtime-local-task-archive-${shiftTaskId}"]`
  const shiftToastSelector = `[data-testid="runtime-local-task-archive-toast-${shiftTaskId}"]`
  const shiftUndoSelector = `[data-testid="runtime-local-task-archive-undo-${shiftTaskId}"]`

  await control.command('nativeKeyDownOnly', composerSelector, { key: primary })
  try {
    await control.command('waitFor', `${viewport}[data-show-task-numbers]`, timeout)
    await control.command('scrollIntoView', shiftRowSelector)
    await control.command('hover', shiftRowSelector)
    await control.command('clickWhenEnabled', shiftArchiveSelector, timeout)
    await control.command('waitFor', shiftToastSelector, timeout)
    await control.command('waitFor', `${tenthSelector}[data-sidebar-shortcut-numbered]`, timeout)
    assert.match(
      await control.command('getComputedStyleValue', taskRowSelectorForButton(visibleTaskIds[9]), {
        target: '::after',
        value: 'content',
      }),
      /counter\(/,
      'Removing a task while holding the modifier should promote the tenth task into slot nine'
    )
    assert.equal(
      Number(await control.command('getElementCount', numberedTaskSelector)),
      9,
      'Live list updates while holding the modifier should preserve the nine-task limit'
    )
    await control.command('clickWhenEnabled', shiftUndoSelector, timeout)
    await control.command(
      'waitFor',
      `${tenthSelector}:not([data-sidebar-shortcut-numbered])`,
      timeout
    )
    assert.equal(
      await control.command('getComputedStyleValue', taskRowSelectorForButton(visibleTaskIds[9]), {
        target: '::after',
        value: 'content',
      }),
      'none',
      'Restoring the task while holding the modifier should remove the badge from the tenth task'
    )
    assert.equal(
      Number(await control.command('getElementCount', numberedTaskSelector)),
      9,
      'Restoring a task while holding the modifier should keep nine numbered tasks'
    )
  } finally {
    await control.command('nativeKeyUp', composerSelector, { key: primary })
  }
  await control.command('waitFor', `${viewport}:not([data-show-task-numbers])`, timeout)

  let sidebarCollapsed = false
  try {
    await control.command('toggleSidebar', '')
    sidebarCollapsed = true
    await control.command('waitFor', `${sidebar}[aria-hidden="true"]`, timeout)
    await control.command('nativeKeyDownOnly', composerSelector, { key: primary })
    try {
      await control.command(
        'waitFor',
        `${sidebar} [data-testid="sidebar-worklists-scroll"][data-show-task-numbers]`,
        timeout
      )
      assert.equal(
        Number(
          await control.command('getElementCount', `${sidebar} [data-sidebar-shortcut-numbered]`)
        ),
        0,
        'Collapsed sidebar tasks should not be numbered while hidden'
      )
      await control.command('toggleSidebar', '')
      sidebarCollapsed = false
      await control.command('waitFor', `${sidebar}:not([aria-hidden="true"])`, timeout)
      await control.command('waitFor', `${viewport} [data-sidebar-shortcut-numbered]`, timeout)
      await assertNumberedBoundary({
        control,
        firstRowSelector: taskRowSelectorForButton(buttonId),
        ninthRowSelector: taskRowSelectorForButton(ninthButtonId),
        numberedTaskSelector,
        tenthRowSelector: taskRowSelectorForButton(visibleTaskIds[9]),
      })
    } finally {
      await control.command('nativeKeyUp', composerSelector, { key: primary })
    }
    await control.command('waitFor', `${viewport}:not([data-show-task-numbers])`, timeout)
    await control.command('finishAnimations', 'body')
  } finally {
    if (sidebarCollapsed) {
      await control.command('toggleSidebar', '')
      await control.command('waitFor', `${sidebar}:not([aria-hidden="true"])`, timeout)
      await control.command('finishAnimations', 'body')
    }
  }

  await control.command('nativePress', composerSelector, { key: `${primary}+1` })
  await control.command('waitFor', `[aria-current="page"] > [data-testid="${buttonId}"]`, timeout)
  await control.command('waitFor', composerSelector, timeout)
  await control.command('nativePress', composerSelector, { key: `${primary}+9` })
  await control.command(
    'waitFor',
    `[aria-current="page"] > [data-testid="${ninthButtonId}"]`,
    timeout
  )
  await control.command('click', newChatSelector)
  await control.command('waitFor', composerSelector, timeout)
}

async function waitForTaskRowByText(control, expectedText) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const candidates = snapshot.testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
    for (const testId of candidates) {
      const rowText = await control.command('getText', `[data-testid="${testId}"]`)
      if (rowText.includes(expectedText)) return testId
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(`The sidebar did not expose a task row containing ${expectedText}`)
}

async function verifyRunningFollowUpFork({
  composerSelector,
  control,
  executorHome,
  sourceTaskRowTestId,
}) {
  const sourceTaskId = sourceTaskRowTestId.replace('runtime-local-task-row-', '')
  const previousTask = findRuntimeWorkTask(
    JSON.parse(await control.command('getLocalRuntimeWork', 'body')),
    sourceTaskId
  )
  assert.equal(previousTask?.running, false, 'The source turn must be complete before follow-up')
  assert.equal(typeof previousTask?.completedAt, 'number')
  control.setScenario('running_fork_follow_up')
  try {
    await sendPromptUntilScenarioRequest(
      control,
      composerSelector,
      RUNNING_FORK_FOLLOW_UP_PROMPT,
      'running_fork_follow_up'
    )
    const runningTask = findRuntimeWorkTask(
      JSON.parse(await control.command('getLocalRuntimeWork', 'body')),
      sourceTaskId
    )
    assert.equal(runningTask?.running, true, 'The held follow-up must remain running')
    assert.ok(
      runningTask.updatedAt > previousTask.completedAt,
      'The follow-up projection must be newer than the previous completion'
    )
    await control.command('waitFor', '[data-testid="pause-response-button"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const firstTurnForkButtonSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-testid="fork-message-button"]`
    await control.command(
      'scrollToRatioAsUser',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-content"]`,
      { value: '0' }
    )
    await control.command('scrollIntoView', firstTurnForkButtonSelector)
    await control.command('waitFor', firstTurnForkButtonSelector, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await captureVerificationScreenshot(control, 'running-follow-up-fork-01-streaming.png')

    await control.command(
      'clickDescendantInElementWithText',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      {
        target: '[data-testid="fork-message-button"]',
        text: COMPLETION_TEXT,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    const forkTaskRowTestId = await waitForForkTaskRow(control, sourceTaskId, 15_000)
    assert.notEqual(
      forkTaskRowTestId,
      sourceTaskRowTestId,
      'Forking the first turn reused the running source task'
    )

    const forkTaskId = forkTaskRowTestId.replace('runtime-local-task-row-', '')
    const forkTask = readPersistedRuntimeWorkTask(executorHome, forkTaskId)
    assert.equal(
      forkTask?.parent?.taskId,
      sourceTaskId,
      'Forking during a follow-up did not persist the source task relationship'
    )
    assert.ok(
      forkTask?.parent?.lastTurnId,
      'Forking during a follow-up did not persist the selected first turn'
    )
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: COMPLETION_TEXT,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const forkSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
    assert.equal(
      forkSnapshot.text.includes(RUNNING_FORK_FOLLOW_UP_PROMPT),
      false,
      'The forked task included the in-flight follow-up after the selected turn'
    )
    await captureVerificationScreenshot(control, 'running-follow-up-fork-02-target-open.png')
  } finally {
    control.releaseRunningForkFollowUpResponse()
  }

  await ensureTaskRowVisible(control, sourceTaskRowTestId)
  // Completing the held turn can reorder the preview between the snapshot and click.
  await control.command('clickWhenEnabled', `[data-testid="${sourceTaskRowTestId}"]`)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: RUNNING_FORK_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const settledTask = readPersistedRuntimeWorkTask(executorHome, sourceTaskId)
  assert.ok(settledTask, 'The completed follow-up must remain in the task store')
  assert.equal(
    Object.hasOwn(settledTask, 'turn_status'),
    false,
    'The completed source follow-up leaked process-local turn status into the task store'
  )
}

const KEYED_FORK_METHOD = 'runtime.tasks.fork_at_turn_keyed'
const FORK_REPLAY_METHOD = 'runtime.tasks.replay_fork_at_turn'

async function verifyForkRecoveryConfirmation({
  clickFork,
  completionText,
  control,
  executorHome,
  forkRecoveryGate,
  resultDir,
  sourceTaskId,
  transportGates,
}) {
  const faultResponseId = 'completed-turn-fork-native-disconnect'
  const replayRequestId = 'completed-turn-fork-replay-request'
  const reopenedResponseId = 'completed-turn-fork-dialog-reopened'
  const unexpectedForkId = 'completed-turn-fork-unconfirmed-dispatch'
  const dialog = '[data-testid="fork-recovery-dialog"]'
  const dialogVisible = () =>
    control.command('waitFor', dialog, {
      text: completionText,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      visible: true,
    })

  const receiptDirectory = join(executorHome, 'runtime-work')
  const existingReceipts = new Set(
    await readdir(receiptDirectory).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
  )
  await forkRecoveryGate.arm()
  let blocked
  let forkOperationId
  let receipt
  try {
    await transportGates.arm({
      id: faultResponseId,
      kind: 'response',
      name: KEYED_FORK_METHOD,
      hold: false,
    })
    await clickFork()
    blocked = await forkRecoveryGate.wait()
    const newReceipts = (await readdir(receiptDirectory)).filter(
      name => /^fork-pending-[a-f0-9-]{36}\.json$/.test(name) && !existingReceipts.has(name)
    )
    assert.equal(newReceipts.length, 1, 'The native fork must have one new keyed receipt')
    const [receiptFile] = newReceipts
    forkOperationId = receiptFile.slice('fork-pending-'.length, -'.json'.length)
    const source = readPersistedRuntimeWorkTask(executorHome, sourceTaskId)
    assert.equal(blocked.threadId, source?.threadId ?? source?.thread_id)
    assert.ok(blocked.lastTurnId, 'The relay did not intercept a real completed-turn fork')
    receipt = JSON.parse(await readFile(join(receiptDirectory, receiptFile), 'utf8')).receipt
    assert.equal(receipt.state, 'creating', 'The Executor must persist recovery before native send')
    assert.equal(receipt.turn_id, blocked.lastTurnId)
  } finally {
    // The release closes the real transport instead of delivering the held request.
    await forkRecoveryGate.release()
  }
  const { params, result } = (await transportGates.wait(faultResponseId)).value
  assert.equal(params.forkOperationId, forkOperationId)
  assert.equal(result.forkOperationId, forkOperationId)
  assert.equal(result.accepted, false)
  assert.equal(result.code, 'fork_recovery_required')
  assert.ok(result.forkRecoveryToken, 'The Executor did not require exact confirmation')
  assert.equal(receipt.recovery_token, result.forkRecoveryToken)
  await dialogVisible()

  const exactIntent = [{ path: 'params.forkOperationId', equals: forkOperationId }]
  for (const [id, kind, name] of [
    [replayRequestId, 'request', FORK_REPLAY_METHOD],
    [reopenedResponseId, 'response', FORK_REPLAY_METHOD],
    [unexpectedForkId, 'response', KEYED_FORK_METHOD],
  ]) {
    await transportGates.arm({ id, kind, name, where: exactIntent, hold: false })
  }
  const executorLog = join(resultDir, 'executor.log')
  const logOffset = (await readFile(executorLog, 'utf8')).length
  await control.command('clickWhenEnabled', '[data-testid="fork-recovery-cancel"]')
  await control.command('waitFor', dialog, { visible: false, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  // The request gate retains the first match throughout this negative observation window.
  await delay(500)
  assert.equal(await transportGates.read(replayRequestId), null, 'Cancel sent a fork replay')
  await clickFork()
  const replayRequest = (await transportGates.wait(replayRequestId)).value.params
  assert.equal(replayRequest.forkOperationId, forkOperationId)
  assert.equal(replayRequest.lastTurnId, params.lastTurnId)
  assert.equal(replayRequest.forkRecoveryToken, undefined)
  const reopened = (await transportGates.wait(reopenedResponseId)).value
  assert.equal(reopened.params.lastTurnId, params.lastTurnId)
  assert.equal(reopened.params.forkRecoveryToken, undefined)
  assert.equal(reopened.result.code, 'fork_recovery_required')
  assert.equal(reopened.result.forkRecoveryToken, result.forkRecoveryToken)
  await dialogVisible()
  assert.equal(await transportGates.read(unexpectedForkId), null, 'An unconfirmed native fork ran')
  const log = (await readFile(executorLog, 'utf8')).slice(logOffset)
  const replays = log.match(
    /app IPC request started .*method=runtime\.tasks\.replay_fork_at_turn\b/g
  )
  assert.equal(replays?.length, 1, 'Only reopening the dialog may replay before confirmation')
  await transportGates.reset()
  return {
    operationId: forkOperationId,
    token: result.forkRecoveryToken,
    submittedTurnId: params.lastTurnId,
    nativeTurnId: blocked.lastTurnId,
  }
}

async function verifyLostForkAcknowledgement({
  ack,
  clickFork,
  control,
  nativeFork,
  retryId,
  retryRequestId,
  sourceTaskRowTestId,
  transportGates,
}) {
  const nextForkId = 'completed-turn-fork-after-lost-ack'
  const retiredTicketId = 'completed-turn-fork-old-ack-ticket-retired'
  const originalOperationId = nativeFork.forkOperationId
  const ticketKey = createHash('sha256').update(originalOperationId).digest('hex')
  await transportGates.arm({
    id: nextForkId,
    kind: 'response',
    name: KEYED_FORK_METHOD,
    where: [
      { path: 'params.source.taskId', equals: ack.params.source.taskId },
      { path: 'params.lastTurnId', equals: ack.params.lastTurnId },
    ],
    hold: false,
  })
  await transportGates.arm({
    id: retiredTicketId,
    kind: 'response',
    name: 'rendererStorage.writePendingForkOperation',
    where: [
      { path: 'params.key', equals: ticketKey },
      { path: 'params.raw', equals: null },
    ],
    hold: false,
  })

  const waitForActiveTask = (taskId, message) =>
    waitForWorkbenchDebugState(
      control,
      snapshot => snapshot.workbench?.currentRuntimeTask?.taskId === taskId,
      message
    )
  await waitForActiveTask(nativeFork.target.taskId, 'The first fork did not open')
  await ensureTaskRowVisible(control, sourceTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${sourceTaskRowTestId}"]`)
  await waitForActiveTask(ack.params.source.taskId, 'The original fork source did not reopen')
  // Check the request gate in the renderer immediately before dispatching the click.
  await clickFork({ requireUncapturedTransportGate: retryRequestId })
  const [retryRequest, retried, next, retired] = await Promise.all(
    [retryRequestId, retryId, nextForkId, retiredTicketId].map(id =>
      transportGates.wait(id).then(gate => gate.value)
    )
  )
  assert.deepEqual(retried.params, retryRequest.params)
  assert.equal(retried.result.accepted, true, JSON.stringify(retried.result))
  assert.deepEqual(retried.params.target, ack.params.target)
  assert.equal(retried.params.forkRecoveryToken, undefined)
  assert.equal(next.result.accepted, true, JSON.stringify(next.result))
  assert.ok(next.result.forkOperationId, 'The next explicit fork was not keyed')
  assert.equal(next.result.forkOperationId, next.params.forkOperationId)
  assert.notEqual(next.result.forkOperationId, originalOperationId)
  assert.notEqual(next.result.target?.threadId, nativeFork.target.threadId)
  assert.match(retired.params.acknowledgementOwner, /^[a-f0-9]{64}$/)
  assert.match(retired.params.expected, /^[a-f0-9]{64}$/)
  const ticketRemains = JSON.parse(
    await control.command('hasForkAcknowledgement', 'body', {
      value: JSON.stringify({
        key: retired.params.key,
        acknowledgementOwner: retired.params.acknowledgementOwner,
      }),
    })
  )
  assert.equal(ticketRemains, false, 'The old Electron acknowledgement ticket was not removed')
  await waitForActiveTask(next.result.target.taskId, 'The next explicit fork did not open')
  const originalForkRow = `runtime-local-task-row-${nativeFork.target.taskId}`
  await ensureTaskRowVisible(control, originalForkRow)
  await control.command('clickWhenEnabled', `[data-testid="${originalForkRow}"]`)
  await waitForActiveTask(
    nativeFork.target.taskId,
    'The first fork did not reopen for its follow-up'
  )
}

async function verifyCompletedTurnFork({
  completionText = COMPLETION_TEXT,
  composerSelector,
  control,
  executorHome,
  forkRecoveryGate,
  readTask = taskId => readPersistedRuntimeWorkTask(executorHome, taskId),
  resultDir,
  sourceTaskRowTestId,
  workspacePath,
}) {
  const sourceTaskId = sourceTaskRowTestId.replace('runtime-local-task-row-', '')
  const firstTurnForkButtonSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-testid="fork-message-button"]`
  await control.command('scrollIntoView', firstTurnForkButtonSelector)
  await control.command('waitFor', firstTurnForkButtonSelector, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'completed-turn-fork-01-source-ready.png')
  const transportGates = runtimeTransportGates(control)
  const dropGateId = 'completed-turn-fork-response-drop'
  const replayGateId = 'completed-turn-fork-response-replay'
  const ackGateId = 'completed-turn-fork-receipt-ack'
  const ackRetryId = 'completed-turn-fork-ack-retry'
  const ackRetryRequestId = 'completed-turn-fork-ack-retry-request'
  const clickFork = (options = {}) =>
    control.command(
      'clickDescendantInElementWithText',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      {
        target: '[data-testid="fork-message-button"]',
        text: completionText,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        ...options,
      }
    )
  let confirmation
  let nativeFork
  try {
    if (forkRecoveryGate) {
      confirmation = await verifyForkRecoveryConfirmation({
        clickFork,
        completionText,
        control,
        executorHome,
        forkRecoveryGate,
        resultDir,
        sourceTaskId,
        transportGates,
      })
    }
    // Drop delivery of an actual accepted fork, without changing native state.
    await transportGates.arm({
      id: dropGateId,
      kind: 'response',
      name: KEYED_FORK_METHOD,
      where: [{ path: 'params.forkReceiptAckChildId', equals: undefined }],
      drop: true,
    })
    if (confirmation) {
      await control.command('clickWhenEnabled', '[data-testid="fork-recovery-confirm"]')
    } else {
      await clickFork()
    }
    const dropped = await transportGates.wait(dropGateId)
    assert.equal(dropped.dropped, true)
    nativeFork = dropped.value.result
    assert.equal(nativeFork.accepted, true, JSON.stringify(nativeFork))
    assert.ok(nativeFork.forkOperationId, 'The real desktop fork did not use a keyed operation')
    assert.ok(nativeFork.target?.threadId, 'The real desktop fork returned no native child')
    if (confirmation) {
      assert.equal(nativeFork.forkOperationId, confirmation.operationId)
      assert.equal(dropped.value.params.forkRecoveryToken, confirmation.token)
      assert.equal(dropped.value.params.lastTurnId, confirmation.submittedTurnId)
      await control.command('waitFor', '[data-testid="fork-recovery-dialog"]', {
        visible: false,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
    }
    await transportGates.reset()
    await transportGates.arm({
      id: replayGateId,
      kind: 'response',
      name: FORK_REPLAY_METHOD,
      where: [
        { path: 'params.forkReceiptAckChildId', equals: undefined },
        { path: 'params.forkOperationId', equals: nativeFork.forkOperationId },
      ],
      hold: false,
    })
    const ackRule = {
      kind: 'response',
      name: FORK_REPLAY_METHOD,
      where: [
        { path: 'params.forkOperationId', equals: nativeFork.forkOperationId },
        { path: 'params.forkReceiptAckChildId', equals: nativeFork.target.threadId },
      ],
      hold: false,
    }
    // Only Local Core drops delivery; Cloud still observes the first successful ACK.
    await transportGates.arm({ ...ackRule, id: ackGateId, drop: Boolean(forkRecoveryGate) })
    if (forkRecoveryGate) {
      await transportGates.arm({ ...ackRule, id: ackRetryId })
      await transportGates.arm({
        ...ackRule,
        kind: 'request',
        id: 'completed-turn-fork-first-ack-request',
      })
      await transportGates.arm({ ...ackRule, kind: 'request', id: ackRetryRequestId })
    }
    // The action waits until the first click settles and becomes enabled again.
    await clickFork()
    const replayed = (await transportGates.wait(replayGateId)).value.result
    assert.equal(replayed.accepted, true, JSON.stringify(replayed))
    assert.equal(replayed.forkOperationId, nativeFork.forkOperationId)
    assert.equal(replayed.target?.threadId, nativeFork.target.threadId)
    const acknowledgement = await transportGates.wait(ackGateId)
    const ack = acknowledgement.value
    assert.equal(ack.result.accepted, true, JSON.stringify(ack.result))
    if (executorHome) {
      await assert.rejects(
        readFile(
          join(executorHome, 'runtime-work', `fork-pending-${nativeFork.forkOperationId}.json`)
        ),
        { code: 'ENOENT' }
      )
    }
    if (forkRecoveryGate) {
      assert.equal(acknowledgement.dropped, true, 'The first ACK response reached the renderer')
      await verifyLostForkAcknowledgement({
        ack,
        clickFork,
        control,
        nativeFork,
        retryId: ackRetryId,
        retryRequestId: ackRetryRequestId,
        sourceTaskRowTestId,
        transportGates,
      })
    }
  } finally {
    try {
      await transportGates.reset()
    } finally {
      await forkRecoveryGate?.disarm()
    }
  }
  const forkTaskRowTestId = await waitForForkTaskRow(control, sourceTaskId, DEFAULT_STEP_TIMEOUT_MS)
  assert.notEqual(
    forkTaskRowTestId,
    sourceTaskRowTestId,
    'Forking reused the source task instead of creating an independent task'
  )
  const forkTaskId = forkTaskRowTestId.replace('runtime-local-task-row-', '')
  const [sourceTask, forkTask] = await Promise.all([readTask(sourceTaskId), readTask(forkTaskId)])
  assert.equal(forkTask?.threadId ?? forkTask?.thread_id, nativeFork.target.threadId)
  if (confirmation) assert.equal(forkTask?.parent?.lastTurnId, confirmation.nativeTurnId)
  assert.equal(
    sourceTask?.workspacePath ?? sourceTask?.workspace_path,
    workspacePath,
    'The source task did not use the selected project workspace'
  )
  assert.equal(
    forkTask?.workspacePath ?? forkTask?.workspace_path,
    workspacePath,
    'The forked task did not inherit the source workspace'
  )
  assert.equal(
    forkTask?.parent?.taskId,
    sourceTaskId,
    'The backend did not persist the fork parent relationship'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: completionText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'completed-turn-fork-02-target-open.png')

  control.setScenario('fork_follow_up')
  const forkFollowUpRequest = await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    FORK_FOLLOW_UP_PROMPT,
    'fork_follow_up'
  )
  assert.ok(
    JSON.stringify(forkFollowUpRequest.body).includes(FORK_FOLLOW_UP_PROMPT),
    'The forked task did not accept an independent follow-up'
  )
  assert.equal(
    JSON.stringify(forkFollowUpRequest.body).includes(FORK_ENCRYPTED_CONTENT),
    false,
    'The forked request forwarded opaque encrypted reasoning history'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FORK_FOLLOW_UP_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'completed-turn-fork-03-follow-up-complete.png')

  await control.command('click', `[data-testid="${sourceTaskRowTestId}"]`)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: completionText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const sourceSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.ok(
    !sourceSnapshot.text.includes(FORK_FOLLOW_UP_PROMPT) &&
      !sourceSnapshot.text.includes(FORK_FOLLOW_UP_COMPLETION_TEXT),
    'The fork follow-up mutated the source task transcript'
  )
  await captureVerificationScreenshot(control, 'completed-turn-fork-04-source-unchanged.png')
}

export {
  verifyBackgroundCompletionRestore,
  waitForTaskRowByText,
  verifyRunningFollowUpFork,
  verifyCompletedTurnFork,
}
