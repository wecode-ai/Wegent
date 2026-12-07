import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createCloudProjectFixture,
  openCloudProjectConversation,
} from '../modules/cloud-checkpoint-flows.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from '../modules/response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  CLOUD_ONLY,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'

const BASE = 'WEWORK_SEQUENCE_EXISTING_CONTEXT'
const FIRST = 'WEWORK_SEQUENCE_FIRST_MESSAGE'
const GOAL = 'WEWORK_SEQUENCE_GOAL'
const LAST = 'WEWORK_SEQUENCE_LAST_MESSAGE'
const FOLLOW_UP = 'WEWORK_SEQUENCE_SINGLE_FOLLOW_UP'
const EDITED_FOLLOW_UP = `${FOLLOW_UP}_EDITED`
const UNSENT_DRAFT = 'Keep this unrelated composer draft.'
const SETTLED = 'Message sequence conversation is ready.'
const FIRST_ANSWER = 'The first queued message has finished.'
const INTERMEDIATE = 'The objective needs another turn.'
const GOAL_ANSWER = 'The queued Goal is complete.'
const LAST_ANSWER = 'The final queued message kept the original context.'
const FOLLOW_UP_ANSWER = 'The standalone message followed the sequence.'
const COMPLETE_GOAL = 'complete-queued-goal'
const NEW_FIRST = 'WEWORK_SEQUENCE_NEW_SESSION_GOAL'
const NEW_LAST = 'WEWORK_SEQUENCE_NEW_SESSION_LAST'
const NEW_GOAL_ANSWER = 'The first Goal in the new conversation is complete.'
const NEW_LAST_ANSWER = 'The new conversation executed its entire message group.'
const COMPLETE_NEW_GOAL = 'complete-new-conversation-goal'
const GROUP_TITLE = 'Sequential project check'

