import { setNativeCatalogOverride } from '../modules/model-catalog-recovery.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_MODEL_ID,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  functionCall,
  handleEmptyReplyPrediction,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectTool,
} from '../modules/response-protocol.mjs'
import { withTimeout } from '../modules/wait.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import {
  readPendingProjectCount,
  verifyPendingInteractionsTab,
} from '../modules/pending-interactions-tab.mjs'
import {
  answerWithNativeReplyStorageFailure,
  NATIVE_RECOVERY_TEXT,
  verifyNativeReplyRecoveryAfterReload,
} from '../modules/native-reply-recovery.mjs'
import { openInteractionDraftWindow } from '../modules/interaction-draft-windows.mjs'
import { waitForRestoredTranscript } from '../modules/transcript-restoration.mjs'

const PROMPT = 'WEWORK_CONSECUTIVE_ASYNC_QUESTIONS'
const COMPLETE = 'WEWORK_CONSECUTIVE_ANSWERS_ACCEPTED'
const FIRST = 'Which audience should receive the report?'
const SECOND = 'Which format should the report use?'
const THIRD = 'When should the report be delivered?'
const ANSWER = 'STAFF\nPDF\nTomorrow'
const CARD = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="request-user-input-card"]`
const INPUT = `${CARD} [data-testid="request-user-input-custom-question_1"]`

export function createDesktopScenario({
  workspacePath,
  resultDir,
  workbenchReadyTimeoutMs,
  electronUserDataDirectory,
  restartDesktopApp,
}) {
  let active = false
  const firstRequest = Promise.withResolvers()
  const { promise: firstReady, resolve: releaseFirst } = Promise.withResolvers()
  const { promise: secondReady, resolve: releaseSecond } = Promise.withResolvers()
  return {
    cleanup() {
      active = false
      releaseFirst()
      releaseSecond()
    },
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      if (!JSON.stringify(body).includes(PROMPT)) return false
      assert.ok(
        !JSON.stringify(body).includes(NATIVE_RECOVERY_TEXT),
        'A failed native reply was resent to the model'
      )
      const id = `consecutive-${Date.now()}`
      let events
      if (!requestContainsToolOutput(body, 'consecutive-first')) {
        firstRequest.resolve()
        await firstReady
        const tool = selectTool(body, 'request_user_input_async', {
          questions: [{ title: FIRST }],
        })
        events = selectedToolCall('consecutive-first', tool)
      } else if (!requestContainsToolOutput(body, 'consecutive-second')) {
        await secondReady
        const tool = selectTool(body, 'request_user_input_async', {
          questions: [
            { title: SECOND, options: ['PDF', 'HTML'] },
            { title: THIRD, options: ['Today', 'Tomorrow'] },
          ],
        })
        events = selectedToolCall('consecutive-second', tool)
      } else {
        const input = body.input ?? body.messages ?? []
        const answered = input.some(
          message => message.role === 'user' && JSON.stringify(message).includes('STAFF')
        )
        if (answered)
          assert.ok(
            JSON.stringify(input).includes(ANSWER.replaceAll('\n', '\\n')),
            'All three answers must reach the real Codex model request in order'
          )
        events = [assistantMessage(answered ? COMPLETE : 'Waiting for all three answers.')]
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control, cloudProject) {
      active = true
      await setNativeCatalogOverride(
        control,
        DEFAULT_MODEL_ID,
        {
          experimental_supported_tools: ['request_user_input_async'],
        },
        workbenchReadyTimeoutMs,
        cloudProject?.rpc
      )
      const open =
        cloudProject?.open ?? (() => control.command('click', '[data-testid="new-chat-button"]'))
      if (cloudProject) {
        await open()
      } else {
        await control.command('waitFor', '[data-testid="new-chat-button"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        await open()
        const workspace = join(workspacePath, 'consecutive-questions')
        await mkdir(workspace, { recursive: true })
        await createSingleRootLocalProject(control, workspace, 'Consecutive questions')
      }
      await selectE2EModel(control)
      const projectCount = await readPendingProjectCount(control)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PROMPT })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]:not(:disabled)`
      )
      try {
        await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
        const firstTask = await waitForWorkbenchDebugState(
          control,
          snapshot => snapshot.workbench?.currentRuntimeTask?.taskId,
          'The first question must belong to a real runtime task',
          workbenchReadyTimeoutMs
        )
        const address = firstTask.workbench.currentRuntimeTask
        const firstTaskId = address.taskId
        if (cloudProject) {
          assert.equal(address.deviceId, cloudProject.deviceId)
          // The renderer publishes an optimistic address before runtime.tasks.create finishes.
          await withTimeout(
            firstRequest.promise,
            workbenchReadyTimeoutMs,
            'Cloud task did not reach the first question request'
          )
          const { task } = await cloudProject.rpc('runtime.tasks.get', { address })
          assert.equal(task?.taskId, firstTaskId, 'Cloud Executor did not own the question task')
        }
        // A question already visible in the focused pane intentionally creates no notice.
        await open()
        await waitForWorkbenchDebugState(
          control,
          snapshot => snapshot.workbench?.currentRuntimeTask === null,
          'The question-producing task must be offscreen before its response is released',
          workbenchReadyTimeoutMs
        )
        await control.command('focusMainWindow', 'body')
        const focus = JSON.parse(await control.command('getWindowFocusSnapshot', 'body'))
        assert.equal(
          focus.mainFocused,
          true,
          'The offscreen question must target a focused main window'
        )
        releaseFirst()
        await control.command('waitFor', '[data-testid="runtime-interaction-notice"]', {
          visible: true,
        })
        await control.command(
          'clickWhenEnabled',
          `[data-testid="runtime-local-task-row-${firstTaskId}"]`
        )
        await control.command('waitFor', CARD, { text: FIRST, visible: true })
        await control.command('waitFor', '[data-testid="runtime-interaction-notice"]', {
          visible: true,
        })
        const draftWindow = await openInteractionDraftWindow({
          control,
          electronUserDataDirectory,
          question: FIRST,
        })
        try {
          await control.command('focus', INPUT)
          await control.command('fill', INPUT, { value: 'STAFF' })
          const readQuestions = async () => {
            const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
            const task = snapshot.pane.currentRuntimeTask
            const messages = JSON.parse(
              await control.command('getRuntimeConversationMessages', 'body', {
                value: JSON.stringify({ deviceId: task.deviceId, taskId: task.taskId }),
              })
            )
            return {
              input: await control.command('getValue', INPUT),
              inputText: await control.command('getText', INPUT),
              editable: await control.command('getAttribute', INPUT, { value: 'contenteditable' }),
              mountId: await control.command(
                'getAttribute',
                `${CARD} [data-testid="request-user-input-question-question_1"]`,
                { value: 'id' }
              ),
              questions: messages.flatMap(message =>
                (message.blocks ?? []).flatMap(block =>
                  block.renderPayload?.kind === 'request_user_input' ? [block.renderPayload] : []
                )
              ),
            }
          }
          const firstState = await readQuestions()
          await writeFile(
            join(resultDir, 'consecutive-question-first-draft.json'),
            JSON.stringify(firstState, null, 2)
          )
          assert.equal(
            firstState.input,
            'STAFF',
            'Establish the first draft before releasing further questions'
          )
          assert.equal(
            firstState.editable,
            'true',
            'Question answers must use the shared rich editor'
          )
          assert.equal(firstState.inputText, 'STAFF', 'The first draft must be visibly rendered')
          await draftWindow.verifyMerge()
          releaseSecond()
          await control.command('waitFor', CARD, { text: THIRD, visible: true })
          await writeFile(
            join(resultDir, 'consecutive-question-identities.json'),
            JSON.stringify(
              {
                first: firstState,
                afterArrival: await readQuestions(),
              },
              null,
              2
            )
          )
          assert.equal(
            await control.command('getValue', INPUT),
            'STAFF',
            'New questions must preserve the first draft'
          )
        } finally {
          await draftWindow.close()
        }
        const text = await control.command('getText', CARD)
        assert.ok(
          text.indexOf(FIRST) < text.indexOf(SECOND) && text.indexOf(SECOND) < text.indexOf(THIRD)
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
        // Two async requests contain three questions; draft selection does not settle either.
        await verifyPendingInteractionsTab(control, 2)
        await waitForWorkbenchDebugState(
          control,
          snapshot => snapshot.pane?.status?.isBusy === false,
          'The native reply fixture requires a completed question-producing turn'
        )
        const recovery = await answerWithNativeReplyStorageFailure(control, {
          electronUserDataDirectory,
          remoteDeviceId: cloudProject?.deviceId,
          taskAnswerText: ANSWER,
          question: FIRST,
          submit: () =>
            control.command('click', `${CARD} [data-testid="request-user-input-submit-button"]`),
          waitForTaskAnswer: () =>
            control.command(
              'waitFor',
              `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="user-message-question-reply"]`,
              { text: THIRD, visible: true }
            ),
        })
        await verifyPendingInteractionsTab(control, 0)
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          { text: COMPLETE, visible: true }
        )
        const settled = await waitForWorkbenchDebugState(
          control,
          snapshot => snapshot.pane?.status?.isBusy === false,
          'The combined answer must complete the turn'
        )
        const taskId = settled.workbench?.currentRuntimeTask?.taskId
        assert.ok(taskId, 'The answered conversation must retain its Runtime task')
        if (cloudProject) assert.equal(taskId, firstTaskId)
        assert.equal(Number(await control.command('getElementCount', CARD)), 0)
        const readyCount = control.readyCount
        await control.command('reloadMainWindow', 'body')
        await control.awaitReadyAfter(readyCount)
        await waitForRestoredTranscript(control, taskId, workbenchReadyTimeoutMs)
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="user-message-question-reply"]`,
          { text: THIRD, visible: true }
        )
        assert.equal(
          Number(await control.command('getElementCount', CARD)),
          0,
          'Answered questions must remain settled after reloading'
        )
        await verifyNativeReplyRecoveryAfterReload(
          control,
          recovery,
          projectCount,
          restartDesktopApp
        )
      } finally {
        active = false
        releaseFirst()
        releaseSecond()
      }
    },
  }
}
