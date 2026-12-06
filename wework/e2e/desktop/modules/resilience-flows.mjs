import { verifyLostTerminalRecovery } from './terminal-event-recovery.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { sendPromptWithButton, verifyPausedQueueLifecycle } from './conversation-navigation.mjs'
import { collectWindowsProcessIdentity, processInstanceMatches } from '../process-lifecycle.mjs'

import {
  ACTIVE_WORKBENCH_SELECTOR,
  ANTHROPIC_EMPTY_COMPLETION_TEXT,
  ANTHROPIC_EMPTY_PROMPT,
  CLOUD_MODEL_CASES,
  DEFAULT_STEP_TIMEOUT_MS,
  MODEL_REQUEST_TIMEOUT_MS,
  MODEL_SERVICE_CONNECTION_ENDPOINT,
  MODEL_SERVICE_CONNECTION_ERROR,
  MODEL_SERVICE_CONNECTION_PROMPT,
  MODEL_PROXY_RESTART_FOLLOW_UP_COMPLETION_TEXT,
  MODEL_PROXY_RESTART_FOLLOW_UP_PROMPT,
  MODEL_PROXY_RESTART_INITIAL_COMPLETION_TEXT,
  MODEL_PROXY_RESTART_INITIAL_PROMPT,
  RATE_LIMIT_COMPLETION_TEXT,
  RATE_LIMIT_PROMPT,
  RECONNECT_COMPLETION_TEXT,
  RECONNECT_PROMPT,
  SEND_REJECTION_RETRY_PROMPT,
  SEND_REJECTION_RUNNING_PROMPT,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  processIsAlive,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  waitForExecutorRuntimeEvidence,
  withTimeout,
} from './shared.mjs'

import { captureVerificationScreenshot, waitForWorkbenchDebugState } from './workspace-flows.mjs'

async function verifyReconnectRecovery({ composerSelector, control, createSettlementGate }) {
  control.setScenario('reconnect')
  await sendPromptUntilScenarioRequest(control, composerSelector, RECONNECT_PROMPT, 'reconnect')
  await withTimeout(
    control.awaitReconnectResponseStarted(),
    DEFAULT_STEP_TIMEOUT_MS,
    'The reconnect response stream did not start'
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="thinking-indicator"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await captureVerificationScreenshot(
    control,
    'reconnect-01-streaming.png',
    ACTIVE_WORKBENCH_SELECTOR
  )

  control.disconnectReconnectResponse()
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="processing-summary-header"]`,
    { text: '正在重新连接…', timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="runtime-reconnecting-status"]`,
    { text: '正在重新连接…', timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await captureVerificationScreenshot(
    control,
    'reconnect-02-reconnecting.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
  const reconnectingSnapshot = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body')
  )
  const reconnectingAddress = reconnectingSnapshot.workbench?.currentRuntimeTask
  const reconnectingTaskId = reconnectingAddress?.taskId
  assert.ok(reconnectingTaskId, 'The reconnecting task did not expose its runtime task ID')

  const readyCountBeforeReload = control.readyCount
  await control.command('reloadMainWindow', 'body')
  await withTimeout(
    control.awaitReadyAfter(readyCountBeforeReload),
    WORKBENCH_READY_TIMEOUT_MS,
    'The reloaded Wework WebView did not reconnect during response recovery'
  )
  await control.command('waitFor', ACTIVE_WORKBENCH_SELECTOR, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    stableMs: 300,
  })

  await withTimeout(
    control.awaitScenarioRequestCount('reconnect', 2),
    DEFAULT_STEP_TIMEOUT_MS,
    'Codex did not retry the disconnected response stream'
  )
  await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.taskId === reconnectingTaskId &&
      snapshot.pane?.transcript?.loading === false,
    'Reloading did not restore the reconnecting conversation before response recovery',
    WORKBENCH_READY_TIMEOUT_MS
  )
  if (createSettlementGate) {
    assert.ok(reconnectingAddress.deviceId, 'The reconnecting task did not expose its device ID')
    await verifyLostTerminalRecovery({
      control,
      workbenchSelector: ACTIVE_WORKBENCH_SELECTOR,
      taskId: reconnectingTaskId,
      deviceId: reconnectingAddress.deviceId,
      completionText: RECONNECT_COMPLETION_TEXT,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      releaseCompletion: () => control.releaseReconnectResponse(),
      settlementGate: createSettlementGate(reconnectingAddress.deviceId, reconnectingTaskId),
    })
  } else {
    control.releaseReconnectResponse()
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      { text: RECONNECT_COMPLETION_TEXT, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
  }
  const recoveredSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    recoveredSnapshot.testIds.includes('runtime-reconnecting-status'),
    false,
    'The reconnecting status remained after model output recovered'
  )
  await captureVerificationScreenshot(
    control,
    'reconnect-03-recovered.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
}

