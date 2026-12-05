import assert from 'node:assert/strict'
import { testId, until } from '../modules/plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  latestModelInputText,
  readRawRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import {
  findRuntimeWorkTask,
  waitForCompletedRuntimeTaskThread,
} from '../modules/runtime-task-evidence.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import { selectE2EModel } from '../modules/shared.mjs'

const PRIMARY_MODEL_ID = 'gpt-5.6-terra'
const SECOND_MODEL_ID = 'gpt-6.1-sol'
const FIRST_PROMPT = 'Compare models in parallel for the desktop test.'
const SECOND_FOLLOW_UP = 'Continue only the second model task.'
const FIRST_FOLLOW_UP = 'Continue the first model task after archiving the second.'
const PROMPTS = [FIRST_PROMPT, SECOND_FOLLOW_UP, FIRST_FOLLOW_UP]
const MODEL_RESPONSE_TIMEOUT_MS = 30_000

const split = testId('workbench-split-layout')
const paneHost = '[data-workbench-pane-host^="runtime:"]'
const composer = testId('chat-message-input')
const sendButton = testId('send-message-button')
const assistant = testId('message-assistant')

const completion = (prompt, model) => `${prompt} Answer from ${model}.`
const taskRow = taskId => testId(`runtime-local-task-row-${taskId}`)

