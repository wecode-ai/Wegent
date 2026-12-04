import { Buffer } from 'node:buffer'

import {
  assertDesktopComposerDocked,
  countTextOccurrences,
  getElementMetrics,
  getSingleElementMetrics,
  waitForComposerFocus,
  waitForElementInsideScroller,
  waitForOverflowMetrics,
  waitForSnapshot,
} from './conversation-layout.mjs'

import { ensureTaskRowVisible } from './memory-tool-flows.mjs'
import { waitForClosedStartupSplash } from './native-window-state.mjs'

import { latestModelInputText } from './response-protocol.mjs'

import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  BACKGROUND_GUIDANCE,
  BACKGROUND_GUIDANCE_CONTINUATION,
  COMPLETION_TEXT,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  E2E_TRANSCRIPT_PAGE_SIZE,
  FOLLOW_UP_COMPLETION_TEXT,
  FOLLOW_UP_PROMPT,
  GUIDANCE_ATTACHMENT_CONTENT,
  GUIDANCE_ATTACHMENT_NAME,
  GUIDANCE_CORRECTION_COMPLETION,
  GUIDANCE_CORRECTION_PROMPT,
  GUIDANCE_SCROLL_ACTIVE_PROMPT,
  GUIDANCE_SCROLL_COMPLETION_TEXT,
  GUIDANCE_SCROLL_MESSAGE,
  GUIDANCE_SCROLL_PRE_TOOL_TEXT,
  GUIDANCE_SCROLL_PROMPT,
  IMAGE_ARTIFACT_BASE64,
  MESSAGE_EDIT_ORIGINAL_COMPLETION_TEXT,
  MESSAGE_EDIT_ORIGINAL_PROMPT,
  MESSAGE_EDIT_UPDATED_COMPLETION_TEXT,
  MESSAGE_EDIT_UPDATED_PROMPT,
  MULTIMODAL_VISION_COMPLETION_TEXT,
  MULTIMODAL_VISION_PROMPT,
  MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
  MODEL_REQUEST_TIMEOUT_MS,
  QUEUED_FOLLOW_UP,
  QUEUE_CLEAR_INITIAL,
  QUEUE_CLEAR_MANUAL,
  QUEUE_CLEAR_QUEUED,
  QUEUE_DIRECT_FIRST,
  QUEUE_DIRECT_INITIAL,
  QUEUE_DIRECT_SECOND,
  QUEUE_DIRECT_THIRD,
  QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS,
  QUEUE_PRESERVE_INITIAL,
  QUEUE_PRESERVE_MANUAL,
  QUEUE_PRESERVE_QUEUED,
  TASK_PLAN_PROMPT,
  TASK_PLAN_STEP,
  TURN_NAVIGATION_REGRESSION_COMPLETION_PREFIX,
  TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX,
  TURN_NAVIGATION_REGRESSION_TURN_COUNT,
  TURN_NAVIGATION_VIRTUALIZED_BOUNDARY_TURN,
  VISION_SIDECAR_COMPLETION_TEXT,
  VISION_SIDECAR_MAIN_REQUEST_SCENARIO,
  VISION_SIDECAR_PROMPT,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  withTimeout,
} from './shared.mjs'

import { captureVerificationScreenshot, waitForWorkbenchDebugState } from './workspace-flows.mjs'

function activeTranscriptSelector() {
  return (
    '[data-workspace-tab-content][aria-hidden="false"] ' +
    `${ACTIVE_WORKBENCH_SELECTOR}[data-active-workbench-pane="true"] ` +
    '[data-testid="desktop-chat-scroll-content"]'
  )
}

async function waitForActiveTaskIdle(control, timeoutMs = DEFAULT_STEP_TIMEOUT_MS) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const pauseButtonCount = Number(
      await control.command('getElementCount', '[data-testid="pause-response-button"]')
    )
    if (pauseButtonCount === 0) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error('The active task did not become idle before sending the next prompt')
}

async function waitForLastElementAbove(control, selector, top, description) {
  const startedAt = Date.now()
  let element
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    element = (await getElementMetrics(control, selector)).at(-1)
    if (element && element.bottom <= top + 2) return element
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(`${description}: ${JSON.stringify(element)}`)
}

async function sendPrompt(control, selector, prompt) {
  await waitForActiveTaskIdle(control)
  await control.command('fill', selector, { value: prompt })
  await waitForPromptSendReady(control)
  await control.command('press', selector, { key: 'Enter' })
}

