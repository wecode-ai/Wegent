import { readNativeToolCallId } from './native-tool-call-id.mjs'
import { waitForClosedStartupSplash } from './native-window-state.mjs'
import { readFile, readdir } from 'node:fs/promises'
import { waitForElementTop, waitForElementWidth } from './layout-metrics.mjs'
import { verifyConversationDiagrams } from './conversation-diagrams.mjs'
import {
  verifyComposerFadeAfterSubmit,
  verifyComposerFadeBeforeSubmit,
} from './composer-scroll-fade.mjs'
import { verifyComposerMarkdownDraftAcknowledgement } from './composer-markdown-draft.mjs'

import { sendPrompt } from './conversation-navigation.mjs'
import { verifyShortConversationTopAlignment } from './conversation-short-layout.mjs'
import { verifyConversationPanelLayout } from './conversation-panel-layout.mjs'
import { distanceFromBottom, distanceFromTop } from './streaming-text-fixture.mjs'
import {
  verifyConversationShortcuts,
  verifyEmptyConversationFind,
} from './conversation-shortcuts.mjs'

import { ensureTaskRowVisible, waitForScenarioRequestCount } from './memory-tool-flows.mjs'
import { waitForCompletedRuntimeTaskThread, waitForForkTaskRow } from './runtime-task-evidence.mjs'

import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  COMPOSER_READY_STABILITY_MS,
  CONVERSATION_SWITCH_RACE_PROMPT,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  FORK_FOLLOW_UP_COMPLETION_TEXT,
  FORK_FOLLOW_UP_PROMPT,
  FRESH_CHAT_COMPLETION_TEXT,
  FRESH_CHAT_PROMPT,
  SHORT_CONVERSATION_MAX_MESSAGE_TOP_OFFSET,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  createSingleRootLocalProject,
  join,
  pathExists,
  resultDir,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  withTimeout,
  waitForLogPattern,
  writeFile,
} from './shared.mjs'