export function createDesktopScenario({ resultDir, workspacePath }) {
  let cloud
  let requestCount = 0
  let goalRequests = 0
  let releaseGoal
  let continuationReceived
  let lastSentBeforeGoal = false
  const continuation = new Promise(resolve => {
    continuationReceived = resolve
  })
  const goalMayFinish = new Promise(resolve => {
    releaseGoal = resolve
  })

  return {
    requiresCloudEnvironment: CLOUD_ONLY,
    requiresNativeCloudAuthorization: CLOUD_ONLY,

    setCloudEnvironment(environment) {
      cloud = environment
    },

    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = JSON.stringify(body.input)
      if (!input.includes(BASE) && !input.includes(NEW_FIRST)) return false

      let output
      if (input.includes(NEW_LAST)) {
        assert.ok(
          input.includes(NEW_GOAL_ANSWER),
          'A fresh session sent its tail before the first Goal completed'
        )
        output = [assistantMessage(NEW_LAST_ANSWER)]
      } else if (input.includes(NEW_FIRST)) {
        output =
          toolOutputText(body, COMPLETE_NEW_GOAL) != null
            ? [assistantMessage(NEW_GOAL_ANSWER)]
            : selectedToolCall(
                COMPLETE_NEW_GOAL,
                selectTool(body, 'update_goal', { status: 'complete' })
              )
      } else if (input.includes(FOLLOW_UP)) {
        assert.ok(input.includes(LAST_ANSWER), 'The standalone message overtook the group')
        assert.ok(input.includes(EDITED_FOLLOW_UP), 'The queued edit was not sent')
        output = [assistantMessage(FOLLOW_UP_ANSWER)]
      } else if (input.includes(LAST)) {
        lastSentBeforeGoal ||= !input.includes(GOAL_ANSWER)
        assert.ok(input.includes(FIRST_ANSWER), 'The final message lost the first turn context')
        assert.ok(input.includes(GOAL_ANSWER), 'The final message overtook the Goal')
        output = [assistantMessage(LAST_ANSWER)]
      } else if (input.includes(GOAL)) {
        if (toolOutputText(body, COMPLETE_GOAL) != null) {
          output = [assistantMessage(GOAL_ANSWER)]
        } else if (++goalRequests === 1) {
          output = [assistantMessage(INTERMEDIATE)]
        } else {
          continuationReceived()
          await Promise.race([
            goalMayFinish,
            new Promise(resolve => response.once('close', resolve)),
          ])
          if (response.destroyed) return true
          output = selectedToolCall(
            COMPLETE_GOAL,
            selectTool(body, 'update_goal', { status: 'complete' })
          )
        }
      } else {
        output = [assistantMessage(input.includes(FIRST) ? FIRST_ANSWER : SETTLED)]
      }
      const id = `message-sequence-${++requestCount}`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([responseCreated(id), ...output, responseCompleted(id)]))
      return true
    },

    async verify(control) {
      if (!CLOUD_ONLY) {
        const openConversation = async () => {
          await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
          await selectE2EModel(control)
        }
        const requestQueue = (action, payload) =>
          requestExecutor(control, `runtime.tasks.sequence.${action}`, payload, 6_000)
        const { deviceId } = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
        assert.ok(deviceId, 'The desktop did not expose its local Executor device')
        return verifySequence(control, openConversation, requestQueue, deviceId)
      }
      const { projectRowSelector } = await createCloudProjectFixture(control, workspacePath)
      let firstConversation = true
      const openConversation = async () => {
        if (firstConversation) {
          firstConversation = false
          return
        }
        await openCloudProjectConversation(control, projectRowSelector)
      }
      await withCloudRuntimeRequest(cloud, request =>
        verifySequence(
          control,
          openConversation,
          (action, payload) =>
            request(`runtime.tasks.sequence.${action}`, payload, CLOUD_DEVICE_ID),
          CLOUD_DEVICE_ID
        )
      )
    },
  }

  async function verifySequence(control, openConversation, requestQueue, deviceId) {
    await openConversation()
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: BASE })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
    )
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: SETTLED,
      timeoutMs: 10_000,
    })
    const idle = await waitForWorkbenchDebugState(
      control,
      snapshot => snapshot.workbench?.currentRuntimeTask && snapshot.pane?.status?.isBusy === false,
      'The existing conversation did not finish its setup turn'
    )
    const address = idle.workbench.currentRuntimeTask
    const assertDevice = value => assert.equal(value.deviceId, deviceId)
    assertDevice(address)
    const batch = {
      id: randomUUID(),
      steps: [
        { id: randomUUID(), mode: 'normal', content: FIRST },
        { id: randomUUID(), mode: 'goal', content: GOAL },
        { id: randomUUID(), mode: 'normal', content: LAST },
      ],
    }
    const append = () => requestQueue('append', { address, batch })
    const get = () => requestQueue('get', { address })
    const accepted = await append()
    assert.equal(accepted.accepted, true)
    assert.equal((await append()).accepted, true)
    let deadline
    let waitingStepIds
    try {
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: INTERMEDIATE,
        timeoutMs: 15_000,
      })
      await Promise.race([
        continuation,
        new Promise((_, reject) => {
          deadline = setTimeout(
            () =>
              reject(
                new Error('The Goal did not start its continuation after the intermediate turn')
              ),
            8_000
          )
        }),
      ])
      const waiting = await get()
      assert.equal(waiting.started, true)
      waitingStepIds = waiting.steps.map(step => step.id)
      assert.deepEqual(
        waitingStepIds,
        batch.steps.slice(1).map(step => step.id)
      )
      assert.equal(lastSentBeforeGoal, false)
      const panel = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="conversation-queue-panel"]`
      const goalRow = `[data-testid="conversation-queue-row-${batch.steps[1].id}"]`
      await control.command('waitFor', `${panel}:not(:has(${goalRow}))`, {
        text: LAST,
        timeoutMs: 10_000,
      })
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: FOLLOW_UP })
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
      )
      const merged = await waitForValue(
        get,
        snapshot => snapshot.steps.some(step => step.content === FOLLOW_UP),
        'The standalone message was not persisted behind the group while the Goal was running',
        6_000
      )
      assert.deepEqual(
        merged.steps.slice(0, -1).map(step => step.id),
        waitingStepIds
      )
      const followUpRow = `[data-testid="conversation-queue-row-${merged.steps.at(-1).id}"]`
      await control.command('waitFor', `${panel}:not(:has(${goalRow})) ${followUpRow}`, {
        text: FOLLOW_UP,
        timeoutMs: 10_000,
      })
      assert.equal(await control.command('getElementCount', panel, { visible: true }), '1')
      const followUpId = merged.steps.at(-1).id
      const openEdit = async () => {
        await control.command('clickWhenEnabled', `[data-testid="queue-more-button-${followUpId}"]`)
        await control.command('clickWhenEnabled', `[data-testid="queue-edit-button-${followUpId}"]`)
        await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { text: FOLLOW_UP })
      }
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: UNSENT_DRAFT })
      await openEdit()
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: 'Discard this edit.' })
      await control.command('clickWhenEnabled', '[data-testid="cancel-sequence-composer-edit"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { text: UNSENT_DRAFT })
      await openEdit()
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: EDITED_FOLLOW_UP })
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
      )
      await control.command('waitFor', followUpRow, { text: EDITED_FOLLOW_UP })
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { text: UNSENT_DRAFT })
    } finally {
      clearTimeout(deadline)
      releaseGoal()
    }
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: LAST_ANSWER,
      timeoutMs: 15_000,
    })
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: FOLLOW_UP_ANSWER,
      timeoutMs: 10_000,
    })
    await waitForWorkbenchDebugState(
      control,
      snapshot => snapshot.pane?.status?.isBusy === false,
      'The final queued message did not settle'
    )
    const complete = await waitForValue(
      get,
      snapshot => snapshot.steps.length === 0,
      'The executor did not commit the final message queue settlement',
      6_000
    )
    assert.equal(complete.stopReason, null)
    assert.deepEqual(complete.steps, [])
    assert.equal(lastSentBeforeGoal, false)
    await verifyListPrefillsSequence(control)
    const newTaskId = await verifyNewConversationWithQuickPhrase({
      control,
      openConversation,
      previousTask: address.taskId,
      requestQueue,
      assertDevice,
    })
    await writeFile(
      join(resultDir, 'message-sequence-evidence.json'),
      JSON.stringify(
        {
          deviceId,
          taskId: address.taskId,
          newTaskId,
          sequenceId: batch.id,
          submittedStepIds: batch.steps.map(step => step.id),
          waitingStepIds,
          remainingStepCount: complete.steps.length,
          stopReason: complete.stopReason,
          goalRequests,
          lastSentBeforeGoal,
        },
        null,
        2
      )
    )
  }
}

async function verifyListPrefillsSequence(control) {
  const listTag = CLOUD_ONLY ? 'ul' : 'ol'
  const draft = CLOUD_ONLY
    ? '- **Review** the input\n  - Record the result\n- Summarize the findings'
    : '3. **Review** the input\n   - Record the result\n4. Summarize the findings'
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '' })
  await control.command('pasteText', ACTIVE_COMPOSER_SELECTOR, { value: draft })
  await control.command('waitFor', `${ACTIVE_COMPOSER_SELECTOR} > ${listTag} > li:nth-child(2)`, {
    text: 'Summarize the findings',
  })
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="composer-message-sequence"]`
  )
  assert.equal(
    await control.command('getValueWhenReady', '[data-testid="sequence-content-1"]'),
    '**Review** the input\n\n- Record the result'
  )
  assert.equal(
    await control.command('getValueWhenReady', '[data-testid="sequence-content-2"]'),
    'Summarize the findings'
  )
  assert.equal(await control.command('getElementCount', '[data-testid^="sequence-content-"]'), '2')
  await control.command('clickWhenEnabled', '[data-testid="sequence-return"]')
  await control.command('waitFor', `${ACTIVE_COMPOSER_SELECTOR} > ${listTag} > li:nth-child(2)`, {
    text: 'Summarize the findings',
  })
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: UNSENT_DRAFT })
}