async function waitForPromptSendReady(control) {
  await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
    enabled: true,
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function sendPromptWithButton(
  control,
  selector,
  prompt,
  timeoutMs = MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
  { confirmCloudModelCatalogSync = false } = {}
) {
  await waitForActiveTaskIdle(control, timeoutMs)
  await control.command('fill', selector, { value: prompt })
  await control.command('waitFor', selector, {
    text: prompt,
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs,
  })
  await waitForPromptSendReady(control)
  await control.command('press', selector, { key: 'Enter', timeoutMs })
  if (confirmCloudModelCatalogSync) {
    await control.command('waitFor', '[data-testid="cloud-model-catalog-sync-dialog"]', {
      visible: true,
      timeoutMs,
    })
    await captureVerificationScreenshot(
      control,
      'cloud-model-catalog-sync-confirmation.png',
      '[data-testid="cloud-model-catalog-sync-dialog"]'
    )
    await control.command(
      'clickWhenEnabled',
      '[data-testid="cloud-model-catalog-sync-confirm-button"]',
      { timeoutMs }
    )
    await waitForSnapshot(
      control,
      snapshot => !snapshot.testIds.includes('cloud-model-catalog-sync-dialog'),
      'The cloud model catalog sync dialog did not close after Codex restarted',
      timeoutMs
    )
  }
  await waitForSuccessfulMatrixSubmission(control, selector, prompt, timeoutMs)
}

async function startProjectConversationTurn({
  control,
  composerSelector,
  prompt,
  scenario,
  waitForTaskRow,
  verifyRequest,
  submitAndReadRequest = async submit => {
    const [request] = await Promise.all([
      control.awaitNextScenarioRequest(scenario, MODEL_REQUEST_TIMEOUT_MS),
      submit(),
    ])
    return request
  },
}) {
  const modelRequest = await submitAndReadRequest(() =>
    sendPrompt(control, composerSelector, prompt)
  )
  await verifyRequest?.(modelRequest)
  return { modelRequest, taskRowTestId: await waitForTaskRow() }
}

async function assertConversationMessageState(control, { assistantText, userText }) {
  await control.command('waitFor', '[data-testid="message-user"]', {
    text: userText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const transcriptText = await control.command('getText', activeTranscriptSelector())
  assert.equal(
    countTextOccurrences(transcriptText, userText),
    1,
    `The restored conversation rendered "${userText}" more than once`
  )
  if (!assistantText) return

  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: assistantText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const completedTranscriptText = await control.command('getText', activeTranscriptSelector())
  const userIndex = completedTranscriptText.indexOf(userText)
  const assistantIndex = completedTranscriptText.indexOf(assistantText)
  assert.ok(userIndex >= 0, `The completed conversation lost "${userText}"`)
  assert.ok(assistantIndex >= 0, `The completed conversation lost "${assistantText}"`)
  assert.ok(
    userIndex < assistantIndex,
    `The assistant response "${assistantText}" appeared above its user message "${userText}"`
  )
}

async function assertConversationTextOccurrences(control, expectedOccurrences) {
  const transcriptText = await control.command('getText', activeTranscriptSelector())
  for (const [text, expectedCount] of Object.entries(expectedOccurrences)) {
    assert.equal(
      countTextOccurrences(transcriptText, text),
      expectedCount,
      `The conversation rendered "${text}" ${countTextOccurrences(
        transcriptText,
        text
      )} times instead of ${expectedCount}; transcriptLength=${transcriptText.length}`
    )
  }
}

async function assertConversationTextNotDuplicated(control, texts) {
  const transcriptText = await control.command('getText', activeTranscriptSelector())
  for (const text of texts) {
    const occurrenceCount = countTextOccurrences(transcriptText, text)
    assert.ok(
      occurrenceCount <= 1,
      `The conversation rendered "${text}" ${occurrenceCount} times instead of at most once`
    )
  }
}

function assertConversationTextOrder(transcriptText, expectedTexts) {
  let previousIndex = -1
  for (const expectedText of expectedTexts) {
    const currentIndex = transcriptText.indexOf(expectedText)
    assert.ok(currentIndex >= 0, `The restored conversation lost "${expectedText}"`)
    assert.ok(
      currentIndex > previousIndex,
      `The restored conversation rendered "${expectedText}" out of order`
    )
    previousIndex = currentIndex
  }
}

async function verifyUserMessageNavigation({
  assistantText,
  control,
  projectRowSelector,
  screenshotPrefix,
  taskRowTestId,
  userText,
}) {
  await assertConversationMessageState(control, { assistantText, userText })
  await captureVerificationScreenshot(control, `${screenshotPrefix}-01-before-switch.png`)

  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await ensureTaskRowVisible(control, taskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await assertConversationMessageState(control, { assistantText, userText })
  await captureVerificationScreenshot(control, `${screenshotPrefix}-02-after-restore.png`)
}

async function verifyFollowUpMessageRestoration({
  composerSelector,
  control,
  projectRowSelector,
  taskRowTestId,
  scenario = 'follow_up',
  prompt = FOLLOW_UP_PROMPT,
  completionText = FOLLOW_UP_COMPLETION_TEXT,
  pendingScreenshot = 'follow-up-message-pending',
  completedScreenshot = 'follow-up-message-completed',
  submit = () => sendPromptUntilScenarioRequest(control, composerSelector, prompt, scenario),
  verifyStreaming,
  release = () => control.releaseFollowUpResponse(),
  reopen,
  verifySettled,
  verifyCompleted = request =>
    assert.ok(
      JSON.stringify(request.body).includes(prompt),
      'The follow-up request did not preserve the user prompt'
    ),
}) {
  control.setScenario(scenario)
  const followUpRequest = await submit()
  const streamedAssistantText = await verifyStreaming?.()
  const navigation = { control, projectRowSelector, taskRowTestId, userText: prompt }
  await verifyUserMessageNavigation({
    ...navigation,
    assistantText: streamedAssistantText,
    screenshotPrefix: pendingScreenshot,
  })
  release()
  await reopen?.()
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: completionText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifySettled?.()
  await verifyUserMessageNavigation({
    ...navigation,
    assistantText: completionText,
    screenshotPrefix: completedScreenshot,
  })
  await verifyCompleted(followUpRequest)
}

async function verifyQueuedFollowUpNavigation({
  composerSelector,
  control,
  projectRowSelector,
  runningTaskRowTestId,
}) {
  await control.command('fill', composerSelector, { value: QUEUED_FOLLOW_UP })
  await control.command('waitFor', composerSelector, {
    text: QUEUED_FOLLOW_UP,
    stableMs: 100,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('press', composerSelector, { key: 'Enter' })
  await control.command('waitFor', '[data-testid="conversation-queue-panel"]', {
    text: QUEUED_FOLLOW_UP,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'queue-navigation-01-source-queued.png')

  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', '[data-testid="desktop-empty-composer-frame"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'The queued follow-up leaked into the other conversation'
  )
  await captureVerificationScreenshot(control, 'queue-navigation-02-other-conversation.png')

  await ensureTaskRowVisible(control, runningTaskRowTestId)
  const taskOrderBeforeRestore = JSON.parse(
    await control.command('snapshot', '[data-testid="sidebar-worklists-scroll"]')
  ).testIds.filter(testId => testId.startsWith('runtime-local-task-row-'))
  await control.command('clickWhenEnabled', `[data-testid="${runningTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="conversation-queue-panel"]', {
    text: QUEUED_FOLLOW_UP,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const taskOrderAfterRestore = JSON.parse(
    await control.command('snapshot', '[data-testid="sidebar-worklists-scroll"]')
  ).testIds.filter(testId => testId.startsWith('runtime-local-task-row-'))
  assert.deepEqual(
    taskOrderAfterRestore,
    taskOrderBeforeRestore,
    'Opening a streaming task changed the sidebar task order before its turn completed'
  )
  await captureVerificationScreenshot(control, 'queue-navigation-03-source-restored.png')

  await control.command('click', '[data-testid^="queue-cancel-button-"]')
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'The queued follow-up could not be cleared after restoration'
  )
}

async function ensurePlanMode(control) {
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  if (snapshot.testIds.includes('plan-mode-pill')) return

  await control.command('clickWhenEnabled', '[data-testid="add-context-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="set-plan-mode-button"]')
  await control.command('waitFor', '[data-testid="plan-mode-pill"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function verifyBackgroundTaskPlanRestoration({
  composerSelector,
  control,
  expectedDeviceId,
}) {
  const initialSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.ok(
    initialSnapshot.testIds.includes('add-context-button') &&
      initialSnapshot.testIds.includes('new-chat-button'),
    'The task-plan verification did not start from a ready workbench'
  )
  control.setScenario('task_plan')
  await ensurePlanMode(control)
  await sendPromptUntilScenarioRequest(control, composerSelector, TASK_PLAN_PROMPT, 'task_plan')
  const taskPlanDebugSnapshot = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body')
  )
  const task = taskPlanDebugSnapshot.workbench?.currentRuntimeTask
  if (expectedDeviceId) {
    assert.equal(task?.deviceId, expectedDeviceId, 'The plan request reached the wrong executor')
  }
  const taskPlanTaskId = task?.taskId
  assert.ok(taskPlanTaskId, 'The task-plan scenario did not expose its runtime task ID')
  const taskPlanTaskRowTestId = `runtime-local-task-row-${taskPlanTaskId}`
  await control.command('waitFor', `[data-testid="${taskPlanTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await withTimeout(
    control.releaseTaskPlanResponse(),
    DEFAULT_STEP_TIMEOUT_MS,
    'Timed out waiting for the background task-plan response'
  )
  await control.command('click', `[data-testid="${taskPlanTaskRowTestId}"]`)
  await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.taskId === taskPlanTaskId &&
      snapshot.pane?.transcript?.loading === false,
    'The background task-plan transcript did not finish loading'
  )
  await control.command('waitFor', '[data-testid="assistant-plan-card"]', {
    text: TASK_PLAN_STEP,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('markElementWithText', '[data-testid="message-assistant"]', {
    text: TASK_PLAN_STEP,
    value: 'background-task-plan-message',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command(
      'getElementCount',
      '[data-e2e-anchor-id="background-task-plan-message"] [data-testid="final-processing-toggle"]'
    ),
    '0',
    'The completed task plan was collapsed into the final processing summary'
  )
  await captureVerificationScreenshot(control, '01-background-task-plan-restored.png')
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
  await control.command('waitFor', '[data-testid="add-context-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function verifyBackgroundGuidanceNavigation({
  composerSelector,
  control,
  otherTaskRowTestId,
  runningTaskRowTestId,
}) {
  const sourceUserMessageCountBeforeGuidance = Number(
    await control.command('getElementCount', '[data-testid="message-user"]')
  )

  control.holdInitialCompletionResponse()
  control.releaseInitialToolExecution()
  await control.awaitScenarioRequestCount('initial', 2, MODEL_REQUEST_TIMEOUT_MS)
  await withTimeout(
    (async () => {
      while (control.modelStage !== 'awaiting_guidance') {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 25))
      }
    })(),
    DEFAULT_STEP_TIMEOUT_MS,
    'The background task did not remain active after its tool output'
  )

  await control.command('fill', composerSelector, { value: BACKGROUND_GUIDANCE })
  await control.command('click', '[data-testid="send-mode-menu-button"]')
  await control.command('click', '[data-testid="guide-current-turn-option"]')
  await control.awaitScenarioRequestCount('initial', 3, MODEL_REQUEST_TIMEOUT_MS)
  assert.equal(
    await control.command('getValue', composerSelector),
    '',
    'Applying background guidance did not clear the source composer'
  )
  await captureVerificationScreenshot(control, 'guidance-background-01-submitted.png')

  await ensureTaskRowVisible(control, otherTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${otherTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', composerSelector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('conversation-queue-panel') &&
      !snapshot.text.includes(BACKGROUND_GUIDANCE),
    'The pending guidance leaked into the other conversation'
  )
  await control.command('press', 'body', { key: 'Escape' })
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await captureVerificationScreenshot(control, 'guidance-background-02-other-task.png')

  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('conversation-queue-panel') &&
      !snapshot.text.includes(BACKGROUND_GUIDANCE),
    'The applied background guidance appeared in the conversation the user was viewing'
  )
  await captureVerificationScreenshot(control, 'guidance-background-03-applied-in-background.png')

  await ensureTaskRowVisible(control, runningTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${runningTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-user"]', {
    text: BACKGROUND_GUIDANCE,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const assistantContinuationSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
  await control.command('waitFor', assistantContinuationSelector, {
    text: BACKGROUND_GUIDANCE_CONTINUATION,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const activeGuidanceUserMessages = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  )
  const activeAssistantContinuations = await getElementMetrics(
    control,
    assistantContinuationSelector
  )
  const activeGuidance = activeGuidanceUserMessages.at(-1)
  const activeAssistantContinuation = activeAssistantContinuations.at(-1)
  assert.ok(activeGuidance, 'The active background guidance message was not rendered')
  assert.ok(
    activeAssistantContinuation,
    'The active assistant continuation after background guidance was not rendered'
  )
  assert.ok(
    activeGuidance.top < activeAssistantContinuation.top,
    'The active background guidance message was appended after the running assistant'
  )
  control.releaseInitialCompletionResponse()
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('conversation-queue-panel') &&
      !snapshot.text.includes('引导中') &&
      !snapshot.text.includes('Guiding'),
    'The applied background guidance remained stuck in its sending state'
  )
  const appliedUserMessageCount = Number(
    await control.command('getElementCount', '[data-testid="message-user"]')
  )
  assert.equal(
    appliedUserMessageCount,
    sourceUserMessageCountBeforeGuidance + 1,
    'The applied guidance did not add exactly one user message to the source conversation'
  )
  assert.equal(
    await control.command('getValue', composerSelector),
    '',
    'The applied guidance was unexpectedly restored into the composer'
  )
  await captureVerificationScreenshot(control, 'guidance-background-04-applied.png')

  await ensureTaskRowVisible(control, otherTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${otherTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', composerSelector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('conversation-queue-panel') &&
      !snapshot.text.includes(BACKGROUND_GUIDANCE),
    'The settled guidance leaked after the user left its source conversation again'
  )
  await captureVerificationScreenshot(control, 'guidance-background-05-left-again.png')

  await ensureTaskRowVisible(control, runningTaskRowTestId)
  await control.command('clickWhenEnabled', `[data-testid="${runningTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const restoredSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.text.includes(BACKGROUND_GUIDANCE) &&
      !snapshot.testIds.includes('conversation-queue-panel') &&
      !snapshot.text.includes('引导中') &&
      !snapshot.text.includes('Guiding'),
    'The settled guidance did not remain stable after reopening its source conversation'
  )
  assert.ok(
    restoredSnapshot.text.includes(BACKGROUND_GUIDANCE),
    'Reopening the source conversation lost the applied guidance'
  )
  assert.equal(
    Number(await control.command('getElementCount', '[data-testid="message-user"]')),
    appliedUserMessageCount,
    'Reopening the source conversation duplicated the applied user message'
  )
  const restoredUserMessages = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  )
  const restoredAssistantMessages = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
  )
  const restoredGuidance = restoredUserMessages.at(-1)
  const assistantAfterGuidance = restoredAssistantMessages.at(-1)
  assert.ok(restoredGuidance, 'The restored guidance message was not rendered')
  assert.ok(assistantAfterGuidance, 'The assistant continuation after guidance was not rendered')
  assert.ok(
    restoredGuidance.top < assistantAfterGuidance.top,
    'The restored guidance message was appended after the assistant continuation'
  )
  await captureVerificationScreenshot(control, 'guidance-background-06-restored.png')

  const readyCountBeforeReload = control.readyCount
  await control.command('reloadMainWindow', 'body')
  await withTimeout(
    control.awaitReadyAfter(readyCountBeforeReload),
    WORKBENCH_READY_TIMEOUT_MS,
    'The reloaded Wework WebView did not reconnect after background guidance'
  )
  await control.command('waitFor', `[data-testid="${runningTaskRowTestId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const reloadedGuidanceSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.text.includes(BACKGROUND_GUIDANCE) &&
      snapshot.text.includes(COMPLETION_TEXT) &&
      !snapshot.testIds.includes('conversation-queue-panel') &&
      !snapshot.testIds.includes('assistant-stopped-notice') &&
      !snapshot.testIds.includes('thinking-indicator'),
    'Reloading reordered or unsettled the completed background guidance conversation',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  assert.equal(
    Number(await control.command('getElementCount', '[data-testid="message-user"]')),
    appliedUserMessageCount,
    'Reloading duplicated the applied guidance user message'
  )
  const reloadedUserMessages = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  )
  const reloadedAssistantMessages = await getElementMetrics(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
  )
  const reloadedGuidance = reloadedUserMessages.at(-1)
  const reloadedAssistantContinuation = reloadedAssistantMessages.at(-1)
  assert.ok(reloadedGuidance, 'Reloading lost the applied guidance message')
  assert.ok(
    reloadedAssistantContinuation,
    'Reloading lost the assistant continuation after guidance'
  )
  assert.ok(
    reloadedGuidance.top < reloadedAssistantContinuation.top,
    'Reloading moved guidance after the assistant continuation'
  )
  assert.ok(
    reloadedGuidanceSnapshot.text.includes(BACKGROUND_GUIDANCE),
    'Reloading lost the background guidance text'
  )
  await captureVerificationScreenshot(control, 'guidance-background-07-reloaded.png')

  await verifyForegroundGuidanceScroll({
    composerSelector,
    control,
    returnTaskRowTestId: runningTaskRowTestId,
  })
  return runningTaskRowTestId
}

async function verifyForegroundGuidanceScroll({
  composerSelector,
  control,
  returnTaskRowTestId,
  newChatSelector = '[data-testid="new-chat-button"]',
  verifySubmittedTask,
}) {
  control.setScenario('guidance_scroll')
  await control.command('click', newChatSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control)
  await control.command('waitFor', composerSelector, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await sendPrompt(control, composerSelector, GUIDANCE_SCROLL_PROMPT)
  await control.awaitScenarioRequestCount('guidance_scroll', 1, WORKBENCH_READY_TIMEOUT_MS)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: 'WEWORK_DESKTOP_E2E_GUIDANCE_SCROLL_RESPONSE',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('markElementWithText', '[data-testid="message-assistant"]', {
    text: 'WEWORK_DESKTOP_E2E_GUIDANCE_SCROLL_RESPONSE',
    value: 'guidance-scroll-setup-assistant',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  const scrollerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-content"]`
  await waitForOverflowMetrics(
    control,
    scrollerSelector,
    'The guidance scroll fixture did not overflow before sending guidance'
  )

  await sendPrompt(control, composerSelector, GUIDANCE_SCROLL_ACTIVE_PROMPT)
  await withTimeout(
    control.awaitScenarioRequestCount('guidance_scroll', 2),
    DEFAULT_STEP_TIMEOUT_MS,
    'The guidance scroll scenario did not receive its active prompt'
  )
  await control.command('waitFor', '[data-testid="pause-response-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('scrollToRatioAsUser', scrollerSelector, { value: '0.2' })

  control.releaseGuidanceScrollToolExecution()
  await withTimeout(
    control.awaitScenarioRequestCount('guidance_scroll', 3),
    DEFAULT_STEP_TIMEOUT_MS,
    'The active turn did not report its tool output before guidance'
  )
  await withTimeout(
    (async () => {
      while (control.guidanceScrollStage !== 'awaiting_guidance') {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 25))
      }
    })(),
    DEFAULT_STEP_TIMEOUT_MS,
    'The active turn did not remain open after reporting its tool output'
  )

  await control.command('fill', composerSelector, { value: GUIDANCE_SCROLL_MESSAGE })
  await control.command(
    'selectFile',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="attachment-file-input"]`,
    {
      filename: GUIDANCE_ATTACHMENT_NAME,
      mimeType: 'text/plain',
      value: Buffer.from(GUIDANCE_ATTACHMENT_CONTENT).toString('base64'),
    }
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-floating-composer-card"]`,
    {
      text: GUIDANCE_ATTACHMENT_NAME,
    }
  )
  await control.command('click', '[data-testid="send-mode-menu-button"]')
  await control.command('click', '[data-testid="guide-current-turn-option"]')
  await withTimeout(
    control.awaitScenarioRequestCount('guidance_scroll', 4),
    DEFAULT_STEP_TIMEOUT_MS,
    'The guided turn did not continue after guidance was applied'
  )
  assert.equal(
    await control.command('getValue', composerSelector),
    '',
    'Applying foreground guidance did not clear the composer'
  )
  await control.command('waitFor', '[data-testid="message-user"]', {
    text: GUIDANCE_SCROLL_MESSAGE,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const guidanceMessageSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  const { element: visibleGuidanceMessage, scroller } = await waitForElementInsideScroller(
    control,
    guidanceMessageSelector,
    scrollerSelector,
    'The newly applied guidance message did not become visible',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.ok(
    visibleGuidanceMessage.top >= scroller.top - 2 &&
      visibleGuidanceMessage.bottom <= scroller.bottom + 2,
    `The newly applied guidance message was outside the viewport: ${JSON.stringify({
      guidanceMessage: visibleGuidanceMessage,
      scroller,
    })}`
  )
  const composerMetrics = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-floating-composer-card"]`
    )
  ).at(-1)
  assert.ok(composerMetrics, 'The conversation composer was not rendered after guidance')
  const guidanceMessage = await waitForLastElementAbove(
    control,
    guidanceMessageSelector,
    composerMetrics.top,
    'The newly applied guidance message did not settle above the composer'
  )
  assert.ok(
    guidanceMessage.bottom <= composerMetrics.top + 2,
    `The newly applied guidance message rendered below the composer: ${JSON.stringify({
      guidanceMessage,
      composer: composerMetrics,
    })}`
  )
  await captureVerificationScreenshot(control, 'guidance-scroll-01-message-visible.png')

  await control.command('expandProcessingSummaries', 'body')
  const assistantTranscriptTextSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-testid="assistant-message-content"], ${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-testid="process-text-block"]`
  await control.command('waitFor', assistantTranscriptTextSelector, {
    text: GUIDANCE_SCROLL_PRE_TOOL_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('markElementWithText', assistantTranscriptTextSelector, {
    text: GUIDANCE_SCROLL_PRE_TOOL_TEXT,
    value: 'guidance-scroll-pre-tool-assistant',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const assistantTranscriptText = await control.command('getText', assistantTranscriptTextSelector)
  assert.equal(
    countTextOccurrences(assistantTranscriptText, GUIDANCE_SCROLL_PRE_TOOL_TEXT),
    1,
    'The final text from before guidance was duplicated after the guidance message'
  )

  control.releaseGuidanceScrollCompletion()
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: GUIDANCE_SCROLL_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyGuidanceCorrection(control)

  await verifySubmittedTask?.()
  await verifyAttachmentOnlyGuidance({
    composerSelector,
    control,
    newChatSelector,
    usesUploadedAttachments: Boolean(verifySubmittedTask),
  })
  await verifySubmittedTask?.()

  if (returnTaskRowTestId) {
    await ensureTaskRowVisible(control, returnTaskRowTestId)
    await control.command('clickWhenEnabled', `[data-testid="${returnTaskRowTestId}"]`, {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', '[data-testid="message-user"]', {
      text: BACKGROUND_GUIDANCE,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
}

async function verifyGuidanceCorrection(control) {
  const guidance = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('pause-response-button') &&
      !snapshot.testIds.includes('thinking-indicator') &&
      !snapshot.testIds.includes('message-assistant-waiting'),
    'The guided response did not settle before correction'
  )
  await control.command('markElementWithText', guidance, {
    text: GUIDANCE_SCROLL_MESSAGE,
    value: 'guidance-to-correct',
  })
  const marked = `${guidance}[data-e2e-anchor-id="guidance-to-correct"]`
  await control.command('hover', `${marked} [data-testid="message-hover-region"]`)
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="edit-message-button"]`
  )
  const editor = '[data-testid="edit-user-message-textarea"]'
  await control.command('waitFor', editor, { text: GUIDANCE_SCROLL_MESSAGE })
  await control.command('fill', editor, { value: GUIDANCE_CORRECTION_PROMPT })
  const submit = '[data-testid="submit-edit-user-message-button"]'
  assert.match(await control.command('getText', submit), /Send correction|发送修正/)
  const userMessagesBeforeCorrection = await runtimeUserMessageCount(control)
  await control.command('clickWhenEnabled', submit)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: GUIDANCE_CORRECTION_COMPLETION,
  })
  // Correcting a guidance row re-renders it in place, so the earlier anchor no
  // longer identifies the node. Re-anchor by the corrected text itself.
  await control.command('markElementWithText', guidance, {
    text: GUIDANCE_CORRECTION_PROMPT,
    value: 'guidance-corrected',
  })
  const corrected = `${guidance}[data-e2e-anchor-id="guidance-corrected"]`
  await control.command('scrollIntoViewAsUser', corrected, {
    text: GUIDANCE_CORRECTION_PROMPT,
  })
  await control.command('waitFor', corrected, { text: GUIDANCE_CORRECTION_PROMPT })
  const correctedGuidanceText = await control.command('getText', corrected)
  assert.equal(
    countTextOccurrences(correctedGuidanceText, GUIDANCE_CORRECTION_PROMPT),
    1,
    'The original guidance row was not updated in place'
  )
  assert.equal(
    countTextOccurrences(correctedGuidanceText, GUIDANCE_SCROLL_MESSAGE),
    0,
    'The original guidance text remained after correction'
  )
  assert.equal(
    await runtimeUserMessageCount(control),
    userMessagesBeforeCorrection,
    'The correction appended a duplicate user message'
  )
  await control.command('scrollIntoViewAsUser', '[data-testid="message-assistant"]', {
    text: GUIDANCE_SCROLL_COMPLETION_TEXT,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: GUIDANCE_SCROLL_COMPLETION_TEXT,
  })
}

async function runtimeUserMessageCount(control) {
  const snapshot = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', undefined, { value: 'state-only' })
  )
  return snapshot.pane?.messageSummary?.byRole?.user ?? 0
}

async function verifyAttachmentOnlyGuidance({
  composerSelector,
  control,
  newChatSelector,
  usesUploadedAttachments,
}) {
  const scenario = 'guidance_attachment'
  const filename = 'guidance-file.txt'
  const fileContent = 'WEWORK_DESKTOP_E2E_GUIDANCE_FILE_CONTENT'
  control.setScenario(scenario)
  await control.command('click', newChatSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control)
  await sendPrompt(control, composerSelector, GUIDANCE_SCROLL_ACTIVE_PROMPT)
  await control.awaitScenarioRequestCount(scenario, 1)
  control.releaseGuidanceScrollToolExecution()
  await control.awaitScenarioRequestCount(scenario, 2)

  await control.command('dropFile', composerSelector, {
    filename,
    mimeType: 'text/plain',
    value: Buffer.from(fileContent).toString('base64'),
  })
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(await control.command('getValue', composerSelector), '')
  await control.command('click', '[data-testid="send-mode-menu-button"]')
  await control.command('clickWhenEnabled', '[data-testid="guide-current-turn-option"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const guidedRequest = await control.awaitScenarioRequestCount(scenario, 3)
  assert.ok(
    JSON.stringify(guidedRequest.body).includes(fileContent),
    'Attachment-only guidance did not deliver the file contents to the running turn'
  )
  control.releaseGuidanceScrollCompletion()
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: GUIDANCE_SCROLL_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const attachment = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"] [data-testid="message-text-attachment"]`
  await control.command('waitFor', attachment, {
    text: usesUploadedAttachments ? filename : fileContent,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  if (usesUploadedAttachments) {
    await control.command('clickWhenEnabled', attachment)
    await control.command('waitFor', '[data-code]', {
      target: '[data-testid="composer-attachment-preview-panel"]',
      text: fileContent,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('click', '[data-testid="right-workspace-file-tab-close-button"]')
  }
}

async function verifyTurnNavigationTracksVisibleTurnMessages(
  control,
  turnNumber = TURN_NAVIGATION_VIRTUALIZED_BOUNDARY_TURN + 1
) {
  const promptText = `${TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX}_${turnNumber}`
  const previewSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-preview"]`
  await control.command('waitFor', previewSelector, {
    text: promptText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const turnIndex = await control.command('getAttribute', previewSelector, {
    text: promptText,
    value: 'data-turn-index',
  })
  assert.match(turnIndex, /^\d+$/, `Unable to identify the navigation marker for "${promptText}"`)
  const targetResponseText = `Virtualized navigation response ${turnNumber}.6`

  const markerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-marker"][data-turn-index="${turnIndex}"]`
  await control.command('click', markerSelector)
  await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
    text: promptText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command(
    'scrollIntoViewAsUser',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`,
    { text: promptText }
  )
  await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
    text: promptText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', `${markerSelector}[data-active="true"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'turn-navigation-01-user-visible-active.png')

  const assistantText = await control.command(
    'scrollIntoViewAsUser',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] p`,
    { text: targetResponseText }
  )
  const turnMatch = assistantText.match(/Virtualized navigation response (\d+)\.\d+/)
  assert.ok(turnMatch, `Unable to identify the virtualized navigation turn from "${assistantText}"`)

  assert.equal(Number(turnMatch[1]), turnNumber, 'Scrolled to the wrong navigation turn')

  const virtualizedOutPrompt = `${TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX}_1`
  let mountedUserMessages = ''
  const virtualizationStartedAt = Date.now()
  while (Date.now() - virtualizationStartedAt < DEFAULT_STEP_TIMEOUT_MS) {
    mountedUserMessages = await control.command(
      'getText',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
    )
    if (!mountedUserMessages.includes(virtualizedOutPrompt)) {
      break
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  assert.ok(
    !mountedUserMessages.includes(virtualizedOutPrompt),
    'The oldest user row remained mounted, so the turn navigation fixture was not virtualized'
  )

  await control.command('waitFor', `${markerSelector}[data-active="true"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'turn-navigation-02-assistant-only-active.png')
}

async function verifyEnvironmentPanelScrollStability(control) {
  const previousSize = JSON.parse(
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 1600, height: 900 }),
    })
  )
  const scrollFrameSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-scroll-frame"]`
  const scrollerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-content"]`
  const environmentPanelSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="environment-info-panel-container"]`
  const environmentButtonSelector = '[data-testid="environment-info-button"]'
  if (
    Number(
      await control.command(
        'getElementCount',
        `${environmentPanelSelector} [data-testid="environment-info-popover"]`
      )
    ) === 0
  ) {
    await control.command('waitFor', environmentButtonSelector, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('click', environmentButtonSelector, { visible: true })
  }
  await control.command(
    'waitFor',
    `${environmentPanelSelector} [data-testid="environment-info-popover"]`,
    {
      visible: true,
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const scrollerBeforeScroll = await getSingleElementMetrics(
    control,
    scrollerSelector,
    'The conversation before verifying the fixed environment panel'
  )
  const scrollFrameBeforeScroll = await getSingleElementMetrics(
    control,
    scrollFrameSelector,
    'The full-width workbench scroll frame'
  )
  assert.ok(
    scrollerBeforeScroll.scrollHeight > scrollerBeforeScroll.clientHeight,
    `The environment-panel fixture did not overflow: ${JSON.stringify(scrollerBeforeScroll)}`
  )
  const environmentPanelBeforeScroll = await getSingleElementMetrics(
    control,
    environmentPanelSelector,
    'The environment panel before scrolling the conversation'
  )
  assert.ok(
    Math.abs(scrollerBeforeScroll.right - scrollFrameBeforeScroll.right) <= 1 &&
      Math.abs(scrollerBeforeScroll.width - scrollFrameBeforeScroll.width) <= 1,
    `The conversation scrollbar was not aligned to the workbench right edge: ${JSON.stringify({
      scrollFrame: scrollFrameBeforeScroll,
      scroller: scrollerBeforeScroll,
    })}`
  )
  assert.ok(
    Math.abs(environmentPanelBeforeScroll.right - scrollFrameBeforeScroll.right) <= 1,
    `The fixed environment panel was not aligned to the workbench right edge: ${JSON.stringify({
      environmentPanel: environmentPanelBeforeScroll,
      scrollFrame: scrollFrameBeforeScroll,
    })}`
  )
  const assertEnvironmentPanelDidNotMove = (metrics, description) => {
    for (const property of ['top', 'right', 'bottom', 'left', 'width', 'height']) {
      assert.ok(
        Math.abs(metrics[property] - environmentPanelBeforeScroll[property]) <= 1,
        `${description}: ${property} changed from ${environmentPanelBeforeScroll[property]} to ${metrics[property]}`
      )
    }
  }
  await captureVerificationScreenshot(control, 'environment-panel-scroll-01-before.png')

  const upwardScrollTop = Number(
    await control.command('scrollToRatioAsUser', scrollerSelector, { value: '0.15' })
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await assertDesktopComposerDocked(
    control,
    await getSingleElementMetrics(control, scrollerSelector, 'The conversation after scrolling up'),
    'The composer after scrolling upward while the environment panel is visible'
  )
  const environmentPanelAfterUpwardScroll = await getSingleElementMetrics(
    control,
    environmentPanelSelector,
    'The environment panel after scrolling upward'
  )
  assertEnvironmentPanelDidNotMove(
    environmentPanelAfterUpwardScroll,
    'The environment panel moved with the upward conversation scroll'
  )
  await captureVerificationScreenshot(control, 'environment-panel-scroll-02-upward.png')

  const downwardScrollTop = Number(
    await control.command('scrollToRatioAsUser', scrollerSelector, { value: '0.75' })
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await assertDesktopComposerDocked(
    control,
    await getSingleElementMetrics(
      control,
      scrollerSelector,
      'The conversation after scrolling down'
    ),
    'The composer after scrolling downward while the environment panel is visible'
  )
  const environmentPanelAfterDownwardScroll = await getSingleElementMetrics(
    control,
    environmentPanelSelector,
    'The environment panel after scrolling downward'
  )
  assert.ok(
    Number.isFinite(upwardScrollTop) && Number.isFinite(downwardScrollTop),
    `The conversation scroller did not report numeric offsets: ${JSON.stringify({
      downwardScrollTop,
      upwardScrollTop,
    })}`
  )
  assert.notEqual(
    downwardScrollTop,
    upwardScrollTop,
    'The conversation did not move between the environment-panel assertions'
  )
  assertEnvironmentPanelDidNotMove(
    environmentPanelAfterDownwardScroll,
    'The environment panel moved with the downward conversation scroll'
  )
  console.log(
    'Environment panel scroll metrics:',
    JSON.stringify({
      afterDownwardScroll: environmentPanelAfterDownwardScroll,
      afterUpwardScroll: environmentPanelAfterUpwardScroll,
      beforeScroll: environmentPanelBeforeScroll,
      downwardScrollTop,
      scrollFrame: scrollFrameBeforeScroll,
      scroller: scrollerBeforeScroll,
      upwardScrollTop,
    })
  )
  await captureVerificationScreenshot(control, 'environment-panel-scroll-03-downward.png')
  await control.command('setMainWindowSize', 'body', { value: JSON.stringify(previousSize) })
}

async function verifyTurnNavigationComposerClearance(control, turnCount) {
  const previousSize = JSON.parse(
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 1280, height: 420 }),
    })
  )
  const navSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation"]`
  const railSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-rail"]`
  const footerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll-sticky-footer"]`
  const composerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-floating-composer-card"]`
  const previewsSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-preview"]`
  const lastPrompt = `${TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX}_${turnCount}`

  try {
    const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
    let rail = await getSingleElementMetrics(control, railSelector, 'The turn-navigation rail')
    while (rail.clientHeight <= 0 && Date.now() < deadline) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
      rail = await getSingleElementMetrics(control, railSelector, 'The turn-navigation rail')
    }
    assert.ok(
      rail.clientHeight > 0,
      `The turn-navigation rail did not render at the reduced window size: ${JSON.stringify(rail)}`
    )

    // The resize reaches the nav through the composer ResizeObserver and a state
    // update, so poll the real clearance instead of sampling one transient frame.
    const clearanceDeadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
    let clearanceStableSince = null
    let navigation
    let footer
    let composer
    while (Date.now() < clearanceDeadline) {
      navigation = await getSingleElementMetrics(
        control,
        navSelector,
        'The turn-navigation rail box'
      )
      footer = await getSingleElementMetrics(control, footerSelector, 'The sticky composer footer')
      composer = await getSingleElementMetrics(control, composerSelector, 'The composer card')
      const clear =
        navigation.height > 0 &&
        navigation.bottom <= footer.top + 0.5 &&
        navigation.bottom <= composer.top + 0.5
      if (!clear) {
        clearanceStableSince = null
      } else {
        clearanceStableSince ??= Date.now()
        if (Date.now() - clearanceStableSince >= COMPOSER_READY_STABILITY_MS) break
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
    }
    assert.ok(
      navigation && footer && composer,
      'The turn-navigation clearance metrics did not resolve'
    )
    assert.ok(
      navigation.height > 0,
      `The turn navigation collapsed instead of staying above the composer: ${JSON.stringify(
        navigation
      )}`
    )
    assert.ok(
      navigation.bottom <= footer.top + 0.5,
      `The turn navigation crossed the sticky composer footer: ${JSON.stringify({
        footer,
        navigation,
      })}`
    )
    assert.ok(
      navigation.bottom <= composer.top + 0.5,
      `The turn navigation crossed the composer card: ${JSON.stringify({
        composer,
        navigation,
      })}`
    )

    const lastTurnIndex = await control.command('getAttribute', previewsSelector, {
      text: lastPrompt,
      value: 'data-turn-index',
    })
    assert.match(lastTurnIndex, /^\d+$/, 'Unable to identify the latest navigation marker')
    await control.command('scrollToRatioAsUser', railSelector, { value: '1' })
    await control.command(
      'hover',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-marker"][data-turn-index="${lastTurnIndex}"]`
    )
    const previewSelector = `${previewsSelector}[data-turn-index="${lastTurnIndex}"]`
    await control.command('waitFor', `${previewSelector}.opacity-100`, {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const preview = await getSingleElementMetrics(
      control,
      previewSelector,
      'The latest turn-navigation preview'
    )
    assert.ok(
      preview.bottom <= footer.top + 0.5,
      `The turn-navigation preview crossed the composer footer: ${JSON.stringify({
        footer,
        preview,
      })}`
    )
    console.log(
      'Turn navigation composer clearance:',
      JSON.stringify({ composer, footer, navigation, preview, rail })
    )
    await captureVerificationScreenshot(control, 'turn-navigation-composer-clearance.png')
  } finally {
    await control.command('setMainWindowSize', 'body', { value: JSON.stringify(previousSize) })
  }
}

async function reopenCurrentTurnNavigationTask(
  control,
  composerSelector,
  restartDesktopApp,
  expectedTurnCount = TURN_NAVIGATION_REGRESSION_TURN_COUNT,
  expectedConversationTurnCount = expectedTurnCount
) {
  const debugSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const taskId = debugSnapshot.workbench?.currentRuntimeTask?.taskId
  assert.ok(taskId, 'The turn-navigation fixture did not expose its runtime task ID')

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const restartedApp = await restartDesktopApp()
  await ensureTaskRowVisible(control, `runtime-local-task-row-${taskId}`)
  await control.command('clickWhenEnabled', `[data-testid="runtime-local-task-row-${taskId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: `${TURN_NAVIGATION_REGRESSION_COMPLETION_PREFIX}_${expectedTurnCount}`,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  await waitForComposerFocus(
    control,
    DEFAULT_STEP_TIMEOUT_MS,
    'Opening a conversation from the sidebar did not transfer keyboard focus to the composer'
  )
  if (expectedTurnCount > E2E_TRANSCRIPT_PAGE_SIZE) {
    const expectedMessageCount = expectedConversationTurnCount * 2
    let paginatedSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    const paginationStartedAt = Date.now()
    while (
      paginatedSnapshot.pane?.messageSummary.total !== expectedMessageCount &&
      paginatedSnapshot.pane?.transcript.hasMoreBefore === true &&
      Date.now() - paginationStartedAt < DEFAULT_STEP_TIMEOUT_MS
    ) {
      await control.command('waitFor', '[data-testid="runtime-transcript-history-start"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const previousMessageCount = paginatedSnapshot.pane?.messageSummary.total ?? 0
      await control.command(
        'scrollToRatioAsUser',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-content"]`,
        { value: '0' }
      )
      while (Date.now() - paginationStartedAt < DEFAULT_STEP_TIMEOUT_MS) {
        paginatedSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        if (
          paginatedSnapshot.pane?.transcript.loadingMoreBefore === false &&
          paginatedSnapshot.pane?.messageSummary.total > previousMessageCount
        ) {
          break
        }
        await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
      }
    }
    assert.equal(
      paginatedSnapshot?.pane?.messageSummary.total,
      expectedMessageCount,
      'Loading the older transcript page duplicated or dropped conversation messages'
    )
    assert.equal(
      paginatedSnapshot.pane.messageSummary.byRole.user,
      expectedConversationTurnCount,
      'Loading the older transcript page changed the user-message count'
    )
    assert.equal(
      paginatedSnapshot.pane.messageSummary.byRole.assistant,
      expectedConversationTurnCount,
      'Loading the older transcript page changed the assistant-message count'
    )

    await verifyEnvironmentPanelScrollStability(control)
    await verifyTurnNavigationComposerClearance(control, expectedTurnCount)
  }
  await control.command('waitFor', '[data-testid="message-turn-navigation-preview"]', {
    text: `${TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX}_${TURN_NAVIGATION_VIRTUALIZED_BOUNDARY_TURN}`,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  return restartedApp
}

async function verifyVisionSidecar({ composerSelector, control, modelCase, projectRowSelector }) {
  control.setScenario('vision_sidecar')
  control.visionSidecarRequests = []
  const mainRequestOffset =
    control.scenarioRequests.get(VISION_SIDECAR_MAIN_REQUEST_SCENARIO)?.length ?? 0

  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control, modelCase.mainOptionId, modelCase.mainLabel)

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await control.command('dropFile', composerSelector, {
      filename: 'vision-sidecar.png',
      mimeType: 'image/png',
      value: IMAGE_ARTIFACT_BASE64,
    })
    await control.command('waitFor', '[data-testid="attachment-badge"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await captureVerificationScreenshot(
      control,
      attempt === 0
        ? `${modelCase.source}-vision-sidecar-01-request-ready.png`
        : `${modelCase.source}-vision-sidecar-03-cache-request-ready.png`
    )
    await sendPrompt(control, composerSelector, VISION_SIDECAR_PROMPT)
    await control.awaitScenarioRequestCount(
      VISION_SIDECAR_MAIN_REQUEST_SCENARIO,
      mainRequestOffset + attempt + 1
    )
    await waitForSnapshot(
      control,
      snapshot =>
        snapshot.text.includes(VISION_SIDECAR_COMPLETION_TEXT) &&
        snapshot.testIds.includes('send-message-button') &&
        !snapshot.testIds.includes('pause-response-button') &&
        !snapshot.testIds.includes('thinking-indicator') &&
        !snapshot.testIds.includes('message-assistant-waiting'),
      `Vision sidecar turn ${attempt + 1} did not complete in the same conversation`,
      DEFAULT_STEP_TIMEOUT_MS,
      ACTIVE_WORKBENCH_SELECTOR
    )
    await captureVerificationScreenshot(
      control,
      attempt === 0
        ? `${modelCase.source}-vision-sidecar-02-response.png`
        : `${modelCase.source}-vision-sidecar-04-cache-hit-response.png`
    )
  }

  const visionRequests = control.visionSidecarRequests.filter(request => request.kind === 'vision')
  const mainRequests = control.visionSidecarRequests.filter(request => request.kind === 'main')
  assert.equal(visionRequests.length, 1, 'The repeated image description was not cached')
  assert.equal(mainRequests.length, 2, 'Both image turns did not reach the primary model')
}

async function verifyMultimodalVision({
  composerSelector,
  control,
  modelCase,
  projectRowSelector,
}) {
  control.setScenario('multimodal_vision')
  control.multimodalVisionRequests = []

  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control, modelCase.mainOptionId, modelCase.mainLabel)
  await control.command('dropFile', composerSelector, {
    filename: 'multimodal-vision.png',
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-multimodal-vision-01-request-ready.png')
  await sendPrompt(control, composerSelector, MULTIMODAL_VISION_PROMPT)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: MULTIMODAL_VISION_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-multimodal-vision-02-response.png')

  assert.equal(
    control.multimodalVisionRequests.length,
    1,
    'The image turn did not reach the multimodal primary model exactly once'
  )
}

async function startPausedQueueCase({
  composerSelector,
  control,
  initialPrompt,
  queuedPrompts,
  newChatSelector = '[data-testid="new-chat-button"]',
  verifySubmittedTask,
}) {
  await control.command('click', newChatSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control)

  const requestCountBefore = control.scenarioRequests.get('queue_management')?.length ?? 0
  await sendPrompt(control, composerSelector, initialPrompt)
  await withTimeout(
    control.awaitScenarioRequestCount(
      'queue_management',
      requestCountBefore + 1,
      QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS
    ),
    QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS,
    `The queue management scenario did not receive ${initialPrompt}`
  )
  await control.command('waitFor', '[data-testid="pause-response-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await verifySubmittedTask?.()
  for (const prompt of queuedPrompts) {
    await control.command('fill', composerSelector, { value: prompt })
    await control.command('press', composerSelector, { key: 'Enter' })
    await control.command('waitFor', '[data-testid="conversation-queue-panel"]', {
      text: prompt,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }

  return requestCountBefore
}

async function pauseQueuedConversation(control) {
  await control.command('click', '[data-testid="pause-response-button"]')
  await control.command('waitFor', '[data-testid="assistant-stopped-notice"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="resume-queue-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const queueText = await control.command('getText', '[data-testid="conversation-queue-panel"]')
  assert.match(queueText, /队列已暂停|Queue paused/, 'Stopping did not pause the queued messages')
}

function assertLatestScenarioRequestContains(control, scenario, prompt, message) {
  const request = control.scenarioRequests.get(scenario)?.at(-1)
  assert.ok(request, `${message}: no ${scenario} request was recorded`)
  assert.equal(latestModelInputText(request.body).includes(prompt), true, message)
}

function queueTaskAddress(snapshot) {
  return snapshot.pane?.currentRuntimeTask ?? snapshot.workbench?.currentRuntimeTask
}

async function readActiveQueuedTask(control) {
  const snapshot = await waitForWorkbenchDebugState(
    control,
    state => Boolean(queueTaskAddress(state)?.taskId),
    'The queued conversation did not expose its task identity'
  )
  return queueTaskAddress(snapshot)
}

async function verifyPausedQueueLifecycle(options) {
  const {
    composerSelector,
    control,
    newChatSelector = '[data-testid="new-chat-button"]',
    verifySubmittedTask = () => readActiveQueuedTask(control),
  } = options
  control.setScenario('queue_management')

  const directRequestOffset = await startPausedQueueCase({
    ...options,
    initialPrompt: QUEUE_DIRECT_INITIAL,
    queuedPrompts: [QUEUE_DIRECT_FIRST, QUEUE_DIRECT_SECOND, QUEUE_DIRECT_THIRD],
  })
  const queueTestIds = JSON.parse(
    await control.command('getTestIdOrder', '[data-testid="conversation-queue-panel"]')
  )
  const dragHandleTestIds = queueTestIds.filter(testId => testId.startsWith('queue-drag-handle-'))
  assert.equal(dragHandleTestIds.length, 3, 'The three queued messages did not expose drag handles')
  const firstQueuedId = dragHandleTestIds[0].slice('queue-drag-handle-'.length)
  const thirdQueuedId = dragHandleTestIds[2].slice('queue-drag-handle-'.length)
  for (const [id, prompt] of [
    [firstQueuedId, QUEUE_DIRECT_FIRST],
    [thirdQueuedId, QUEUE_DIRECT_THIRD],
  ]) {
    assert.ok(
      (await control.command('getText', `[data-testid="conversation-queue-row-${id}"]`)).includes(
        prompt
      ),
      'Queue drag targets must follow visible message order, independent of message IDs'
    )
  }
  await control.command('drag', `[data-testid="${dragHandleTestIds[2]}"]`, {
    target: `[data-testid="conversation-queue-row-${firstQueuedId}"]`,
  })
  const reorderedText = await control.command('getText', '[data-testid="conversation-queue-panel"]')
  assert.ok(
    reorderedText.indexOf(QUEUE_DIRECT_THIRD) < reorderedText.indexOf(QUEUE_DIRECT_FIRST),
    'Dragging did not update the queued message order in real time'
  )
  await captureVerificationScreenshot(control, 'queue-management-01-reordered.png')

  await pauseQueuedConversation(control)
  assert.equal(
    control.scenarioRequests.get('queue_management')?.length,
    directRequestOffset + 1,
    'Stopping immediately sent a queued message instead of pausing the queue'
  )
  await captureVerificationScreenshot(control, 'queue-management-02-paused.png')

  await control.command('click', '[data-testid="resume-queue-button"]')
  await withTimeout(
    control.awaitScenarioRequestCount(
      'queue_management',
      directRequestOffset + 2,
      QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS
    ),
    QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS,
    'Continuing the queue did not send its first message'
  )
  assertLatestScenarioRequestContains(
    control,
    'queue_management',
    QUEUE_DIRECT_THIRD,
    'Continuing the queue did not send the message moved to the top'
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  assert.equal(
    control.scenarioRequests.get('queue_management')?.length,
    directRequestOffset + 2,
    'The next queued message was sent before the active queued turn started'
  )
  const backgroundTask = await verifySubmittedTask()
  await control.command('clickWhenEnabled', newChatSelector)
  await control.command('waitFor', '[data-testid="desktop-empty-composer-frame"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  control.releaseQueueManagementFirstResponse()
  await withTimeout(
    control.awaitScenarioRequestCount(
      'queue_management',
      directRequestOffset + 4,
      QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS
    ),
    QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS,
    'The resumed queue did not drain in its visible order'
  )
  await control.command('waitFor', '[data-testid="desktop-empty-composer-frame"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const taskRow = `runtime-local-task-row-${backgroundTask.taskId}`
  await ensureTaskRowVisible(control, taskRow)
  await control.command('clickWhenEnabled', `[data-testid="${taskRow}"]`)
  await waitForWorkbenchDebugState(
    control,
    snapshot => queueTaskAddress(snapshot)?.taskId === backgroundTask.taskId,
    'The drained task did not become active after reopening'
  )
  const restored = await verifySubmittedTask()
  assert.equal(restored.taskId, backgroundTask.taskId, 'Reopening the drained queue switched tasks')
  for (const prompt of [QUEUE_DIRECT_THIRD, QUEUE_DIRECT_FIRST, QUEUE_DIRECT_SECOND]) {
    await control.command('waitFor', '[data-testid="message-turn-navigation-preview"]', {
      text: prompt,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  const directRequests = control.scenarioRequests
    .get('queue_management')
    .slice(directRequestOffset + 1, directRequestOffset + 4)
    .map(request => latestModelInputText(request.body))
  assert.equal(directRequests[0].includes(QUEUE_DIRECT_THIRD), true)
  assert.equal(directRequests[1].includes(QUEUE_DIRECT_FIRST), true)
  assert.equal(directRequests[2].includes(QUEUE_DIRECT_SECOND), true)
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'The directly resumed queue did not clear after sending'
  )

  const preserveRequestOffset = await startPausedQueueCase({
    ...options,
    initialPrompt: QUEUE_PRESERVE_INITIAL,
    queuedPrompts: [QUEUE_PRESERVE_QUEUED],
  })
  await pauseQueuedConversation(control)
  await control.command('fill', composerSelector, { value: QUEUE_PRESERVE_MANUAL })
  await control.command('press', composerSelector, { key: 'Enter' })
  await control.command('waitFor', '[data-testid="paused-queue-send-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="paused-queue-send-cancel-button"]')
  assert.equal(
    await control.command('getValue', composerSelector),
    QUEUE_PRESERVE_MANUAL,
    'Cancelling the paused-queue dialog discarded the composer input'
  )
  await control.command('press', composerSelector, { key: 'Enter' })
  await control.command('click', '[data-testid="paused-queue-send-preserve-button"]')
  assert.equal(
    await control.command('getValue', composerSelector),
    '',
    'Preserving the queue did not clear the submitted composer input'
  )
  await withTimeout(
    control.awaitScenarioRequestCount(
      'queue_management',
      preserveRequestOffset + 3,
      QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS
    ),
    QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS,
    'Preserving the queue did not send both the manual message and queued message'
  )
  const preserveRequests = control.scenarioRequests
    .get('queue_management')
    .slice(preserveRequestOffset + 1, preserveRequestOffset + 3)
    .map(request => latestModelInputText(request.body))
  assert.equal(preserveRequests[0].includes(QUEUE_PRESERVE_MANUAL), true)
  assert.equal(preserveRequests[1].includes(QUEUE_PRESERVE_QUEUED), true)

  const clearRequestOffset = await startPausedQueueCase({
    ...options,
    initialPrompt: QUEUE_CLEAR_INITIAL,
    queuedPrompts: [QUEUE_CLEAR_QUEUED],
  })
  await pauseQueuedConversation(control)
  await control.command('fill', composerSelector, { value: QUEUE_CLEAR_MANUAL })
  await control.command('press', composerSelector, { key: 'Enter' })
  await control.command('click', '[data-testid="paused-queue-send-clear-button"]')
  await withTimeout(
    control.awaitScenarioRequestCount(
      'queue_management',
      clearRequestOffset + 2,
      QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS
    ),
    QUEUE_MANAGEMENT_REQUEST_TIMEOUT_MS,
    'Clearing the queue did not send the new manual message'
  )
  assertLatestScenarioRequestContains(
    control,
    'queue_management',
    QUEUE_CLEAR_MANUAL,
    'Clearing the queue sent the wrong message'
  )
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'Clearing the queue left queued messages visible'
  )
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  assert.equal(
    control.scenarioRequests.get('queue_management')?.length,
    clearRequestOffset + 2,
    'A cleared queued message was still sent'
  )
  await captureVerificationScreenshot(control, 'queue-management-03-dialog-paths.png')
}

async function verifyLastUserMessageEdit({
  composerSelector,
  control,
  restartDesktopApp,
  newChatSelector = '[data-testid="new-chat-button"]',
}) {
  control.setScenario('message_edit')
  await control.command('clickWhenEnabled', newChatSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(control)
  await sendPrompt(control, composerSelector, MESSAGE_EDIT_ORIGINAL_PROMPT)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: MESSAGE_EDIT_ORIGINAL_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('pause-response-button') &&
      !snapshot.testIds.includes('thinking-indicator') &&
      !snapshot.testIds.includes('message-assistant-waiting'),
    'The original response did not settle before editing the last user message'
  )

  await control.command(
    'hover',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"] [data-testid="message-hover-region"]`
  )
  await control.command('click', '[data-testid="copy-message-button"]')
  assert.equal(
    await control.command('getClipboardText', ''),
    MESSAGE_EDIT_ORIGINAL_PROMPT,
    'Clicking the user-message copy button did not copy the visible message text'
  )

  const debugSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const taskId = debugSnapshot.workbench?.currentRuntimeTask?.taskId
  assert.ok(taskId, 'The message-edit fixture did not expose its runtime task ID')
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await restartDesktopApp()
  await waitForClosedStartupSplash(control)
  await control.command('focusMainWindow', 'body')
  await ensureTaskRowVisible(control, `runtime-local-task-row-${taskId}`)
  await control.command('clickWhenEnabled', `[data-testid="runtime-local-task-row-${taskId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: MESSAGE_EDIT_ORIGINAL_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await selectE2EModel(control)

  await control.command(
    'hover',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"] [data-testid="message-hover-region"]`
  )
  await control.command('waitFor', '[data-testid="edit-message-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="edit-message-button"]')
  await control.command('waitFor', '[data-testid="edit-user-message-textarea"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="edit-user-message-textarea"]', {
    value: MESSAGE_EDIT_UPDATED_PROMPT,
  })
  await control.command('clickWhenEnabled', '[data-testid="submit-edit-user-message-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await withTimeout(
    control.awaitScenarioRequestCount('message_edit', 2),
    DEFAULT_STEP_TIMEOUT_MS,
    'Editing the last user message did not start a replacement model request'
  )
  await control.command('waitFor', '[data-testid="message-user"]', {
    text: MESSAGE_EDIT_UPDATED_PROMPT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: MESSAGE_EDIT_UPDATED_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  const transcriptText = await control.command(
    'getText',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll-content"]`
  )
  assert.equal(
    transcriptText.includes(MESSAGE_EDIT_ORIGINAL_PROMPT),
    false,
    'The edited conversation still rendered the original user message'
  )
  assert.equal(
    transcriptText.includes(MESSAGE_EDIT_ORIGINAL_COMPLETION_TEXT),
    false,
    'The edited conversation still rendered the superseded assistant response'
  )

  const readyCountBeforeReload = control.readyCount
  await control.command('reloadMainWindow', 'body')
  await withTimeout(
    control.awaitReadyAfter(readyCountBeforeReload),
    WORKBENCH_READY_TIMEOUT_MS,
    'The WebView did not reconnect after editing the last user message'
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: MESSAGE_EDIT_UPDATED_COMPLETION_TEXT,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const restoredText = await control.command(
    'getText',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll-content"]`
  )
  assert.equal(restoredText.includes(MESSAGE_EDIT_ORIGINAL_PROMPT), false)
  assert.equal(restoredText.includes(MESSAGE_EDIT_ORIGINAL_COMPLETION_TEXT), false)
  return taskId
}

async function waitForSuccessfulMatrixSubmission(control, selector, prompt, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (control.fatalError) throw control.fatalError
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    if (snapshot.testIds.includes('chat-input-error')) {
      const error = await control.command('getText', '[data-testid="chat-input-error"]')
      throw new Error(`The UI rejected ${prompt}: ${error}`)
    }
    const composerValue = await control.command('getValue', selector)
    if (composerValue === '' && snapshot.text.includes(prompt)) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(`The composer did not submit ${prompt} within ${timeoutMs}ms`)
}

export {
  startProjectConversationTurn,
  activeTranscriptSelector,
  sendPrompt,
  sendPromptWithButton,
  assertConversationMessageState,
  assertConversationTextOccurrences,
  assertConversationTextNotDuplicated,
  assertConversationTextOrder,
  verifyUserMessageNavigation,
  verifyFollowUpMessageRestoration,
  verifyQueuedFollowUpNavigation,
  ensurePlanMode,
  verifyBackgroundTaskPlanRestoration,
  verifyBackgroundGuidanceNavigation,
  verifyForegroundGuidanceScroll,
  verifyTurnNavigationTracksVisibleTurnMessages,
  reopenCurrentTurnNavigationTask,
  verifyVisionSidecar,
  verifyMultimodalVision,
  startPausedQueueCase,
  pauseQueuedConversation,
  assertLatestScenarioRequestContains,
  verifyPausedQueueLifecycle,
  verifyLastUserMessageEdit,
  waitForComposerFocus,
  waitForSuccessfulMatrixSubmission,
}