import {
  captureVerificationScreenshot,
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

async function verifyShortConversationLayout({
  newChatSelector = '[data-testid="new-chat-button"]',
  verifySubmittedTask,
  composerSelector,
  control,
  restartDesktopApp,
}) {
  const taskRowsBeforeConversation = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )
  await prepareCompletedTurnScreenshot(control)
  await verifyEmptyConversationFind(control, composerSelector, resultDir)
  await captureVerificationScreenshot(control, 'short-conversation-00-ready.png')
  await control.command('fill', composerSelector, { value: FRESH_CHAT_PROMPT })
  await control.command('waitFor', composerSelector, {
    text: FRESH_CHAT_PROMPT,
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'short-conversation-01-prompt-filled.png')
  await control.command('press', composerSelector, { key: 'Enter' })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const followUpPrompt = `${FRESH_CHAT_PROMPT} FOLLOW_UP\n${Array.from({ length: 40 }, (_, index) => `Expansion line ${index + 1}`).join('\n')}`
  // Prime scrolling while preserving the existing follow-up submission path.
  await verifyComposerFadeBeforeSubmit(control, composerSelector, followUpPrompt)
  await sendPrompt(control, composerSelector, followUpPrompt)
  await waitForScenarioRequestCount(control, 'fresh_chat', 2)
  await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyComposerFadeAfterSubmit(control, composerSelector)
  await verifyComposerMarkdownDraftAcknowledgement(control, composerSelector)
  await verifyShortConversationTopAlignment(control, 'The initial four-message conversation')
  await verifyConversationPanelLayout(control)
  const shortConversationTaskRowTestId = await waitForNewTaskRow(
    control,
    taskRowsBeforeConversation,
    'WEWORK_DESKTOP_E2E_FRESH_CHAT'
  )
  await verifySubmittedTask?.()
  await verifyConversationRenameSpaceDoesNotDrag(control, shortConversationTaskRowTestId)
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  await control.command('clickWhenEnabled', `[data-testid="${shortConversationTaskRowTestId}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`)
  await waitForComposerFocus(
    control,
    DEFAULT_STEP_TIMEOUT_MS,
    'Clicking the conversation surface did not restore keyboard focus to the composer'
  )

  const scroller = await getSingleElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll"]`,
    'The short conversation message scroller'
  )
  const userMessages = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  )
  const assistantMessages = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
  )
  const virtualRows = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll-content"] [data-index]`
  )
  assert.equal(userMessages.length, 2, 'The short conversation did not render both user messages')
  assert.equal(
    assistantMessages.length,
    2,
    'The reopened short conversation did not render both assistant messages'
  )
  assert.equal(
    virtualRows.length,
    4,
    'The unified virtual list did not mount every short-conversation turn'
  )
  for (const [index, row] of virtualRows.entries()) {
    assert.ok(row.height > 0, `Short-conversation virtual row ${index} has no layout height`)
    if (index > 0)
      assert.ok(
        row.top >= virtualRows[index - 1].bottom - 1,
        `Short-conversation virtual rows overlap: ${JSON.stringify({ previous: virtualRows[index - 1], row })}`
      )
  }
  const conversationSnapshot = JSON.parse(
    await control.command(
      'snapshot',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll-content"]`
    )
  )
  assert.ok(
    countTextOccurrences(conversationSnapshot.text, FRESH_CHAT_PROMPT) >= 2,
    'The reopened virtualized conversation lost an earlier user message'
  )
  assert.ok(
    countTextOccurrences(conversationSnapshot.text, FRESH_CHAT_COMPLETION_TEXT) >= 2,
    'The reopened virtualized conversation lost an earlier assistant message'
  )
  const firstMessage = userMessages[0]
  const messageTopOffset = firstMessage.top - scroller.top
  await writeFile(
    join(resultDir, 'short-conversation-layout-metrics.json'),
    `${JSON.stringify(
      {
        assistantMessages,
        firstMessage,
        messageTopOffset,
        scroller,
        userMessages,
        virtualRows,
      },
      null,
      2
    )}\n`
  )
  await captureVerificationScreenshot(control, 'short-conversation-02-completed-top-aligned.png')

  assert.ok(
    messageTopOffset >= 0,
    'The first short-conversation message rendered above the viewport'
  )
  assert.ok(
    messageTopOffset <= SHORT_CONVERSATION_MAX_MESSAGE_TOP_OFFSET,
    `The short conversation left ${messageTopOffset}px of blank space above its first message`
  )

  const toggleSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="toggle-user-message-button"]`
  const expandableContentSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]:has([data-testid="toggle-user-message-button"]) [data-testid="user-message-content"]`
  const beforeExpansion = await getSingleElementMetrics(
    control,
    expandableContentSelector,
    'The collapsed user message'
  )
  await control.command('click', toggleSelector)
  await control.command('waitFor', `${toggleSelector}[aria-expanded="true"]`, { stableMs: 300 })
  const afterExpansion = await getSingleElementMetrics(
    control,
    expandableContentSelector,
    'The expanded user message'
  )
  assert.ok(
    afterExpansion.height > beforeExpansion.height,
    'Expanding the user message did not reveal more content'
  )
  assert.ok(
    Math.abs(afterExpansion.top - beforeExpansion.top) <= 8,
    `Expanding the user message moved its top from ${beforeExpansion.top}px to ${afterExpansion.top}px`
  )
  await control.command('click', toggleSelector)
  await control.command('waitFor', `${toggleSelector}[aria-expanded="false"]`, { stableMs: 300 })

  const taskRowsBeforeRace = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )
  const concurrentRequestCount = control.scenarioRequests.get('concurrent_memory')?.length ?? 0
  control.setScenario('concurrent_memory')
  await control.command('click', newChatSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await sendPrompt(control, composerSelector, CONVERSATION_SWITCH_RACE_PROMPT)
  await control.awaitScenarioRequestCount('concurrent_memory', concurrentRequestCount + 1)
  const runningTaskRowTestId = await waitForNewTaskRow(
    control,
    taskRowsBeforeRace,
    'WEWORK_DESKTOP_E2E_CONCURRENT_MEMORY_1'
  )
  await verifySubmittedTask?.()
  await assertNewTaskPrecedesExistingTask(
    control,
    runningTaskRowTestId,
    shortConversationTaskRowTestId
  )

  await ensureTaskRowVisible(control, shortConversationTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${shortConversationTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await ensureTaskRowVisible(control, runningTaskRowTestId)
  await control.command('clickThenMacrotask', `[data-testid="${runningTaskRowTestId}"]`, {
    target: `[data-testid="${shortConversationTaskRowTestId}"]`,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  const restoredAfterRace = JSON.parse(
    await control.command(
      'snapshot',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll-content"]`
    )
  )
  assert.ok(
    countTextOccurrences(restoredAfterRace.text, FRESH_CHAT_PROMPT) >= 2,
    'Rapid conversation switching lost an earlier user message'
  )
  assert.ok(
    countTextOccurrences(restoredAfterRace.text, FRESH_CHAT_COMPLETION_TEXT) >= 2,
    'Rapid conversation switching lost an earlier assistant message'
  )
  await captureVerificationScreenshot(control, 'short-conversation-03-rapid-switch-restored.png')
  control.releaseConcurrentMemoryResponses()
  const runningTaskId = runningTaskRowTestId.replace('runtime-local-task-row-', '')
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(`runtime-local-task-running-${runningTaskId}`),
    'The rapid-switch background task did not settle after its response was released'
  )
  const settledAfterRace = JSON.parse(
    await control.command(
      'snapshot',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll-content"]`
    )
  )
  assert.ok(
    countTextOccurrences(settledAfterRace.text, FRESH_CHAT_PROMPT) >= 2,
    'The settled rapid switch lost an earlier user message'
  )
  assert.ok(
    countTextOccurrences(settledAfterRace.text, FRESH_CHAT_COMPLETION_TEXT) >= 2,
    'The settled rapid switch lost an earlier assistant message'
  )
  assert.equal(
    settledAfterRace.text.includes(CONVERSATION_SWITCH_RACE_PROMPT),
    false,
    'The late background transcript leaked into the restored conversation'
  )
  control.setScenario('fresh_chat')
  await restartDesktopApp()
  await waitForClosedStartupSplash(control, DEFAULT_STEP_TIMEOUT_MS)
  await control.command('focusMainWindow', 'body')
  await ensureTaskRowVisible(control, shortConversationTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${shortConversationTaskRowTestId}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForComposerFocus(
    control,
    DEFAULT_STEP_TIMEOUT_MS,
    'Opening an existing conversation after app startup did not focus the composer'
  )
  await verifyShortConversationTopAlignment(control, 'The four-message conversation after restart')
  await verifyConversationShortcuts(control, composerSelector, FRESH_CHAT_PROMPT)
  await control.command(
    'hover',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-testid="message-hover-region"]`
  )
  await control.command(
    'click',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-testid="copy-message-button"]`
  )
  assert.equal(
    await control.command('getClipboardText', ''),
    FRESH_CHAT_COMPLETION_TEXT,
    'The assistant-message copy action did not populate the desktop clipboard'
  )
  await control.command('press', 'body', {
    key: process.platform === 'darwin' ? 'Meta+v' : 'Control+v',
  })
  await waitForComposerFocus(
    control,
    DEFAULT_STEP_TIMEOUT_MS,
    'Pasting after copying a message did not transfer keyboard focus to the composer'
  )
  await verifyConversationDiagrams(control, composerSelector, shortConversationTaskRowTestId, {
    newChatSelector,
    verifySubmittedTask,
  })
  return shortConversationTaskRowTestId
}

async function waitForComposerFocus(control, timeoutMs, failureMessage) {
  const focusStartedAt = Date.now()
  let activeElementTestId = ''
  while (Date.now() - focusStartedAt < timeoutMs) {
    activeElementTestId = await control.command('getActiveElementTestId', 'body')
    if (activeElementTestId === 'chat-message-input') return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  const [focusSnapshot, workbenchSnapshot, composerDiagnostics] = await Promise.all([
    control.command('getComposerFocusSnapshot', 'body'),
    control.command('getWorkbenchDebugSnapshot', 'body'),
    control.command('getComposerDiagnosticsSnapshot', 'body'),
  ])
  throw new Error(
    `${failureMessage}; activeElementTestId=${activeElementTestId}; focus=${focusSnapshot}; ` +
      `workbench=${workbenchSnapshot}; composerDiagnostics=${composerDiagnostics}`
  )
}

async function verifyConversationRenameSpaceDoesNotDrag(control, taskRowTestId) {
  const taskId = taskRowTestId.replace('runtime-local-task-row-', '')
  const taskRow = `[data-testid="${taskRowTestId}"]`
  const renameMenuItem = `[data-testid="runtime-local-task-menu-rename-${taskId}"]`
  const renameInput = `[data-testid="rename-runtime-local-task-input-${taskId}"]`
  const sortable = `[data-sidebar-sortable-id]:has(${taskRow})`

  await control.command('contextMenu', taskRow)
  await control.command('waitFor', renameMenuItem, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', renameMenuItem)
  await control.command('waitFor', renameInput, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const originalTitle = await control.command('getValue', renameInput)
  await control.command('press', renameInput, { key: 'Space' })
  assert.equal(
    await control.command('getAttribute', sortable, { value: 'data-dragging' }),
    '',
    'Typing a space in the conversation rename input started sidebar dragging'
  )
  await control.command('nativePress', renameInput, { key: 'Escape' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(`rename-runtime-local-task-input-${taskId}`),
    'Escape did not cancel conversation renaming'
  )

  const reopenRename = async () => {
    await control.command('contextMenu', taskRow)
    await control.command('waitFor', renameMenuItem, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('click', renameMenuItem)
    await control.command('waitFor', renameInput, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  await reopenRename()
  assert.equal(
    await control.command('getValue', renameInput),
    originalTitle,
    'Escape saved the discarded rename draft'
  )
  // Cloud CI run 48948500738 recorded the rename RPC completing 18 seconds after Enter,
  // before the work-list refresh. Allow both acknowledgments before reopening the dialog.
  const renameSaveTimeoutMs = Math.max(DEFAULT_STEP_TIMEOUT_MS, 30_000)
  const changedTitle = `${originalTitle} keyboard check`
  await control.command('fill', renameInput, { value: changedTitle })
  await control.command('nativePress', renameInput, { key: 'Enter' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(`rename-runtime-local-task-input-${taskId}`),
    'Enter did not save and close the rename dialog',
    renameSaveTimeoutMs
  )
  await reopenRename()
  assert.equal(
    await control.command('getValue', renameInput),
    changedTitle,
    'Enter did not persist the changed title'
  )
  await control.command('fill', renameInput, { value: originalTitle })
  await control.command('nativePress', renameInput, { key: 'Enter' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(`rename-runtime-local-task-input-${taskId}`),
    'Could not restore the original title',
    renameSaveTimeoutMs
  )

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await control.command('hover', taskRow)
    await control.command('click', `[data-testid="runtime-local-task-rename-${taskId}"]`)
    await control.command('waitFor', renameInput, { visible: true })
    assert.equal(
      await control.command('getActiveElementTestId', 'body'),
      `rename-runtime-local-task-input-${taskId}`,
      `Repeated rename ${attempt + 1} lost input focus`
    )
    assert.equal(await control.command('getValue', renameInput), originalTitle)
    await control.command('nativePress', renameInput, { key: 'Escape' })
    await waitForSnapshot(
      control,
      snapshot => !snapshot.testIds.includes(`rename-runtime-local-task-input-${taskId}`),
      `Escape did not close repeated rename ${attempt + 1}`
    )
  }

  const headerRename = '[data-testid="conversation-rename-button"]'
  const headerInput = '[data-testid="conversation-rename-input"]'
  await control.command('click', headerRename)
  await control.command('waitFor', headerInput, { visible: true })
  assert.equal(await control.command('getValue', headerInput), originalTitle)
  await control.command('fill', headerInput, { value: changedTitle })
  await control.command('nativePress', headerInput, { key: 'Escape' })
  await control.command('click', headerRename)
  await control.command('waitFor', headerInput, { visible: true })
  assert.equal(await control.command('getValue', headerInput), originalTitle)
  await control.command('fill', headerInput, { value: changedTitle })
  await control.command('nativePress', headerInput, { key: 'Enter' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-rename-input'),
    'Header rename did not close after Enter'
  )
  await reopenRename()
  assert.equal(await control.command('getValue', renameInput), changedTitle)
  await control.command('fill', renameInput, { value: originalTitle })
  await control.command('nativePress', renameInput, { key: 'Enter' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(`rename-runtime-local-task-input-${taskId}`),
    'Could not restore the header title'
  )

  await control.command('click', '[data-testid="conversation-project-button"]')
  await control.command('waitFor', '[data-testid="conversation-project-popover"]', {
    visible: true,
  })
  await control.command('nativePress', '[data-testid="conversation-project-popover"]', {
    key: 'Escape',
  })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-project-popover'),
    'Escape did not dismiss project details'
  )
}

function countTextOccurrences(value, search) {
  if (!search) return 0
  let count = 0
  let offset = 0
  while (true) {
    const index = value.indexOf(search, offset)
    if (index === -1) return count
    count += 1
    offset = index + search.length
  }
}

async function prepareCompletedTurnScreenshot(control) {
  await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  const startedAt = Date.now()
  let menuClosedAt = null
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    if (snapshot.testIds.includes('model-selector-menu')) {
      menuClosedAt = null
      await control.command('pointerDown', ACTIVE_COMPOSER_SELECTOR)
    } else {
      menuClosedAt ??= Date.now()
      if (Date.now() - menuClosedAt >= COMPOSER_READY_STABILITY_MS) return
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error('The model selector menu remained open before the verification screenshot')
}

async function waitForSnapshot(
  control,
  predicate,
  message,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  selector = 'body'
) {
  const startedAt = Date.now()
  let lastSnapshot = null
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', selector))
    lastSnapshot = snapshot
    if (predicate(snapshot)) return snapshot
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  const relevantTestIds = (lastSnapshot?.testIds ?? []).filter(
    testId =>
      testId.startsWith('runtime-local-task-') ||
      testId.startsWith('composer-plugin-') ||
      testId.startsWith('plugin-trial-') ||
      testId.startsWith('plugin-detail-') ||
      testId.startsWith('plugin-skill-open-') ||
      testId.startsWith('plugin-version-submit-') ||
      testId.startsWith('workspace-') ||
      testId.startsWith('bottom-workspace-') ||
      [
        'goal-status-bar',
        'pause-response-button',
        'send-message-button',
        'thinking-indicator',
      ].includes(testId)
  )
  throw new Error(`${message}; relevant test IDs: ${JSON.stringify(relevantTestIds)}`)
}

async function openComposerPluginPicker(control) {
  const before = JSON.parse(await control.command('snapshot', 'body'))
  if (before.testIds.includes('composer-plugin-picker')) return
  await control.command('click', '[data-testid="composer-plugin-picker-button"]')
  await control.command('waitFor', '[data-testid="composer-plugin-picker"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function closeComposerPluginPicker(control) {
  const open = JSON.parse(await control.command('snapshot', 'body'))
  if (!open.testIds.includes('composer-plugin-picker')) return
  await control.command('press', 'body', { key: 'Escape' })
  const stillOpen = await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('composer-plugin-picker'),
    'Closing the composer plugin picker did not dismiss the menu',
    DEFAULT_STEP_TIMEOUT_MS
  ).catch(() => null)
  if (stillOpen) return
  await control.command('click', '[data-testid="composer-plugin-picker-button"]')
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('composer-plugin-picker'),
    'Closing the composer plugin picker did not dismiss the menu'
  )
}

/**
 * Install → skills-changed can leave the picker empty briefly while listLocalApps
 * refreshes. Warm via slash autocomplete, reopen the picker, then search.
 */
async function waitForInstalledComposerPlugin(control, { pluginName, pluginDisplayName }) {
  const itemTestId = `composer-plugin-picker-item-plugin:${pluginName}`
  const slashOptionSelector = `[data-testid="slash-command-option-app-plugin-${pluginName}"]`
  const deadline = Date.now() + WORKBENCH_READY_TIMEOUT_MS
  const attemptBudgetMs = 3_000

  while (Date.now() < deadline) {
    await openComposerPluginPicker(control)

    // Prefer an already-warmed list before searching (search can hide a late paint).
    const alreadyVisible = JSON.parse(
      await control.command('snapshot', '[data-testid="composer-plugin-picker"]')
    )
    if (alreadyVisible.testIds.includes(itemTestId)) {
      return itemTestId
    }

    await control.command('fill', '[data-testid="composer-plugin-picker-search"]', {
      value: pluginDisplayName,
    })
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) break
    const matched = await waitForSnapshot(
      control,
      snapshot => snapshot.testIds.includes(itemTestId),
      'waiting for composer plugin picker item',
      Math.min(attemptBudgetMs, remainingMs),
      '[data-testid="composer-plugin-picker"]'
    ).catch(() => null)
    if (matched) return itemTestId

    await closeComposerPluginPicker(control)

    // Warm listLocalApps through the slash menu, which shares the same apps source.
    const warmBudget = Math.min(attemptBudgetMs, deadline - Date.now())
    if (warmBudget > 0) {
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
        value: `/${pluginName.slice(0, 8)}`,
      })
      await control
        .command('waitFor', slashOptionSelector, {
          timeoutMs: warmBudget,
        })
        .catch(() => null)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '' })
    }

    await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  }

  await openComposerPluginPicker(control)
  await control.command('fill', '[data-testid="composer-plugin-picker-search"]', {
    value: pluginDisplayName,
  })
  await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.includes(itemTestId),
    'The installed plugin did not appear in the composer plugin picker',
    DEFAULT_STEP_TIMEOUT_MS,
    '[data-testid="composer-plugin-picker"]'
  )
  return itemTestId
}

async function assertMentionRenderedAsToken(
  control,
  { tokenSelector, tokenText, plainTextMention, errorLabel }
) {
  await control.command('waitFor', tokenSelector, {
    ...(tokenText ? { text: tokenText } : {}),
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const userMessageText = await control.command(
    'getText',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  )
  assert.equal(userMessageText.includes(plainTextMention), false, errorLabel)
}

async function getElementMetrics(control, selector) {
  return JSON.parse(await control.command('getElementMetrics', selector))
}

async function getSingleElementMetrics(control, selector, description) {
  const metrics = await getElementMetrics(control, selector)
  assert.equal(metrics.length, 1, `${description} rendered ${metrics.length} matching elements`)
  return metrics[0]
}

async function assertDesktopComposerDocked(control, scrollerMetrics, description) {
  const composerMetrics = await getSingleElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-floating-composer-card"]`,
    description
  )
  assert.ok(
    composerMetrics.top >= scrollerMetrics.top && composerMetrics.bottom <= scrollerMetrics.bottom,
    `${description} was outside the conversation viewport`
  )
  const bottomGap = scrollerMetrics.bottom - composerMetrics.bottom
  assert.ok(
    bottomGap >= 0 && bottomGap <= 32,
    `${description} drifted ${bottomGap}px above the conversation viewport bottom`
  )
}

async function waitForBottomMetrics(control, selector, description, timeoutMs = 1_500) {
  const startedAt = Date.now()
  let metrics
  while (Date.now() - startedAt < timeoutMs) {
    metrics = await getSingleElementMetrics(control, selector, description)
    if (distanceFromBottom(metrics) <= 2) return metrics
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(
    `${description} remained ${distanceFromBottom(metrics)}px from the bottom after ${timeoutMs}ms`
  )
}

async function waitForOverflowMetrics(control, selector, description, timeoutMs = 3_000) {
  const startedAt = Date.now()
  let metrics
  while (Date.now() - startedAt < timeoutMs) {
    metrics = await getSingleElementMetrics(control, selector, description)
    if (metrics.scrollHeight > metrics.clientHeight) return metrics
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(`${description} after ${timeoutMs}ms: ${JSON.stringify(metrics)}`)
}

async function waitForAnchorOffset(
  control,
  elementSelector,
  scrollerSelector,
  expectedOffset,
  description,
  timeoutMs = 3_000
) {
  const startedAt = Date.now()
  const observations = []
  while (Date.now() - startedAt < timeoutMs) {
    const scroller = await getSingleElementMetrics(
      control,
      scrollerSelector,
      description
    )
    const element = (await getElementMetrics(control, elementSelector)).at(-1)
    const offset = element ? element.top - scroller.top + scroller.scrollTop : null
    observations.push(offset)
    if (offset !== null && Math.abs(offset - expectedOffset) <= 8) {
      return { element, scroller, offset }
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(
    `${description} remained at offset ${observations.at(-1)}px instead of ${expectedOffset}px; observations=${JSON.stringify(observations)}`
  )
}

async function waitForElementInsideScroller(
  control,
  elementSelector,
  scrollerSelector,
  description,
  timeoutMs = 3_000,
  { occluderSelector, clipToViewport = false } = {}
) {
  const startedAt = Date.now()
  let element
  let scroller
  let occluder
  while (Date.now() - startedAt < timeoutMs) {
    scroller = await getSingleElementMetrics(control, scrollerSelector, description)
    element = (await getElementMetrics(control, elementSelector)).at(-1)
    occluder = occluderSelector
      ? (await getElementMetrics(control, occluderSelector)).at(-1)
      : undefined
    const bottom = Math.min(
      scroller.bottom,
      occluder?.height > 0 ? occluder.top : scroller.bottom,
      clipToViewport ? scroller.viewportHeight : Infinity
    )
    if (
      element &&
      (!occluderSelector || occluder?.height > 0) &&
      element.height > 0 &&
      element.top >= Math.max(scroller.top, clipToViewport ? 0 : -Infinity) - 2 &&
      element.bottom <= bottom + 2 &&
      (!clipToViewport ||
        (element.left >= Math.max(scroller.left, 0) - 2 &&
          element.right <= Math.min(scroller.right, scroller.viewportWidth) + 2))
    ) {
      return { element, scroller, ...(occluder ? { occluder } : {}) }
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(
    `${description} after ${timeoutMs}ms: ${JSON.stringify({ element, scroller, occluder })}`
  )
}

async function waitForTopMetrics(control, selector, description, timeoutMs = 3_000) {
  const startedAt = Date.now()
  let metrics
  while (Date.now() - startedAt < timeoutMs) {
    metrics = await getSingleElementMetrics(control, selector, description)
    if (distanceFromTop(metrics) <= 2) return metrics
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(
    `${description} remained ${distanceFromTop(metrics)}px from the top after ${timeoutMs}ms`
  )
}

async function waitForProcessingBlock(
  control,
  selector,
  description,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  const startedAt = Date.now()
  let diagnostics = null
  let targetReadySince = null

  while (Date.now() - startedAt < timeoutMs) {
    await control.command('expandProcessingSummaries', 'body')
    const targetCount = Number(await control.command('getElementCount', selector))
    if (targetCount > 0) {
      targetReadySince ??= Date.now()
    } else {
      targetReadySince = null
    }
    diagnostics = {
      targetCount,
      targetStableMs: targetReadySince === null ? 0 : Date.now() - targetReadySince,
      finalProcessingExpandedCount: Number(
        await control.command(
          'getElementCount',
          '[data-testid="final-processing-toggle"][aria-expanded="true"]'
        )
      ),
      finalProcessingCollapsedCount: Number(
        await control.command(
          'getElementCount',
          '[data-testid="final-processing-toggle"][aria-expanded="false"]'
        )
      ),
      processingSummaryExpandedCount: Number(
        await control.command(
          'getElementCount',
          '[data-testid="processing-summary-toggle"][aria-expanded="true"]'
        )
      ),
      processingSummaryCollapsedCount: Number(
        await control.command(
          'getElementCount',
          '[data-testid="processing-summary-toggle"][aria-expanded="false"]'
        )
      ),
      processingBlockCount: Number(
        await control.command('getElementCount', '[data-processing-block-id]')
      ),
      processingLivePreviewCount: Number(
        await control.command('getElementCount', '[data-testid="processing-live-preview"]')
      ),
    }
    if (diagnostics.targetStableMs >= COMPOSER_READY_STABILITY_MS) return diagnostics
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }

  const snapshot = await control.command('snapshot', 'body')
  await writeFile(
    join(resultDir, 'processing-block-timeout-diagnostics.json'),
    `${JSON.stringify({ description, selector, diagnostics, snapshot: JSON.parse(snapshot) }, null, 2)}\n`,
    'utf8'
  )
  throw new Error(
    `${description} did not render ${selector}; diagnostics: ${JSON.stringify(diagnostics)}`
  )
}

async function verifyViewImageProcessingBlock(control) {
  const address = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).workbench
    .currentRuntimeTask
  const callId = await readNativeToolCallId(
    control,
    address,
    block => block.toolName === 'view_image',
    'view_image',
    DEFAULT_STEP_TIMEOUT_MS
  )
  const viewImageBlockSelector = `[data-processing-block-id="${callId}"]`
  await waitForProcessingBlock(control, viewImageBlockSelector, 'The view_image processing block')
  const generatedImageGalleryCount = Number(
    await control.command('getElementCount', '[data-testid="generated-image-gallery"]')
  )
  assert.equal(
    generatedImageGalleryCount,
    0,
    'The view_image result incorrectly rendered as a final generated-image artifact'
  )
  await control.command('scrollIntoView', '[data-testid="processing-live-preview"]')
  await control.command(
    'waitFor',
    viewImageBlockSelector + ' [data-tool-detail-toggle][aria-expanded="false"]',
    { visible: true, stableMs: 300, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await captureVerificationScreenshot(
    control,
    '03-view-image-collapsed.png',
    '[data-testid="processing-live-preview"]'
  )
  await control.command('click', viewImageBlockSelector + ' [data-tool-detail-toggle]')
  await control.command('waitFor', '[data-testid="image-view-preview"]', {
    stableMs: 500,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command(
    'waitFor',
    viewImageBlockSelector + ' [data-tool-detail-toggle][aria-expanded="true"]',
    { stableMs: 500, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('scrollIntoView', '[data-testid="processing-live-preview"]')
  await control.command('waitFor', '[data-testid="image-view-preview"]', {
    visible: true,
    stableMs: 500,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await captureVerificationScreenshot(
    control,
    '04-view-image-expanded.png',
    '[data-testid="processing-live-preview"]'
  )
}

async function openBottomWorkspaceTerminal(control, description) {
  await control.command('click', '[data-testid="toggle-bottom-workspace-panel-button"]')
  const snapshot = await waitForSnapshot(
    control,
    value =>
      value.testIds.includes('workspace-terminal-window') &&
      value.testIds.includes('remote-terminal') &&
      !value.testIds.includes('workspace-tool-launcher'),
    `${description} did not start the terminal directly`,
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  assert.equal(
    snapshot.testIds.includes('workspace-ide-card'),
    false,
    `${description} exposed IDE in the bottom panel`
  )
  return snapshot
}

async function closeBottomWorkspacePanel(control) {
  await control.command('click', '[data-testid="close-bottom-workspace-panel-button"]')
  await waitForSnapshot(
    control,
    value =>
      !value.testIds.includes('workspace-tool-launcher') &&
      !value.testIds.includes('workspace-terminal-window'),
    'The bottom workspace panel did not close',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
}

function processGroup(snapshot, groupName) {
  return snapshot.processMemory.groups.find(group => group.group === groupName) ?? null
}

async function captureMemorySample(control, phase) {
  const snapshot = JSON.parse(await control.command('performanceSnapshot', 'body'))
  const webContent = processGroup(snapshot, 'webkit-webcontent')
  assert.ok(webContent, 'The Wework WebContent process was missing from the memory snapshot')
  return {
    phase,
    timestamp: snapshot.timestamp,
    domNodeCount: snapshot.domNodeCount,
    assistantDom: snapshot.assistantDom,
    activeRuntimeAssistant: snapshot.activeRuntimeAssistant,
    usedJSHeapSize: snapshot.rendererHeap?.usedSize ?? null,
    totalJSHeapSize: snapshot.rendererHeap?.totalSize ?? null,
    rssKiB: webContent.rss_kib,
    physicalFootprintKiB: webContent.physical_footprint_kib,
    pids: webContent.pids,
  }
}

async function captureTotalMemorySample(control, phase) {
  const snapshot = JSON.parse(await control.command('performanceSnapshot', 'body'))
  return {
    phase,
    timestamp: snapshot.timestamp,
    domNodeCount: snapshot.domNodeCount,
    rssKiB: snapshot.processMemory.groups.reduce((total, group) => total + group.rss_kib, 0),
    physicalFootprintKiB: snapshot.processMemory.groups.reduce(
      (total, group) => total + group.physical_footprint_kib,
      0
    ),
    groups: snapshot.processMemory.groups,
    // Keep process ancestry for memory regressions without retaining command arguments.
    processes: snapshot.processMemory.processes.map(
      ({ command: _command, ...processInfo }) => processInfo
    ),
  }
}

async function waitForNewTaskRow(
  control,
  knownTaskRows,
  expectedText,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const candidates = snapshot.testIds.filter(
      testId => testId.startsWith('runtime-local-task-row-') && !knownTaskRows.has(testId)
    )
    for (const testId of candidates) {
      const rowText = await control.command('getText', `[data-testid="${testId}"]`)
      if (rowText.includes(expectedText)) return testId
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(`The sidebar did not expose a task row for ${expectedText}`)
}

async function assertNewTaskPrecedesExistingTask(control, newTaskRowTestId, existingTaskRowTestId) {
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  const candidateListTestIds = snapshot.testIds.filter(
    testId =>
      testId === 'runtime-chat-task-sortable-list' ||
      testId.startsWith('project-runtime-task-sortable-')
  )

  for (const listTestId of candidateListTestIds) {
    const listSelector = `[data-testid="${listTestId}"]`
    const containsNewTask =
      Number(
        await control.command(
          'getElementCount',
          `${listSelector} [data-testid="${newTaskRowTestId}"]`
        )
      ) === 1
    const containsExistingTask =
      Number(
        await control.command(
          'getElementCount',
          `${listSelector} [data-testid="${existingTaskRowTestId}"]`
        )
      ) === 1
    if (!containsNewTask || !containsExistingTask) continue

    const taskOrder = JSON.parse(await control.command('getTestIdOrder', listSelector)).filter(
      testId => testId === newTaskRowTestId || testId === existingTaskRowTestId
    )
    assert.deepEqual(
      taskOrder,
      [newTaskRowTestId, existingTaskRowTestId],
      'A newly created task was displayed below an existing task in the sidebar'
    )
    return
  }

  throw new Error('The new and existing tasks did not share a sidebar task list')
}

async function createCheckpointTaskFixture(
  control,
  composerSelector,
  newTaskButtonSelector = '[data-testid="new-chat-button"]'
) {
  const knownTaskRows = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )
  control.setScenario('checkpoint_task')
  await control.command('click', newTaskButtonSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    CHECKPOINT_TASK_PROMPT,
    'checkpoint_task'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CHECKPOINT_TASK_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  return waitForNewTaskRow(control, knownTaskRows, 'WEWORK_DESKTOP_E2E_CHECKPOINT_TASK')
}

async function verifyWorktreeCreationStatus({
  composerSelector,
  control,
  executorHome,
  workspacePath,
  restartDesktopApp,
}) {
  const projectMenusBeforeCreate = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('project-menu-')
    )
  )
  await createSingleRootLocalProject(control, workspacePath, 'worktree-status')
  const projectSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.some(
        testId => testId.startsWith('project-menu-') && !projectMenusBeforeCreate.has(testId)
      ),
    'The worktree status fixture project was not shown in the sidebar'
  )
  const projectMenuTestId = projectSnapshot.testIds.find(
    testId => testId.startsWith('project-menu-') && !projectMenusBeforeCreate.has(testId)
  )
  assert.ok(projectMenuTestId, 'The worktree status fixture project identity was not found')
  const projectId = projectMenuTestId.slice('project-menu-'.length)

  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
  await captureVerificationScreenshot(control, 'worktree-status-01-project-ready.png')

  await control.command('click', '[data-testid="execution-mode-button"]')
  await control.command('clickWhenEnabled', '[data-testid="execution-mode-git-worktree-button"]')
  await control.command('waitFor', '[data-testid="execution-mode-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await control.command('getText', '[data-testid="execution-mode-button"]'),
    /新工作树|New worktree/,
    'The composer did not switch to worktree execution mode'
  )
  await captureVerificationScreenshot(control, 'worktree-status-02-mode-selected.png')

  const scenario = 'worktree_status_hold'
  const scenarioCompletionText = 'WORKTREE_STATUS_HOLD_COMPLETE'
  control.holdScenarioResponse(scenario)
  control.setScenario(scenario)
  const scenarioRequest = control.awaitScenarioRequest(scenario)
  try {
    await sendPrompt(control, composerSelector, CHECKPOINT_TASK_PROMPT)
    const creatingSnapshot = await waitForSnapshot(
      control,
      snapshot => snapshot.testIds.includes('worktree-creation-status'),
      'The worktree task did not show creation progress'
    )
    assert.match(
      creatingSnapshot.text,
      /正在搭建你的独立工作树|Building your independent worktree/,
      'The worktree creation status page did not explain the active operation'
    )
    assert.equal(
      creatingSnapshot.testIds.includes('desktop-floating-composer-card'),
      false,
      'The composer remained interactive while the worktree was being created'
    )
    await captureVerificationScreenshot(control, 'worktree-status-03-creating.png')

    const waitingSnapshot = await waitForSnapshot(
      control,
      snapshot =>
        snapshot.text.includes(CHECKPOINT_TASK_PROMPT) &&
        !snapshot.testIds.includes('worktree-creation-status'),
      'The worktree task did not enter its conversation after creation'
    )
    assert.equal(
      waitingSnapshot.testIds.includes('thinking-indicator'),
      true,
      'The worktree task first rendered an idle conversation after creation'
    )
    assert.equal(
      waitingSnapshot.text.includes(scenarioCompletionText),
      false,
      'The held worktree response completed before the thinking state was verified'
    )
    await captureVerificationScreenshot(control, 'worktree-status-04-waiting-for-assistant.png')
    // Check the creation-to-waiting transition before model startup can mask it.
    // Cold Codex/MCP startup has its own runtime readiness budget.
    await withTimeout(
      scenarioRequest,
      WORKBENCH_READY_TIMEOUT_MS,
      'The worktree task did not reach the model service after creation'
    )
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
    const pendingTranscriptSnapshot = JSON.parse(await control.command('snapshot', 'body'))
    assert.equal(
      pendingTranscriptSnapshot.testIds.includes('runtime-transcript-error'),
      false,
      'The newly started Codex thread exposed a transient startup transcript error'
    )
    assert.ok(
      pendingTranscriptSnapshot.text.includes(CHECKPOINT_TASK_PROMPT),
      'The pending worktree transcript lost its optimistic user message'
    )
  } finally {
    control.releaseScenarioResponse(scenario)
  }

  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: scenarioCompletionText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'worktree-status-05-task-started.png')

  const beforeRestart = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const currentTask = currentRuntimeTaskFromDebugSnapshot(beforeRestart)
  const restoredTaskId = currentTask?.taskId
  assert.ok(restoredTaskId, 'The project task must be selected before restarting')
  const threadId = await waitForCompletedRuntimeTaskThread(
    control,
    restoredTaskId,
    DEFAULT_STEP_TIMEOUT_MS
  )
  const rolloutPath = await findCodexRollout(join(executorHome, 'codex', 'sessions'), threadId)
  assert.ok(rolloutPath, 'The project task rollout was not persisted before recovery')
  const rollout = await readFile(rolloutPath, 'utf8')
  assert.ok(rollout.trim(), 'The project task rollout fixture was already empty')
  const executorLogPath = join(resultDir, 'executor.log')
  const recoveryLogOffset = (await readFile(executorLogPath, 'utf8').catch(() => '')).length
  let restoreRollout
  await restartDesktopApp({
    afterStop: async () => {
      await writeFile(rolloutPath, '', 'utf8')
      restoreRollout = waitForLogPattern(
        executorLogPath,
        /Codex rollout metadata is not ready; retrying transcript startup/,
        {
          fromOffset: recoveryLogOffset,
          timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        }
      ).then(() => writeFile(rolloutPath, rollout, 'utf8'))
    },
  })
  await restoreRollout
  await waitForLogPattern(
    executorLogPath,
    /Codex rollout metadata recovered after transcript startup retry/,
    {
      fromOffset: recoveryLogOffset,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    }
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: scenarioCompletionText,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const recoveredSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.equal(
    recoveredSnapshot.testIds.includes('runtime-transcript-error'),
    false,
    'Recovering an initially empty Codex rollout exposed a transcript error'
  )
  await waitForWorkbenchDebugState(
    control,
    snapshot => currentRuntimeTaskFromDebugSnapshot(snapshot)?.taskId === restoredTaskId,
    'The recovered project task was not current before restart',
    WORKBENCH_READY_TIMEOUT_MS
  )
  await restartDesktopApp()
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: scenarioCompletionText,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForWorkbenchDebugState(
    control,
    snapshot => currentRuntimeTaskFromDebugSnapshot(snapshot)?.taskId === restoredTaskId,
    'Startup did not restore the project task without sidebar navigation',
    WORKBENCH_READY_TIMEOUT_MS
  )
  await control.command('click', '[data-testid="conversation-project-button"]')
  await control.command('waitFor', '[data-testid="conversation-project-task-count"]', {
    visible: true,
  })
  assert.match(
    await control.command('getText', '[data-testid="conversation-project-task-count"]'),
    /^\s*(?:1\s*个任务|1\s*tasks?)\s*$/u,
    'The project popover did not recover its task count on startup without switching tasks'
  )
  assert.equal(
    await control.command('getText', '[data-testid="conversation-project-root"]'),
    workspacePath.replace(/^\/Users\/[^/]+(?=\/|$)/u, '~'),
    'The project popover showed the task worktree instead of the configured project root'
  )
  await control.command('click', '[data-testid="conversation-project-edit"]')
  await control.command('waitFor', '[data-testid="local-project-edit-dialog"]', { visible: true })
  await control.command('nativePress', '[data-testid="local-project-name-input"]', {
    key: 'Escape',
  })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('local-project-edit-dialog'),
    'Escape did not close the project editor opened from the conversation header'
  )
  assert.notEqual(
    await control.command('getActiveElementTestId', 'body'),
    'conversation-project-button',
    'Closing the project editor forced focus onto the folder button'
  )

  const taskDebugSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const currentWorktreeTask = currentRuntimeTaskFromDebugSnapshot(taskDebugSnapshot)
  const worktreeTaskId = currentWorktreeTask?.taskId
  const worktreePath = currentWorktreeTask?.workspacePath
  assert.ok(worktreeTaskId, 'The worktree task did not expose its runtime task ID')
  assert.ok(worktreePath, 'The worktree task did not expose its workspace path')
  const worktreeContainer = join(worktreePath, '..')
  assert.equal(await pathExists(worktreePath), true, 'The managed worktree was not created')
  assert.equal(
    await pathExists(worktreeContainer),
    true,
    'The managed worktree container was not created'
  )
  await control.command('waitFor', composerSelector, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  const assistantMessageSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
  const assistantHoverRegionSelector = `${assistantMessageSelector} [data-testid="message-hover-region"]`
  const firstTurnForkButtonSelector = `${assistantHoverRegionSelector} [data-testid="fork-message-button"]`
  await control.command('hover', assistantHoverRegionSelector)
  await control.command('waitFor', firstTurnForkButtonSelector, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickDescendantInElementWithText', assistantHoverRegionSelector, {
    target: '[data-testid="fork-message-button"]',
    text: scenarioCompletionText,
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const forkTaskRowTestId = await waitForForkTaskRow(
    control,
    worktreeTaskId,
    WORKBENCH_READY_TIMEOUT_MS
  )
  const forkTaskId = forkTaskRowTestId.replace('runtime-local-task-row-', '')
  const forkDebugSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const currentForkTask = currentRuntimeTaskFromDebugSnapshot(forkDebugSnapshot)
  assert.equal(
    currentForkTask?.taskId,
    forkTaskId,
    'Forking a worktree task did not open the forked task'
  )
  assert.equal(
    currentForkTask?.workspacePath,
    worktreePath,
    'The forked task did not inherit the managed source worktree'
  )

  control.setScenario('fork_follow_up')
  const forkRequest = await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    FORK_FOLLOW_UP_PROMPT,
    'fork_follow_up'
  )
  assert.ok(
    JSON.stringify(forkRequest.body).includes(FORK_FOLLOW_UP_PROMPT),
    'The forked managed-worktree task did not send its follow-up'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FORK_FOLLOW_UP_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'worktree-status-06-fork-follow-up-complete.png')

  await control.command('click', `[data-testid="runtime-local-task-archive-${worktreeTaskId}"]`)
  await control.command('waitFor', `[data-testid="runtime-local-task-row-${worktreeTaskId}"]`, {
    visible: false,
  })
  assert.equal(
    await pathExists(worktreePath),
    true,
    'Archiving the source removed a live fork workspace'
  )
  assert.equal(
    await pathExists(worktreeContainer),
    true,
    'Archiving the source removed a live fork container'
  )
  await ensureTaskRowVisible(control, forkTaskRowTestId)
  await control.command('click', `[data-testid="runtime-local-task-archive-${forkTaskId}"]`)
  await withTimeout(
    (async () => {
      while ((await pathExists(worktreePath)) || (await pathExists(worktreeContainer))) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
      }
    })(),
    DEFAULT_STEP_TIMEOUT_MS,
    'Archiving the last worktree task left its repository or runtime container on disk'
  )
}

async function findCodexRollout(directory, threadId) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      const nested = await findCodexRollout(path, threadId)
      if (nested) return nested
    } else if (entry.name.endsWith(`${threadId}.jsonl`)) {
      return path
    }
  }
  return null
}

export {
  verifyShortConversationLayout,
  countTextOccurrences,
  prepareCompletedTurnScreenshot,
  waitForSnapshot,
  openComposerPluginPicker,
  closeComposerPluginPicker,
  waitForInstalledComposerPlugin,
  assertMentionRenderedAsToken,
  getElementMetrics,
  getSingleElementMetrics,
  assertDesktopComposerDocked,
  waitForBottomMetrics,
  waitForOverflowMetrics,
  waitForAnchorOffset,
  waitForElementInsideScroller,
  waitForElementTop,
  waitForTopMetrics,
  waitForElementWidth,
  waitForProcessingBlock,
  waitForComposerFocus,
  verifyViewImageProcessingBlock,
  distanceFromBottom,
  distanceFromTop,
  openBottomWorkspaceTerminal,
  closeBottomWorkspacePanel,
  processGroup,
  captureMemorySample,
  captureTotalMemorySample,
  waitForNewTaskRow,
  createCheckpointTaskFixture,
  verifyWorktreeCreationStatus,
}