export function createDesktopScenario({ captureScreenshot, uiTimeoutMs }) {
  const requestsByPrompt = new Map()

  async function submit(control, scope, prompt) {
    await control.command('fill', `${scope} ${composer}`, { value: prompt })
    await control.command('clickWhenEnabled', `${scope} ${sendButton}`, { timeoutMs: uiTimeoutMs })
  }

  async function waitForReply(control, scope, prompt, model) {
    await control.command('waitFor', `${scope} ${assistant}`, {
      text: completion(prompt, model),
      visible: true,
      timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
    })
  }

  return {
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = JSON.parse(await readRawRequestBody(request))
      const prompt = PROMPTS.find(value => latestModelInputText(body).includes(value))
      if (!prompt) return false

      const requests = requestsByPrompt.get(prompt) ?? []
      requests.push(body.model)
      requestsByPrompt.set(prompt, requests)

      const id = `parallel-model-${PROMPTS.indexOf(prompt)}-${requests.length}`
      const message = assistantMessage(completion(prompt, body.model))
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), message, responseCompleted(id, [message.item])]))
      return true
    },

    async verify(control) {
      await control.command('clickWhenEnabled', testId('workspace-tab-select-fixed-task'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command(
        'waitFor',
        `${testId('workspace-tab-select-fixed-task')}[aria-selected="true"]`,
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('clickWhenEnabled', testId('new-chat-button'), {
        timeoutMs: uiTimeoutMs,
      })
      await selectE2EModel(control)

      const picker = testId('model-selector-button')
      const alternateModel = testId(`workbench-parallel-model-${SECOND_MODEL_ID}`)
      const modeToggle = testId('model-selector-parallel-toggle')
      assert.equal(Number(await control.command('getElementCount', picker)), 1)
      assert.equal(
        Number(await control.command('getElementCount', testId('workbench-parallel-models'))),
        0
      )
      await control.command('clickWhenEnabled', picker, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', modeToggle, { visible: true, timeoutMs: uiTimeoutMs })
      await captureScreenshot(control, 'parallel-models-00-entry.png', 'body')
      await control.command('clickWhenEnabled', modeToggle, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${alternateModel}[aria-checked="false"]`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'parallel-models-01-picker.png', 'body')
      await control.command('focus', alternateModel)
      await control.command('clickWhenEnabled', alternateModel, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${alternateModel}[aria-checked="true"]`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.match(await control.command('getText', picker), /2 (?:个模型|models)/)
      await captureScreenshot(control, 'parallel-models-02-selection.png', 'body')
      const menu = testId('model-selector-menu')
      await control.command('clickWhenEnabled', modeToggle, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${menu}:not([data-panel="parallel"])`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      const primaryOption = testId(`model-option-${PRIMARY_MODEL_ID}`)
      await control.command('waitFor', primaryOption, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('focus', primaryOption)
      await control.command('clickWhenEnabled', primaryOption, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.match(await control.command('getText', picker), /2 (?:个模型|models)/)
      await captureScreenshot(control, 'parallel-models-02-primary-settings.png', 'body')
      await control.command('clickWhenEnabled', modeToggle, { timeoutMs: uiTimeoutMs })
      await control.command(
        'waitFor',
        `${testId(`workbench-parallel-model-${PRIMARY_MODEL_ID}`)}[aria-checked="true"]`,
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('waitFor', `${alternateModel}[aria-checked="true"]`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'parallel-models-02-terra-and-sol.png', 'body')
      await control.command('press', alternateModel, { key: 'Escape' })
      await control.command('waitFor', alternateModel, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })

      await control.command('clickWhenEnabled', picker, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${alternateModel}[aria-checked="true"]`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('press', alternateModel, { key: 'Escape' })
      await control.command('waitFor', alternateModel, { visible: false, timeoutMs: uiTimeoutMs })

      await control.command('clickWhenEnabled', testId('permission-mode-menu-button'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', testId('permission-mode-read-only'), {
        timeoutMs: uiTimeoutMs,
      })

      // A single submission creates two task panes with separate persisted Codex threads.
      await control.command('fill', composer, { value: FIRST_PROMPT })
      await control.command(
        'waitFor',
        `${sendButton}:not([disabled]):not([aria-disabled="true"])`,
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      await captureScreenshot(control, 'parallel-models-02-ready-to-send.png', 'body')
      await control.command('clickWhenEnabled', sendButton, { timeoutMs: uiTimeoutMs })
      const started = await waitForWorkbenchDebugState(
        control,
        snapshot => Boolean(snapshot.workbench?.currentRuntimeTask?.taskId),
        'The primary model task did not become active after sending',
        MODEL_RESPONSE_TIMEOUT_MS
      )
      const { taskId: leftId, deviceId } = started.workbench.currentRuntimeTask
      const primaryHost = `[data-workbench-pane-host="runtime:${deviceId}:${leftId}"]`
      const left = `${split} ${primaryHost}`
      const right = `${split} ${paneHost}:not(${primaryHost})`
      await Promise.all([
        waitForReply(control, left, FIRST_PROMPT, PRIMARY_MODEL_ID),
        waitForReply(control, right, FIRST_PROMPT, SECOND_MODEL_ID),
      ])
      assert.equal(Number(await control.command('getElementCount', `${split} ${paneHost}`)), 2)
      assert.deepEqual(
        requestsByPrompt.get(FIRST_PROMPT)?.toSorted(),
        [PRIMARY_MODEL_ID, SECOND_MODEL_ID].toSorted()
      )
      const rightKey = await control.command('getAttribute', right, {
        value: 'data-workbench-pane-host',
      })
      const [, rightDeviceId, rightId] = rightKey.split(':')
      assert.ok(leftId && rightId && leftId !== rightId)
      for (const [taskId, modelLabel] of [
        [leftId, 'Terra'],
        [rightId, '6.1 Sol'],
      ]) {
        await control.command('waitFor', testId(`runtime-local-task-split-model-${taskId}`), {
          text: modelLabel,
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      }
      const [leftThread, rightThread] = await Promise.all(
        [leftId, rightId].map(taskId =>
          waitForCompletedRuntimeTaskThread(control, taskId, MODEL_RESPONSE_TIMEOUT_MS)
        )
      )
      assert.notEqual(leftThread, rightThread)
      const readRuntimeWork = async () =>
        JSON.parse(await control.command('getLocalRuntimeWork', 'body'))
      const work = await readRuntimeWork()
      for (const taskId of [leftId, rightId]) {
        assert.equal(
          findRuntimeWorkTask(work, taskId)?.modelSelection?.options?.permissionMode,
          'read-only',
          `Task ${taskId} did not retain the selected read-only permission`
        )
      }
      await captureScreenshot(control, 'parallel-models-03-independent-panes.png', 'body')

      await submit(control, right, SECOND_FOLLOW_UP)
      await waitForReply(control, right, SECOND_FOLLOW_UP, SECOND_MODEL_ID)
      assert.deepEqual(requestsByPrompt.get(SECOND_FOLLOW_UP), [SECOND_MODEL_ID])
      assert.ok(!(await control.command('getText', left)).includes(SECOND_FOLLOW_UP))
      assert.equal(
        await waitForCompletedRuntimeTaskThread(control, rightId, MODEL_RESPONSE_TIMEOUT_MS),
        rightThread
      )
      await captureScreenshot(control, 'parallel-models-04-independent-follow-up.png', 'body')

      const reopen = testId(`runtime-local-task-open-${rightId}`)
      await control.command('focus', reopen)
      await control.command('clickWhenEnabled', reopen, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${right} ${composer}:focus`, { timeoutMs: uiTimeoutMs })
      await captureScreenshot(control, 'parallel-models-04-reopened-focus.png', 'body')
      await control.command('contextMenu', taskRow(rightId))
      const archive = testId(`runtime-local-task-menu-archive-${rightId}`)
      await control.command('waitFor', archive, { visible: true, timeoutMs: uiTimeoutMs })
      await captureScreenshot(control, 'parallel-models-04-archive-action.png', 'body')
      await control.command('clickWhenEnabled', archive, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', taskRow(rightId), { visible: false, timeoutMs: uiTimeoutMs })
      await until(
        readRuntimeWork,
        inventory => !findRuntimeWorkTask(inventory, rightId),
        `The owning executor did not archive task ${rightId}`,
        uiTimeoutMs
      )
      const archivedPane = `[data-workbench-pane-host="runtime:${rightDeviceId}:${rightId}"]`
      await control.command('waitFor', archivedPane, { visible: false, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', taskRow(leftId), { timeoutMs: uiTimeoutMs })
      const survivingPane = `[data-workbench-pane-host$=":${leftId}"]`
      await submit(control, survivingPane, FIRST_FOLLOW_UP)
      await waitForReply(control, survivingPane, FIRST_FOLLOW_UP, PRIMARY_MODEL_ID)
      assert.deepEqual(requestsByPrompt.get(FIRST_FOLLOW_UP), [PRIMARY_MODEL_ID])
      assert.equal(
        await waitForCompletedRuntimeTaskThread(control, leftId, MODEL_RESPONSE_TIMEOUT_MS),
        leftThread
      )
      await captureScreenshot(control, 'parallel-models-05-other-task-survives-archive.png', 'body')

      await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
      const archivedSuffix = `${rightDeviceId}-${rightId}`.replace(/[^a-zA-Z0-9_-]/g, '-')
      await control.command('waitFor', testId(`archived-unarchive-button-${archivedSuffix}`), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId(`archived-item-${archivedSuffix}`), {
        text: SECOND_MODEL_ID,
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'parallel-models-06-archived-list.png', 'body')
    },
  }
}