async function verifyNewConversationWithQuickPhrase({
  control,
  openConversation,
  previousTask,
  requestQueue,
  assertDevice,
}) {
  const composerAction = testId => `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="${testId}"]`
  await openConversation()
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: NEW_FIRST })
  await control.command('clickWhenEnabled', composerAction('composer-message-sequence'))
  await control.command('clickWhenEnabled', '[data-testid="sequence-mode-1"]')
  await control.command('clickWhenEnabled', '[data-testid="sequence-mode-1-option-goal"]')
  await control.command('clickWhenEnabled', '[data-testid="sequence-add"]')
  await control.command('fill', '[data-testid="sequence-content-2"]', { value: NEW_LAST })
  await control.command('clickWhenEnabled', '[data-testid="sequence-save"]')
  await control.command('fill', '[data-testid="sequence-dialog-input"]', { value: GROUP_TITLE })
  await control.command('clickWhenEnabled', '[data-testid="sequence-dialog-submit"]')
  await control.command('clickWhenEnabled', '[data-testid="sequence-submit"]')
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: NEW_LAST_ANSWER,
    timeoutMs: 20_000,
  })
  const created = await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.taskId &&
      snapshot.workbench.currentRuntimeTask.taskId !== previousTask &&
      snapshot.pane?.status?.isBusy === false,
    'The message group did not create and finish a separate conversation'
  )
  const address = created.workbench.currentRuntimeTask
  assertDevice(address)
  const getQueue = () => requestQueue('get', { address })
  await waitForValue(
    getQueue,
    snapshot => snapshot.steps.length === 0,
    'The first Goal and its follow-up did not settle in the new conversation',
    6_000
  )
  await control.command('clickWhenEnabled', composerAction('quick-phrase-button'))
  await control.command('fill', '[data-testid="quick-phrase-search-input"]', { value: GROUP_TITLE })
  await control.command(
    'clickWhenEnabled',
    '[data-testid="quick-phrase-menu"] [data-testid^="quick-phrase-option-"]'
  )
  await control.command('waitFor', '[data-testid="sequence-content-2"]', { timeoutMs: 6_000 })
  await control.command('waitFor', '[data-testid="sequence-mode-1"][data-value="goal"]', {
    timeoutMs: 6_000,
  })
  return address.taskId
}
