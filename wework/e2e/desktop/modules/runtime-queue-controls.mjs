import assert from 'node:assert/strict'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'
import { waitForValue } from './wait.mjs'

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'

export const CONVERSATION_QUEUE_PROMPTS = {
  backgroundFirst: 'QUEUE_BACKGROUND_FIRST_WEWORK_DESKTOP_E2E',
  backgroundSecond: 'QUEUE_BACKGROUND_SECOND_WEWORK_DESKTOP_E2E',
  backgroundThird: 'QUEUE_BACKGROUND_THIRD_WEWORK_DESKTOP_E2E',
  resumeInitial: 'QUEUE_RESUME_INITIAL_WEWORK_DESKTOP_E2E',
  resumeInput: 'QUEUE_RESUME_INPUT_WEWORK_DESKTOP_E2E',
  resumeFirst: 'QUEUE_RESUME_FIRST_WEWORK_DESKTOP_E2E',
  resumeSecond: 'QUEUE_RESUME_SECOND_WEWORK_DESKTOP_E2E',
  resumeThird: 'QUEUE_RESUME_THIRD_WEWORK_DESKTOP_E2E',
}

export async function assertQueuePosition(
  control,
  selector,
  expected,
  visible,
  message,
  timeoutMs
) {
  // Observe the expected position before a later sidebar render can replace it.
  const text = await control.command('waitFor', selector, {
    ...(visible ? { visible: true } : {}),
    text: expected,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
  const positions = text.split('\n').filter(Boolean)
  assert.ok(positions.length > 0, message ?? `No queue position found for ${selector}`)
  assert.ok(
    positions.includes(expected),
    message ?? `Expected a queue position of ${expected}, received ${text}`
  )
}

export async function verifyRuntimeQueuePriority({
  control,
  waiting,
  priority,
  selectorPrefix = '',
  visible,
  timeoutMs,
  positionTimeoutMs,
  queueAction = 'clickWhenEnabled',
  verifyInitialPositions,
  verifyReorderedPositions,
  observeForceStart,
}) {
  const button = (action, taskId) =>
    `${selectorPrefix}[data-testid="runtime-local-task-${action}-${taskId}"]`
  const position = (task, expected, message) =>
    assertQueuePosition(
      control,
      button('queue-position', task.taskId),
      expected,
      visible,
      message,
      positionTimeoutMs
    )
  await position(waiting, '1')
  await position(priority, '2')
  await verifyInitialPositions?.(position)

  await control.command('hover', `${selectorPrefix}[data-testid="${priority.rowTestId}"]`)
  await control.command(queueAction, button('queue-up', priority.taskId), { visible })
  await position(priority, '1')
  await position(waiting, '2')
  await verifyReorderedPositions?.(position)

  await control.command('hover', `${selectorPrefix}[data-testid="${priority.rowTestId}"]`)
  await control.command(queueAction, button('force-start', priority.taskId), { visible })
  await observeForceStart()
  await control.command('waitFor', button('running', priority.taskId), { timeoutMs })
}

export async function verifyQueueStaysBlockedAtCapacity({
  readCapacity,
  readModelCount,
  expectedModelCount,
  remainingTaskId,
  timeoutMs,
}) {
  await waitForValue(
    readCapacity,
    ({ active, limit, active_task_ids, queued }) =>
      limit === 1 && active === 1 && active_task_ids.includes(remainingTaskId) && queued > 0,
    'The scheduler did not settle at capacity one with the expected running and queued tasks',
    timeoutMs
  )
  assert.equal(
    readModelCount(),
    expectedModelCount,
    'A queued task reached the model while capacity remained full'
  )
}

export async function verifyQueuedWorktreeStartsWhenSlotOpens({
  releaseRunningTask,
  waitForQueuedModelRequest,
  worktreeExists,
}) {
  releaseRunningTask()
  await waitForQueuedModelRequest()
  assert.equal(
    await worktreeExists(),
    true,
    'The queued worktree was not created after the task acquired a concurrency slot'
  )
}

export async function verifyCapacityBlockedQueueActions({
  control,
  submit,
  cancelPrompt,
  forcePrompt,
  timeoutMs,
  queueAction = 'clickWhenEnabled',
  beforeCancel,
  verifyCancelled,
  beforeForce,
  verifyStarted,
}) {
  const queue = '[data-testid="conversation-queue-panel"]'
  const enqueue = async prompt => {
    await submit(prompt)
    await control.command('waitFor', queue, { text: prompt, timeoutMs })
  }
  await enqueue(cancelPrompt)
  await beforeCancel?.()
  const queuedFollowUpMessages = await control.command(
    'getText',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
  )
  assert.equal(
    queuedFollowUpMessages.includes(cancelPrompt),
    false,
    'The queued follow-up was rendered as an already-sent conversation message'
  )
  await control.command(queueAction, '[data-testid^="queue-cancel-button-"]')
  await verifyCancelled(queue)
  await enqueue(forcePrompt)
  await beforeForce?.()
  await control.command(queueAction, '[data-testid^="queue-force-start-button-"]')
  await verifyStarted(queue)
}

function sse(events) {
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function responseCreated(id) {
  return { type: 'response.created', response: { id } }
}

function assistantMessage(id, text) {
  return {
    type: 'response.output_item.done',
    item: {
      id: `${id}-message`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  }
}

function responseCompleted(id) {
  return {
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 0,
        input_tokens_details: null,
        output_tokens: 0,
        output_tokens_details: null,
        total_tokens: 0,
      },
    },
  }
}

export function createHeldQueueModel(prompts) {
  const requests = []
  const cancelledRequests = []
  const releases = new Map()

  const releaseFor = prompt =>
    new Promise(resolve => {
      releases.set(prompt, resolve)
    })

  const releasePromises = new Map(
    Object.values(prompts).map(prompt => [prompt, releaseFor(prompt)])
  )

  return {
    requests,
    cancelledRequests,
    releases,
    async respond(request, response, body) {
      const requestText = JSON.stringify(body)
      const prompt = Object.values(prompts)
        .map(candidate => ({ candidate, index: requestText.lastIndexOf(candidate) }))
        .filter(match => match.index >= 0)
        .sort((left, right) => right.index - left.index)[0]?.candidate
      if (!prompt) {
        const responseId = `wework-runtime-queue-auxiliary-${Date.now()}`
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(sse([responseCreated(responseId), responseCompleted(responseId)]))
        return true
      }

      requests.push(prompt)
      let cancelled = false
      const recordCancellation = () => {
        if (cancelled || response.writableEnded) return
        cancelled = true
        cancelledRequests.push(prompt)
        releases.get(prompt)()
      }
      request.once('aborted', recordCancellation)
      response.once('close', recordCancellation)
      const responseId = `wework-runtime-queue-${requests.length}`
      response.writeHead(200, {
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream; charset=utf-8',
      })
      response.flushHeaders()
      response.write(sse([responseCreated(responseId)]))
      try {
        await releasePromises.get(prompt)
        if (!cancelled && !request.aborted && !response.destroyed) {
          response.end(
            sse([assistantMessage(responseId, `${prompt}_COMPLETE`), responseCompleted(responseId)])
          )
        }
      } finally {
        request.off('aborted', recordCancellation)
        response.off('close', recordCancellation)
      }
      return true
    },
  }
}

export async function waitForRequestCount(
  requests,
  count,
  timeoutMs,
  description = 'model requests'
) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (requests.length >= count) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${count} runtime queue ${description}`)
}

async function enqueueFollowUps(control, composerSelector, prompts, timeoutMs) {
  for (const prompt of prompts) {
    await control.command('fill', composerSelector, { value: prompt })
    await control.command('press', composerSelector, { key: 'Enter' })
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="conversation-queue-panel"]`,
      { text: prompt, timeoutMs }
    )
  }
  const rowIds = await queueRowIds(control)
  assert.equal(rowIds.length, prompts.length, 'Not all follow-ups were retained in the queue')
  return rowIds
}

