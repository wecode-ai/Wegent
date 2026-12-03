import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readCloudProjectTask } from './cloud-attachment-flow.mjs'
import {
  createCloudProjectFixture,
  openCloudProjectConversation,
} from './cloud-checkpoint-flows.mjs'
import { readSeededCloudPublicModel } from './cloud-model-recovery.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import { verifyPendingInteractionsTab } from './pending-interactions-tab.mjs'
import {
  assistantMessage,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
  streamingTextEvents,
} from './response-protocol.mjs'
import { ACTIVE_WORKBENCH_SELECTOR, fetchJson } from './shared.mjs'
import { waitForValue } from './wait.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'

const PROMPT = 'WEWORK_CLOUD_CONSECUTIVE_ASYNC_QUESTIONS'
const COMPLETE = 'WEWORK_CLOUD_CONSECUTIVE_ANSWERS_ACCEPTED'
const FIRST = 'Who should receive the cloud report?'
const SECOND = 'Which format should the cloud report use?'
const THIRD = 'When should the cloud report be delivered?'
const DRAFT = 'CLOUD_REPORT_STAFF'
const STREAM_DEBUG_KEY = 'wework:debug-runtime-chat-stream'
const FIRST_CALL = 'cloud-consecutive-audience'
const SECOND_CALL = 'cloud-consecutive-format-and-date'
const STOPPED_PROMPT = 'WEWORK_CLOUD_STOPPED_QUESTION_REPLY'
const STOPPED_QUESTION = 'Where should the new cloud agent run?'
const STOPPED_ANSWER = 'Create a cloud environment'
const STOPPED_COMPLETE = 'WEWORK_CLOUD_STOPPED_QUESTION_ANSWER_ACCEPTED'
const STOPPED_CALL = 'cloud-stopped-question'
const CARD = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="request-user-input-card"]`
const INPUT = `${CARD} [data-testid="request-user-input-custom-question_1"]`

function answerCompletionEvents(responseId, text) {
  // The answer starts a new native turn. Emit the message start and text
  // delta before the completed item so the renderer observes that turn.
  const stream = streamingTextEvents(responseId, text, 'final_answer')
  return [
    ...stream.start.slice(1),
    {
      type: 'response.output_text.delta',
      item_id: stream.itemId,
      output_index: 0,
      content_index: 0,
      delta: text,
      offset: 0,
    },
    ...stream.finish.slice(0, -1),
  ]
}

export function createCloudConsecutiveQuestions({ modelResponseTimeoutMs, uiTimeoutMs }) {
  const secondQuestions = Promise.withResolvers()
  const stoppedCompletion = Promise.withResolvers()
  let accepted = 0
  let stoppedContinuationStarted = false
  let stoppedAnswers = 0

  async function verifyStoppedQuestion(cloud, control, composerSelector, workspacePath) {
    await control.command('fill', composerSelector, { value: STOPPED_PROMPT })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
    )
    await control.command('waitFor', CARD, {
      text: STOPPED_QUESTION,
      visible: true,
      timeoutMs: modelResponseTimeoutMs,
    })
    await waitForWorkbenchDebugState(
      control,
      snapshot => stoppedContinuationStarted && snapshot.pane?.status?.isBusy === true,
      'The cloud question-producing turn must still be active before cancellation',
      uiTimeoutMs
    )
    const address = await readCloudProjectTask(control, cloud, workspacePath)
    await withCloudRuntimeRequest(cloud, async request => {
      const readTask = async () =>
        (await request('runtime.tasks.get', { address }, address.deviceId)).task
      const { threadId } = await readTask()
      assert.ok(threadId, 'The cloud question-producing turn must have an owning thread')
      await request('runtime.tasks.cancel', { taskId: address.taskId }, address.deviceId)
      await waitForWorkbenchDebugState(
        control,
        snapshot =>
          snapshot.pane?.status?.taskExecution?.status === 'cancelled' &&
          snapshot.pane.status.isBusy === false,
        'The cloud question-producing turn must stop before answering',
        uiTimeoutMs
      )
      await verifyPendingInteractionsTab(control, 1)
      await control.command('waitFor', CARD, { text: STOPPED_QUESTION, visible: true })
      const selectedAnswer = await control.command(
        'clickWhenEnabled',
        `${CARD} [data-testid="request-user-input-option-question_1-0"]`
      )
      assert.ok(
        selectedAnswer.includes(STOPPED_ANSWER),
        'The pending answer option was not selected'
      )
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        {
          text: STOPPED_COMPLETE,
          visible: true,
          timeoutMs: modelResponseTimeoutMs,
        }
      )
      await verifyPendingInteractionsTab(control, 0)
      await control.command('waitFor', CARD, { visible: false })
      const completed = await waitForValue(
        readTask,
        task => task?.status === 'done' && task,
        'The owning cloud task must complete after accepting the pending answer',
        uiTimeoutMs
      )
      assert.equal(completed.threadId, threadId)
      assert.equal(
        stoppedAnswers,
        1,
        'The stopped cloud conversation must receive exactly one answer'
      )
      assert.deepEqual(await readCloudProjectTask(control, cloud, workspacePath), address)
    })
  }

  return {
    async respond(body, responseId) {
      const answers = modelRequestTexts(body, 'user')
      if (answers.includes(STOPPED_PROMPT)) {
        if (answers.includes(STOPPED_ANSWER)) {
          stoppedAnswers += 1
          return answerCompletionEvents(responseId, STOPPED_COMPLETE)
        }
        if (!requestContainsToolOutput(body, STOPPED_CALL)) {
          return selectedToolCall(
            STOPPED_CALL,
            selectTool(body, 'request_user_input_async', {
              questions: [
                {
                  title: STOPPED_QUESTION,
                  options: [STOPPED_ANSWER, 'Use this computer'],
                },
              ],
            })
          )
        }
        stoppedContinuationStarted = true
        await stoppedCompletion.promise
        return [assistantMessage('The original cloud turn was stopped.')]
      }
      if (!answers.includes(PROMPT)) return
      if (!requestContainsToolOutput(body, FIRST_CALL)) {
        return selectedToolCall(
          FIRST_CALL,
          selectTool(body, 'request_user_input_async', { questions: [{ title: FIRST }] })
        )
      }
      if (!requestContainsToolOutput(body, SECOND_CALL)) {
        await secondQuestions.promise
        return selectedToolCall(
          SECOND_CALL,
          selectTool(body, 'request_user_input_async', {
            questions: [
              { title: SECOND, options: ['PDF', 'HTML'] },
              { title: THIRD, options: ['Today', 'Tomorrow'] },
            ],
          })
        )
      }
      if (!answers.includes(DRAFT)) return [assistantMessage('Waiting for cloud report answers.')]
      const answer = [DRAFT, 'PDF', 'Tomorrow'].join('\n')
      assert.ok(
        answers.includes(answer) || answers.includes(answer.replaceAll('\n', '\\n')),
        'All answers must reach the cloud model request in display order'
      )
      accepted += 1
      return answerCompletionEvents(responseId, COMPLETE)
    },
    async verify(cloud, control) {
      const workspacePath = join(cloud.runtimeWorkspaceRoot, 'consecutive-questions')
      await mkdir(workspacePath, { recursive: true })
      const model = await readSeededCloudPublicModel(path =>
        fetchJson(cloud.backendUrl + path, {
          headers: { Authorization: 'Bearer ' + cloud.authToken },
        })
      )
      const modelLabel = model.displayName || model.modelId || model.name
      const { composerSelector, projectRowSelector } = await createCloudProjectFixture(
        control,
        workspacePath,
        model.name,
        modelLabel
      )
      await control.command('setLocalStorageItem', 'body', {
        value: JSON.stringify({ key: STREAM_DEBUG_KEY, value: '1' }),
      })
      try {
        await control.command('fill', composerSelector, { value: PROMPT })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('waitFor', CARD, {
          text: FIRST,
          visible: true,
          timeoutMs: modelResponseTimeoutMs,
        })
        const address = await readCloudProjectTask(control, cloud, workspacePath)
        await control.command('fill', INPUT, { value: DRAFT })
        assert.equal(await control.command('getValue', INPUT), DRAFT)
        secondQuestions.resolve()
        await control.command('waitFor', CARD, {
          text: THIRD,
          visible: true,
          timeoutMs: modelResponseTimeoutMs,
        })
        const text = await control.command('getText', CARD)
        assert.ok(
          text.includes(SECOND) &&
            text.indexOf(FIRST) < text.indexOf(SECOND) &&
            text.indexOf(SECOND) < text.indexOf(THIRD),
          'The cloud questions must remain visible in arrival order'
        )
        assert.equal(await control.command('getValue', INPUT), DRAFT)
        await verifyPendingInteractionsTab(control, 2)
        await waitForWorkbenchDebugState(
          control,
          snapshot => snapshot.pane?.status?.isBusy === false,
          'The cloud question-producing turn must finish before submitting its answers',
          modelResponseTimeoutMs
        )
        const thirdTestId = await control.command(
          'getAttribute',
          `${CARD} [data-testid^="request-user-input-question-"]`,
          { text: THIRD, value: 'data-testid' }
        )
        const thirdId = thirdTestId.slice('request-user-input-question-'.length)
        await control.command(
          'click',
          `${CARD} [data-testid=${JSON.stringify(`request-user-input-option-${thirdId}-1`)}]`
        )
        await control.command(
          'clickWhenEnabled',
          `${CARD} [data-testid="request-user-input-submit-button"]`,
          { timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          {
            text: COMPLETE,
            visible: true,
            timeoutMs: modelResponseTimeoutMs,
          }
        )
        await verifyPendingInteractionsTab(control, 0)
        await control.command('waitFor', CARD, { visible: false, timeoutMs: uiTimeoutMs })
        assert.equal((await cloud.waitForRuntimeTask(address)).status, 'done')
        assert.equal(accepted, 1, 'The combined answer must reach the model once')
        assert.deepEqual(await readCloudProjectTask(control, cloud, workspacePath), address)
        await openCloudProjectConversation(control, projectRowSelector, model.name, modelLabel)
        await verifyStoppedQuestion(cloud, control, composerSelector, workspacePath)
      } finally {
        secondQuestions.resolve()
        stoppedCompletion.resolve()
        await control
          .command('removeLocalStorageItem', 'body', { value: STREAM_DEBUG_KEY })
          .catch(error => console.warn('Could not reset cloud question stream diagnostics', error))
      }
    },
  }
}
