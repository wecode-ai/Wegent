import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { waitForTranscriptState } from '../modules/transcript-restoration.mjs'

const PROJECT = 'Model compatibility'
const ASSISTANT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
const CATALOG_CONFIRM = '[data-testid="cloud-model-catalog-sync-confirm-button"]'

async function waitForReply(control, text, timeoutMs, realModel) {
  if (realModel) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
      if (snapshot.testIds.includes('chat-input-error')) {
        throw new Error('The composer reported a model or submission error')
      }
      if (snapshot.text.includes(text)) break
      if (Number(await control.command('getElementCount', CATALOG_CONFIRM, { visible: true }))) {
        await control.command('clickWhenEnabled', CATALOG_CONFIRM)
      }
      await delay(100)
    }
    timeoutMs = Math.max(1, deadline - Date.now())
  }
  await control.command('waitFor', ASSISTANT, { text, timeoutMs })
  return waitForTranscriptState(
    control,
    snapshot => snapshot.pane?.currentRuntimeTask && !snapshot.pane.status.isBusy,
    'The model compatibility turn did not become idle',
    timeoutMs
  )
}

export function createDesktopScenario({
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  realModel,
}) {
  const code = randomBytes(6).toString('hex')
  const firstPrompt = `Remember this test code for the next message. Reply with the code prefixed with FIRST-. The code is ${code}`
  const followupPrompt = 'Reply with the test code from my previous message, prefixed with CHECK-.'
  const initial = `FIRST-${code}`
  const continuation = `CHECK-${code}`
  return {
    appEnvironment: realModel
      ? {
          WEWORK_E2E_CLOUD_BACKEND_URL: '',
          VITE_WEWORK_E2E_CLOUD_BACKEND_URL: '',
          WEWORK_E2E_CLOUD_TOKEN: '',
          VITE_WEWORK_E2E_CLOUD_TOKEN: '',
          WEWORK_E2E_MODEL_API_KEY: '',
          WEWORK_E2E_MODEL_SERVER_URL: '',
          VITE_WEWORK_E2E_MODEL_SERVER_URL: '',
          WEWORK_E2E_NATIVE_CODEX_HOME: process.env.WEWORK_E2E_REAL_MODEL_CODEX_HOME,
          WEWORK_E2E_SEED_LOCAL_MODELS: 'false',
        }
      : undefined,
    async handleHttp(request, response, url) {
      if (
        realModel ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      ) {
        return false
      }
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = JSON.stringify(body.input)
      if (!input?.includes(firstPrompt) && !input?.includes(followupPrompt)) return false
      assert.ok(input.includes(firstPrompt), 'The model did not receive the original test code')
      const text = input.includes(followupPrompt) ? continuation : initial
      const events = streamingTextEvents(`compatibility-${text}`, text, 'final_answer')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([...events.start, ...events.finish]))
      return true
    },
    async verify(control) {
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({ name: PROJECT, path: workspacePath }),
      })
      await reloadMainWindow(control)
      const { projectId } = await waitForSingleProjectByTitle(
        control,
        PROJECT,
        'The isolated model test project did not appear',
        uiTimeoutMs
      )
      const row = `[data-testid="project-row-${projectId}"]`
      await control.command('hover', row)
      await control.command(
        'clickWhenEnabled',
        `${row} [data-testid="project-new-conversation-button"]`
      )
      if (realModel) {
        await control.command('clickWhenEnabled', '[data-testid="model-selector-button"]')
        const advanced = '[data-testid="model-advanced-toggle"]'
        if (Number(await control.command('getElementCount', advanced, { visible: true }))) {
          await control.command('clickWhenEnabled', advanced)
        }
        await control.command(
          'waitFor',
          `[data-testid=${JSON.stringify('model-option-' + realModel)}]`,
          {
            timeoutMs: 120_000,
          }
        )
        await selectE2EModel(control, realModel, [])
      } else await selectE2EModel(control)
      const send = async (prompt, expected) => {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
        await control.command('clickWhenEnabled', ACTIVE_SEND_BUTTON_SELECTOR)
        return waitForReply(
          control,
          expected,
          realModel ? 120_000 : modelResponseTimeoutMs,
          realModel
        )
      }
      const first = await send(firstPrompt, initial)
      const second = await send(followupPrompt, continuation)
      assert.equal(second.pane.currentRuntimeTask.taskId, first.pane.currentRuntimeTask.taskId)
      assert.equal(
        Number(await control.command('getElementCount', ASSISTANT, { visible: true })),
        2
      )
      if (realModel) {
        assert.equal(control.modelRequests.length, 0, 'The test unexpectedly used a model fixture')
      }
    },
  }
}