async function queueRowIds(control) {
  const snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  return snapshot.testIds.filter(testId => testId.startsWith('conversation-queue-row-'))
}

async function assertRestoredFollowUps(control, prompts, timeoutMs) {
  const previewSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-preview"]`
  for (const prompt of prompts) {
    await control.command('waitFor', previewSelector, { text: prompt, timeoutMs })
    const turnIndex = await control.command('getAttribute', previewSelector, {
      text: prompt,
      value: 'data-turn-index',
    })
    assert.match(turnIndex, /^\d+$/, `No navigation marker for the follow-up: ${prompt}`)
    await control.command(
      'click',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-turn-navigation-marker"][data-turn-index="${turnIndex}"]`
    )
    await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
      text: prompt,
      stableMs: 500,
      timeoutMs,
    })
    const messages = await control.command(
      'getText',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
    )
    assert.equal(
      messages.split(prompt).length - 1,
      1,
      `The follow-up was missing or duplicated after task restoration: ${prompt}`
    )
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      { text: `${prompt}_COMPLETE`, timeoutMs }
    )
  }
}

export async function verifyBackgroundConversationQueues({
  control,
  composerSelector,
  source,
  other,
  sourcePrompt,
  expectedRequestsBeforeDrain,
  activateTask,
  activateTaskAfterReload = activateTask,
  waitForCompletedTask,
  captureScreenshot,
  requests,
  cancelledRequests,
  releases,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  await activateTask(source)
  const backgroundTaskSnapshot = await waitForWorkbenchDebugState(
    control,
    snapshot => snapshot.workbench?.currentRuntimeTask?.taskId === source.taskId,
    'The background queue source task did not become active',
    uiTimeoutMs
  )
  const backgroundTask = backgroundTaskSnapshot.workbench.currentRuntimeTask
  const backgroundPaneSelector = `[data-workbench-pane-host="runtime:${backgroundTask.deviceId}:${source.taskId}"]`
  await control.command('waitFor', backgroundPaneSelector, { timeoutMs: uiTimeoutMs })
  const backgroundPrompts = [
    CONVERSATION_QUEUE_PROMPTS.backgroundFirst,
    CONVERSATION_QUEUE_PROMPTS.backgroundSecond,
    CONVERSATION_QUEUE_PROMPTS.backgroundThird,
  ]
  await enqueueFollowUps(control, composerSelector, backgroundPrompts, uiTimeoutMs)
  const requestsBeforeBackgroundDrain = [...requests]
  assert.equal(
    requestsBeforeBackgroundDrain.length,
    expectedRequestsBeforeDrain,
    'A queued follow-up reached the model while its source task was still running'
  )
  await captureScreenshot(control, 'runtime-queue-background-01-three-follow-ups.png', 'body')

  await activateTask(other)
  await waitForWorkbenchDebugState(
    control,
    snapshot => snapshot.workbench?.currentRuntimeTask?.taskId === other.taskId,
    'The other task did not become active before draining the background queue',
    uiTimeoutMs
  )
  assert.equal(
    Number(await control.command('getElementCount', backgroundPaneSelector)),
    0,
    'The source conversation remained mounted after switching tasks'
  )
  const otherTaskSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    otherTaskSnapshot.testIds.includes('conversation-queue-panel'),
    false,
    'The background task queue leaked into the other conversation'
  )

  // Complete the source turn only after its conversation has unmounted.
  assert.deepEqual(
    requests,
    requestsBeforeBackgroundDrain,
    'The background queue dispatched before its source response was released'
  )
  releases.get(sourcePrompt)()
  for (const [index, prompt] of backgroundPrompts.entries()) {
    await waitForRequestCount(
      requests,
      requestsBeforeBackgroundDrain.length + index + 1,
      modelResponseTimeoutMs,
      `model requests through ${prompt}`
    )
    assert.deepEqual(
      requests,
      [...requestsBeforeBackgroundDrain, ...backgroundPrompts.slice(0, index + 1)],
      'The unmounted task did not send queued messages exactly once in submission order'
    )
    releases.get(prompt)?.()
  }
  const originalThread = await waitForCompletedTask(source.taskId)
  const afterDrainSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  assert.equal(
    afterDrainSnapshot.workbench?.currentRuntimeTask?.taskId,
    other.taskId,
    'Draining the background queue changed the active conversation'
  )
  await captureScreenshot(control, 'runtime-queue-background-02-drained-while-away.png', 'body')

  await activateTask(source)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: `${CONVERSATION_QUEUE_PROMPTS.backgroundThird}_COMPLETE`,
      stableMs: 500,
      timeoutMs: uiTimeoutMs,
    }
  )
  const restoredSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    restoredSnapshot.testIds.includes('conversation-queue-panel'),
    false,
    'Returning to the completed background task restored an already-drained queue'
  )
  await assertRestoredFollowUps(control, backgroundPrompts, uiTimeoutMs)
  assert.deepEqual(
    requests,
    [...requestsBeforeBackgroundDrain, ...backgroundPrompts],
    'Returning to the source task sent a queued message again'
  )
  await captureScreenshot(
    control,
    'runtime-queue-background-03-restored-without-duplicates.png',
    'body'
  )

  const requestsBeforeResume = [...requests]
  await control.command('fill', composerSelector, {
    value: CONVERSATION_QUEUE_PROMPTS.resumeInitial,
  })
  await control.command('press', composerSelector, { key: 'Enter' })
  await waitForRequestCount(requests, requestsBeforeResume.length + 1, uiTimeoutMs)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`,
    { timeoutMs: uiTimeoutMs }
  )
  const resumePrompts = [
    CONVERSATION_QUEUE_PROMPTS.resumeFirst,
    CONVERSATION_QUEUE_PROMPTS.resumeSecond,
    CONVERSATION_QUEUE_PROMPTS.resumeThird,
  ]
  const preservedRowIds = await enqueueFollowUps(
    control,
    composerSelector,
    resumePrompts,
    uiTimeoutMs
  )
  const requestsBeforeResumeInput = [
    ...requestsBeforeResume,
    CONVERSATION_QUEUE_PROMPTS.resumeInitial,
  ]
  assert.deepEqual(
    requests,
    requestsBeforeResumeInput,
    'The follow-ups reached the model before the source turn was stopped'
  )
  await control.command(
    'click',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`
  )
  await waitForRequestCount(cancelledRequests, 1, uiTimeoutMs, 'cancelled model requests')
  assert.deepEqual(cancelledRequests, [CONVERSATION_QUEUE_PROMPTS.resumeInitial])
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="resume-queue-button"]`,
    { timeoutMs: uiTimeoutMs }
  )
  assert.equal(
    await waitForCompletedTask(source.taskId),
    originalThread,
    'Pausing queued replies switched native threads'
  )
  assert.deepEqual(await queueRowIds(control), preservedRowIds, 'Stopping lost queued messages')
  assert.deepEqual(requests, requestsBeforeResumeInput, 'Stopping dispatched a queued message')
  await captureScreenshot(control, 'runtime-queue-resume-01-paused.png', 'body')

  // Only this window holds the unsent follow-ups, so a reload must bring them back unsent.
  const readyCount = control.readyCount
  await control.command('reloadMainWindow', 'body')
  await control.awaitReadyAfter(readyCount)
  await activateTaskAfterReload(source)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="resume-queue-button"]`,
    { timeoutMs: modelResponseTimeoutMs }
  )
  assert.deepEqual(
    await queueRowIds(control),
    preservedRowIds,
    'Reloading the window lost or reordered queued messages'
  )
  assert.deepEqual(
    requests,
    requestsBeforeResumeInput,
    'Reloading the window sent a queued message without the user'
  )
  await captureScreenshot(control, 'runtime-queue-resume-01b-reloaded.png', 'body')

  await control.command('fill', composerSelector, { value: CONVERSATION_QUEUE_PROMPTS.resumeInput })
  await control.command('press', composerSelector, { key: 'Enter' })
  await control.command('waitFor', '[data-testid="paused-queue-send-dialog"]', {
    timeoutMs: uiTimeoutMs,
  })
  assert.deepEqual(requests, requestsBeforeResumeInput, 'Opening the resume dialog sent input')
  await control.command('click', '[data-testid="paused-queue-send-preserve-button"]')
  await waitForRequestCount(requests, requestsBeforeResumeInput.length + 1, uiTimeoutMs)
  const requestsDuringResumeInput = [
    ...requestsBeforeResumeInput,
    CONVERSATION_QUEUE_PROMPTS.resumeInput,
  ]
  assert.deepEqual(
    requests,
    requestsDuringResumeInput,
    'The additional input did not start before the preserved queue'
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`,
    { timeoutMs: uiTimeoutMs }
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="resume-queue-button"]`,
    { timeoutMs: uiTimeoutMs }
  )
  assert.deepEqual(
    await queueRowIds(control),
    preservedRowIds,
    'Keeping the queue replaced or removed its original messages'
  )
  await activateTask(other)
  await waitForWorkbenchDebugState(
    control,
    snapshot => snapshot.workbench?.currentRuntimeTask?.taskId === other.taskId,
    'The other task did not become active during the additional-input turn',
    uiTimeoutMs
  )
  assert.equal(
    Number(await control.command('getElementCount', backgroundPaneSelector)),
    0,
    'The paused queue source remained mounted after switching tasks'
  )
  assert.deepEqual(await queueRowIds(control), [], 'The resumed queue leaked into the other task')
  assert.deepEqual(
    requests,
    requestsDuringResumeInput,
    'The preserved queue ran while the additional-input turn was still held'
  )
  await captureScreenshot(control, 'runtime-queue-resume-02-input-held-while-away.png', 'body')
  assert.deepEqual(
    requests,
    requestsDuringResumeInput,
    'The preserved queue dispatched before the additional-input response was released'
  )

  // Keep the manual turn held until the source pane is gone, then release one queued turn at a time.
  releases.get(CONVERSATION_QUEUE_PROMPTS.resumeInput)()
  for (const [index, prompt] of resumePrompts.entries()) {
    await waitForRequestCount(
      requests,
      requestsDuringResumeInput.length + index + 1,
      modelResponseTimeoutMs,
      `model requests through ${prompt}`
    )
    assert.deepEqual(
      requests,
      [...requestsDuringResumeInput, ...resumePrompts.slice(0, index + 1)],
      'The preserved queue did not resume exactly once in order after the manual turn ended'
    )
    releases.get(prompt)()
  }
  assert.equal(
    await waitForCompletedTask(source.taskId),
    originalThread,
    'Resuming queued replies switched native threads'
  )
  const resumedSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  assert.equal(
    resumedSnapshot.workbench?.currentRuntimeTask?.taskId,
    other.taskId,
    'Resuming the background queue changed the active task'
  )
  await captureScreenshot(control, 'runtime-queue-resume-03-drained-while-away.png', 'body')
  await activateTask(source)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: `${CONVERSATION_QUEUE_PROMPTS.resumeThird}_COMPLETE`,
      stableMs: 500,
      timeoutMs: uiTimeoutMs,
    }
  )
  const finalSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    finalSnapshot.testIds.includes('conversation-queue-panel'),
    false,
    'Returning restored a queue that had already resumed and drained'
  )
  await assertRestoredFollowUps(
    control,
    [CONVERSATION_QUEUE_PROMPTS.resumeInput, ...resumePrompts],
    uiTimeoutMs
  )
  assert.deepEqual(
    requests,
    [...requestsDuringResumeInput, ...resumePrompts],
    'Returning after resume dispatched the additional input or a queued message again'
  )
  assert.deepEqual(cancelledRequests, [CONVERSATION_QUEUE_PROMPTS.resumeInitial])
  await captureScreenshot(
    control,
    'runtime-queue-resume-04-restored-without-duplicates.png',
    'body'
  )
}