async function verifyModelProxyRestartRecovery({
  composerSelector,
  control,
  executorLogPath,
  restartDesktopApp,
  restartExecutor = restartDesktopApp,
  openConversation = () => control.command('click', '[data-testid="new-chat-button"]'),
  readExecutorProcessId = async timeoutMs =>
    (await waitForExecutorRuntimeEvidence(control, executorLogPath, timeoutMs)).processIds.at(-1),
  verifyTask,
}) {
  control.setScenario('model_proxy_restart')
  await openConversation()
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    MODEL_PROXY_RESTART_INITIAL_PROMPT,
    'model_proxy_restart'
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    { text: MODEL_PROXY_RESTART_INITIAL_COMPLETION_TEXT, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  const initialSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const taskId = initialSnapshot.workbench?.currentRuntimeTask?.taskId
  assert.ok(taskId, 'The model-proxy restart task did not expose its runtime task ID')
  await verifyTask?.(taskId)
  const executorProcessIdBeforeRestart = await readExecutorProcessId()
  assert.ok(executorProcessIdBeforeRestart, 'The original executor process ID was not recorded')
  const executorIdentityBeforeRestart = await collectWindowsProcessIdentity(
    executorProcessIdBeforeRestart
  )
  if (process.platform === 'win32') {
    assert.ok(
      executorIdentityBeforeRestart,
      'The original executor process identity was not recorded'
    )
  }

  await restartExecutor()

  const executorProcessIdAfterRestart = await readExecutorProcessId(WORKBENCH_READY_TIMEOUT_MS)
  assert.ok(executorProcessIdAfterRestart, 'The restarted executor process ID was not recorded')
  const executorIdentityAfterRestart = await collectWindowsProcessIdentity(
    executorProcessIdAfterRestart
  )
  if (process.platform === 'win32') {
    assert.ok(
      executorIdentityAfterRestart,
      'The restarted executor process identity was not recorded'
    )
  }
  assert.equal(
    process.platform === 'win32'
      ? processInstanceMatches(executorIdentityBeforeRestart, executorIdentityAfterRestart)
      : executorProcessIdAfterRestart === executorProcessIdBeforeRestart,
    false,
    'Restarting Wework reused the executor process with the old model proxy registry'
  )
  const originalIdentityAfterRestart = await collectWindowsProcessIdentity(
    executorProcessIdBeforeRestart
  )
  const originalExecutorIsAlive =
    process.platform === 'win32'
      ? processInstanceMatches(executorIdentityBeforeRestart, originalIdentityAfterRestart)
      : processIsAlive(executorProcessIdBeforeRestart)
  if (process.platform === 'win32' || originalExecutorIsAlive) {
    console.log('[desktop-e2e] executor restart process identities', {
      originalExecutorIsAlive,
      before: executorIdentityBeforeRestart,
      originalAfterRestart: originalIdentityAfterRestart,
      replacementAfterRestart: executorIdentityAfterRestart,
    })
  }
  assert.equal(
    originalExecutorIsAlive,
    false,
    'The original executor remained alive after Wework restarted'
  )
  const taskRowSelector = `[data-testid="runtime-local-task-row-${taskId}"]`
  await control.command('waitFor', taskRowSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', taskRowSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.taskId === taskId &&
      snapshot.pane?.transcript?.loading === false,
    'The restarted workbench did not restore the model-proxy conversation',
    WORKBENCH_READY_TIMEOUT_MS
  )
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await Promise.all([
    control.awaitNextScenarioRequest('model_proxy_restart', WORKBENCH_READY_TIMEOUT_MS),
    sendPromptWithButton(
      control,
      composerSelector,
      MODEL_PROXY_RESTART_FOLLOW_UP_PROMPT,
      WORKBENCH_READY_TIMEOUT_MS
    ),
  ])
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    { text: MODEL_PROXY_RESTART_FOLLOW_UP_COMPLETION_TEXT, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  assert.equal(
    control.scenarioRequests.get('model_proxy_restart')?.length,
    2,
    'The restarted conversation did not issue exactly one follow-up model request'
  )
  await verifyTask?.(taskId)
  const recoveredSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    recoveredSnapshot.testIds.includes('assistant-error-card'),
    false,
    'The restarted model-proxy conversation rendered an assistant error'
  )
  await captureVerificationScreenshot(
    control,
    'model-proxy-restart-01-recovered.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
}

async function verifyFollowUpSendRejectionNotice({ composerSelector, control }) {
  control.setScenario('send_rejection')
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    SEND_REJECTION_RUNNING_PROMPT,
    'send_rejection'
  )
  await control.command('waitFor', '[data-testid="pause-response-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(
    control,
    'send-rejection-01-running.png',
    ACTIVE_WORKBENCH_SELECTOR
  )

  const runningSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  assert.ok(
    runningSnapshot.workbench?.currentRuntimeTask,
    'The send-rejection task did not expose its runtime address'
  )
  await control.command('fill', composerSelector, { value: SEND_REJECTION_RETRY_PROMPT })
  await captureVerificationScreenshot(
    control,
    'send-rejection-02-retry-ready.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
  await control.command('dispatchRuntimeLifecycleEvent', 'body', {
    value: JSON.stringify({
      address: runningSnapshot.workbench.currentRuntimeTask,
      type: 'turn_settled',
    }),
    target: composerSelector,
    key: 'Enter',
  })
  await control.command('waitFor', '[data-testid="conversation-queue-panel"]', {
    text: SEND_REJECTION_RETRY_PROMPT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    stableMs: 300,
  })
  const queuedSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    queuedSnapshot.testIds.includes('chat-input-error'),
    false,
    'The stale busy rejection surfaced as an error instead of queueing the follow-up'
  )
  assert.equal(
    await control.command('getValue', composerSelector),
    '',
    'The queued follow-up remained in the composer'
  )
  const userMessages = await control.command(
    'getText',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  )
  assert.equal(
    userMessages.includes(SEND_REJECTION_RETRY_PROMPT),
    false,
    'The rejected follow-up remained in the conversation'
  )
  await captureVerificationScreenshot(
    control,
    'send-rejection-03-queued.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
  assert.equal(
    control.scenarioRequests.get('send_rejection')?.length,
    1,
    'The rejected follow-up unexpectedly reached the model service'
  )

  control.releaseSendRejectionResponse()
  await withTimeout(
    control.awaitScenarioRequestCount('send_rejection', 2),
    DEFAULT_STEP_TIMEOUT_MS,
    'The queued follow-up was not sent after the active turn settled'
  )
  await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
    text: SEND_REJECTION_RETRY_PROMPT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'The queued follow-up remained after it was sent'
  )
  await captureVerificationScreenshot(
    control,
    'send-rejection-04-recovered.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
}

async function verifyRateLimitRecovery({ composerSelector, control }) {
  const beforeRecoveryDebugSnapshot = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body')
  )
  const failedMessageCountBeforeRecovery = Number(
    beforeRecoveryDebugSnapshot.pane?.messageSummary?.byStatus?.failed ?? 0
  )
  control.setScenario('rate_limit')
  await sendPromptUntilScenarioRequest(control, composerSelector, RATE_LIMIT_PROMPT, 'rate_limit')
  await withTimeout(
    control.awaitScenarioRequestCount('rate_limit', 2),
    DEFAULT_STEP_TIMEOUT_MS,
    'The local model proxy did not retry the rate-limited request'
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    { text: RATE_LIMIT_COMPLETION_TEXT, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  const recoveredDebugSnapshot = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body')
  )
  assert.equal(
    Number(recoveredDebugSnapshot.pane?.messageSummary?.byStatus?.failed ?? 0),
    failedMessageCountBeforeRecovery,
    'The recovered rate-limit request appended a failed assistant message'
  )
  assert.equal(
    control.scenarioRequests.get('rate_limit')?.length,
    2,
    'The rate-limit recovery did not issue exactly one retry'
  )
  await captureVerificationScreenshot(
    control,
    'rate-limit-01-recovered.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
}

async function verifyModelServiceConnectionError({ composerSelector, control }) {
  const previousSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const previousMessageId = previousSnapshot.pane?.messageSummary?.lastMessage?.id
  control.setScenario('model_service_connection_error')
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    MODEL_SERVICE_CONNECTION_PROMPT,
    'model_service_connection_error'
  )
  // Codex exhausts native stream reconnects before publishing the terminal model error.
  const failedSnapshot = await waitForWorkbenchDebugState(
    control,
    snapshot => {
      const message = snapshot.pane?.messageSummary?.lastMessage
      return (
        message?.id !== previousMessageId &&
        message?.role === 'assistant' &&
        message?.status === 'failed'
      )
    },
    'The model-service connection request did not produce a new failed assistant message',
    MODEL_REQUEST_TIMEOUT_MS
  )
  const messageId = failedSnapshot.pane.messageSummary.lastMessage.id
  const turnId = failedSnapshot.workbench?.activeLifecycle?.turn?.latestId
  assert.equal(typeof turnId, 'string', 'The failed assistant lost its native turn identity')
  const messagePrefix = `runtime-view:${turnId}:`
  assert.ok(messageId.startsWith(messagePrefix), 'The error belongs to a different model turn')
  // Transcript hydration replaces the optimistic row id while preserving the native turn.
  const messageSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-message-id^=${JSON.stringify(messagePrefix)}]`
  const titleSelector = `${messageSelector} [data-testid="assistant-error-title"]`
  const descriptionSelector = `${messageSelector} [data-testid="assistant-error-description"]`
  await control.command('waitFor', titleSelector, {
    text: '无法连接模型服务',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', descriptionSelector, {
    text: '连接错误',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const description = await control.command('getText', descriptionSelector)
  assert.ok(
    description.includes('连接错误'),
    'The model-service failure did not identify the connection error'
  )
  assert.ok(
    description.includes('网络或 VPN'),
    'The model-service failure did not provide an actionable network or VPN recovery step'
  )
  assert.equal(
    description.includes(MODEL_SERVICE_CONNECTION_ENDPOINT),
    false,
    'The model-service endpoint leaked into the connection recovery guidance'
  )
  const detailsToggleSelector = `${messageSelector} [data-testid="assistant-error-details-toggle"]`
  const detailsSelector = `${messageSelector} [data-testid="assistant-error-details"]`
  assert.equal(
    await control.command('getAttribute', detailsToggleSelector, { value: 'aria-expanded' }),
    'false',
    'The model-service error details were expanded by default'
  )
  const collapsedSnapshot = JSON.parse(await control.command('snapshot', messageSelector))
  assert.equal(collapsedSnapshot.testIds.includes('assistant-error-details'), false)
  await control.command('click', detailsToggleSelector)
  await control.command('waitFor', detailsSelector, {
    text: MODEL_SERVICE_CONNECTION_ERROR,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', detailsToggleSelector)
  await control.command('waitFor', `${detailsToggleSelector}[aria-expanded="false"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const recollapsedSnapshot = JSON.parse(await control.command('snapshot', messageSelector))
  assert.equal(recollapsedSnapshot.testIds.includes('assistant-error-details'), false)
}

async function verifyAnthropicEmptyResponseRecovery({
  composerSelector,
  control,
  newChatSelector = '[data-testid="new-chat-button"]',
}) {
  const anthropicModel = CLOUD_MODEL_CASES.find(model => model.protocol === 'anthropic')
  assert.ok(anthropicModel, 'The Anthropic cloud model fixture is missing')
  control.setScenario('anthropic_empty_response')
  await control.command('click', newChatSelector)
  await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask === null && snapshot.pane?.currentRuntimeTask === null,
    'The Anthropic recovery scenario did not activate its new conversation'
  )
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  // A provisional default label is not an explicit protocol choice. Opening
  // the picker makes the shared helper select the cloud option and pin it.
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="model-selector-button"]`
  )
  await selectE2EModel(
    control,
    anthropicModel.optionIds,
    anthropicModel.labels,
    ACTIVE_WORKBENCH_SELECTOR
  )
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    ANTHROPIC_EMPTY_PROMPT,
    'anthropic_empty_response'
  )
  await withTimeout(
    control.awaitScenarioRequestCount('anthropic_empty_response', 2),
    DEFAULT_STEP_TIMEOUT_MS,
    'Codex did not retry the empty Anthropic response'
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    { text: ANTHROPIC_EMPTY_COMPLETION_TEXT, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  assert.equal(
    control.scenarioRequests.get('anthropic_empty_response')?.length,
    2,
    'The empty Anthropic response did not recover with exactly one retry'
  )
  const recoveredSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    recoveredSnapshot.testIds.includes('assistant-error-card'),
    false,
    'The recovered Anthropic response rendered an assistant error'
  )
  await captureVerificationScreenshot(
    control,
    'anthropic-empty-01-recovered.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
}

async function verifyConversationSendAndQueue({
  composerSelector,
  control,
  setPhase,
  rejectionPhase,
  queuePhase,
  verifySubmittedTask,
  queueOptions,
}) {
  setPhase(rejectionPhase)
  await verifyFollowUpSendRejectionNotice({ composerSelector, control })
  await verifySubmittedTask?.()
  setPhase(queuePhase)
  await verifyPausedQueueLifecycle({ composerSelector, control, ...queueOptions })
}

async function verifyConversationTurnRecovery({
  composerSelector,
  control,
  setPhase,
  phases,
  verifyRetry,
  readTask,
  targetName,
  prepareReconnectTask,
  createSettlementGate,
}) {
  const verifyContinuingTask = async (expected, step) => {
    const task = await readTask()
    assert.equal(
      task.taskId,
      expected.taskId,
      `The ${step} turn changed its ${targetName} conversation`
    )
  }
  setPhase(phases.retry)
  await verifyRetry(control, composerSelector)
  const retryTask = await readTask()
  setPhase(phases.rateLimit)
  await verifyRateLimitRecovery({ composerSelector, control })
  await verifyContinuingTask(retryTask, 'rate limit recovery')
  setPhase(phases.connectionFailure)
  await verifyModelServiceConnectionError({ composerSelector, control })
  await verifyContinuingTask(retryTask, 'model connection failure')
  const reconnectTask = (await prepareReconnectTask?.()) ?? retryTask
  setPhase(phases.reconnect)
  await verifyReconnectRecovery({ composerSelector, control, createSettlementGate })
  await verifyContinuingTask(reconnectTask, 'stream reconnect')
}

export {
  verifyConversationSendAndQueue,
  verifyConversationTurnRecovery,
  verifyReconnectRecovery,
  verifyFollowUpSendRejectionNotice,
  verifyRateLimitRecovery,
  verifyModelServiceConnectionError,
  verifyAnthropicEmptyResponseRecovery,
  verifyModelProxyRestartRecovery,
}
