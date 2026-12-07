import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { accountCommandResult } from '../modules/account-auth-command.mjs'
import {
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'
import {
  shellCommandPollResponse,
  shellCommandResponse,
} from '../modules/shell-command-response.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { waitForTranscriptState } from '../modules/transcript-restoration.mjs'
import { createLiveModelCompatibility } from './model-compatibility-live.mjs'

const PROJECT = 'Model compatibility'
const ASSISTANT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
const CATALOG_CONFIRM = '[data-testid="cloud-model-catalog-sync-confirm-button"]'

async function waitForLiveReply(control, previousMessageId, timeoutMs) {
  const { pane } = await waitForValue(
    async () => {
      const widget = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
      if (widget.testIds.includes('chat-input-error')) {
        throw new Error('The composer reported a model or submission error')
      }
      if (Number(await control.command('getElementCount', CATALOG_CONFIRM, { visible: true }))) {
        await control.command('clickWhenEnabled', CATALOG_CONFIRM)
      }
      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      return { pane: snapshot.pane }
    },
    ({ pane }) => {
      const last = pane?.messageSummary.lastMessage
      return (
        pane?.currentRuntimeTask &&
        !pane.status.isBusy &&
        last?.id !== previousMessageId &&
        last?.role === 'assistant' &&
        last.status === 'done'
      )
    },
    'The current model turn did not finish a new assistant reply',
    timeoutMs
  )
  return {
    taskId: pane.currentRuntimeTask.taskId,
    reply: await control.command(
      'getText',
      `${ASSISTANT}[data-message-id=${JSON.stringify(pane.messageSummary.lastMessage.id)}] [data-testid="assistant-message-content"]`
    ),
  }
}

async function waitForReply(control, text, timeoutMs) {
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
  codexHome,
  resultDir,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  realModel,
}) {
  const code = randomBytes(6).toString('hex')
  const firstPrompt = `Remember this test code for the next message. Reply with the code prefixed with FIRST-. The code is ${code}`
  const followupPrompt = 'Reply with the test code from my previous message, prefixed with CHECK-.'
  const initial = `FIRST-${code}`
  const continuation = `CHECK-${code}`
  const shellPrompt = `Verify the Wework task shell ${code}`
  const shellCall = `bundled-codex-${code}`
  const shellOutput = `WEWORK_BUNDLED_CODEX_RESOLVED_${code}`
  const shellAnswer = `Bundled Codex verified ${code}`
  const live = realModel
    ? createLiveModelCompatibility({ workspacePath, codexHome, resultDir, uiTimeoutMs, code })
    : null
  return {
    prepareApp: live?.prepareApp,
    cleanup: live?.cleanup,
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
      if (input?.includes(shellPrompt)) {
        const result = accountCommandResult(body.input, shellCall)
        let events
        if (result?.sessionId) {
          const call = shellCommandPollResponse(body, result.pollId, result.sessionId)
          events = [responseCreated(result.pollId), ...call, responseCompleted(result.pollId)]
        } else if (result) {
          assert.ok(
            result.output.includes(shellOutput),
            'Task shell did not resolve the bundled Codex'
          )
          const reply = streamingTextEvents(`${shellCall}-done`, shellAnswer, 'final_answer')
          events = [...reply.start, ...reply.finish]
        } else {
          const command = [
            'codex_bin_dir="${CODEX_BINARY_PATH%/*}"',
            'test -n "$CODEX_HOME"',
            'test "$(command -v codex)" -ef "${codex_bin_dir%/*}/codex-path/codex"',
            `printf '%s\\n' '${shellOutput}'`,
          ].join(' && ')
          const call = shellCommandResponse(body, shellCall, command, workspacePath, {
            login: true,
          })
          events = [responseCreated(shellCall), ...call, responseCompleted(shellCall)]
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(createSse(events))
        return true
      }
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
      if (realModel) await selectE2EModel(control, realModel, [], '', null)
      else await selectE2EModel(control)
      const send = async (prompt, expected, attach) => {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
        await attach?.()
        const before = live
          ? JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
          : null
        await control.command('clickWhenEnabled', ACTIVE_SEND_BUTTON_SELECTOR)
        if (live) {
          return waitForLiveReply(control, before.pane?.messageSummary.lastMessage?.id, 120_000)
        }
        return waitForReply(control, expected, modelResponseTimeoutMs)
      }
      if (live) {
        await live.verifyConversation(send, firstPrompt, initial, followupPrompt, continuation)
        await live.verifyProtocols(control, send, 120_000)
        live.assertPassed()
        assert.equal(control.modelRequests.length, 0, 'The test unexpectedly used a model fixture')
        return
      }
      const first = await send(firstPrompt, initial)
      const second = await send(followupPrompt, continuation)
      assert.equal(second.pane.currentRuntimeTask.taskId, first.pane.currentRuntimeTask.taskId)
      assert.equal(
        Number(await control.command('getElementCount', ASSISTANT, { visible: true })),
        2
      )
      if (process.platform !== 'win32') {
        await send(shellPrompt, shellAnswer)
      }
    },
  }
}
