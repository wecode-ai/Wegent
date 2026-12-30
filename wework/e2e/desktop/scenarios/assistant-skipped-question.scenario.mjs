import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { DEFAULT_MODEL_ID, WORKBENCH_READY_TIMEOUT_MS } from '../modules/shared.mjs'
import { prepareStandInOnboardingFixture } from '../modules/stand-in-onboarding-fixture.mjs'
import {
  openStoryPrimary,
  STORY_CHAT as CHAT,
  STORY_PRIMARY,
  storyUntil,
} from '../modules/stand-in-source-story-evidence.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectTool,
} from '../modules/response-protocol.mjs'

const PROMPT = 'STAND_IN_SKIPPED_QUESTION_PROMPT'
const NEXT = 'STAND_IN_SKIPPED_QUESTION_NEXT_MESSAGE'
const REPLY = 'STAND_IN_SKIPPED_QUESTION_REPLY'
const QUESTIONS = ['第一个可跳过的问题', '第二个可跳过的问题']
const ASKED = ['第一个问题已提出。', '第二个问题已提出。']
const CARD = `${CHAT} [data-testid="request-user-input-card"]`
const EDITOR = `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
const SEND = `${CHAT} [data-testid="send-message-button"]`
const ERROR = `${CHAT} [data-testid="chat-input-error"]`

/** The desktop fixture has no assistant account service, so describe one local default assistant. */
function assistantAccount(executionDeviceId, model) {
  const metadata = { name: 'e2e-default-assistant', namespace: 'default', displayName: '默认助理' }
  return {
    revision: '1',
    groupVisibility: 'owners',
    retiredRoleIds: [],
    defaultTeamRef: { name: metadata.name, namespace: metadata.namespace },
    definitions: [
      {
        roleId: '@primary',
        team: {
          metadata,
          spec: {
            collaborationModel: 'solo',
            members: [{ botRef: { name: metadata.name, namespace: 'default' }, role: 'leader' }],
          },
        },
        bot: {
          metadata,
          spec: {
            shellRef: { name: 'Codex' },
            execution_policy: { mode: 'fixed', environment_id: executionDeviceId },
            model_policy: { mode: 'fixed', model },
          },
        },
        ghost: { spec: { systemPrompt: '' } },
        members: [],
      },
    ],
  }
}

/** A skipped question must not strand the assistant conversation behind a card that is gone. */
export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  let nextMessageDelivered = false
  let account = null
  return {
    async prepareApp() {
      const capabilities = join(executorHome, 'capabilities')
      await mkdir(capabilities, { recursive: true })
      await writeFile(
        join(capabilities, 'model-catalog-overrides.json'),
        JSON.stringify([
          {
            slug: DEFAULT_MODEL_ID,
            fields: { experimental_supported_tools: ['request_user_input_async'] },
          },
        ])
      )
      await rm(join(executorHome, 'codex', 'models_cache.json'), { force: true })
    },
    async handleHttp(request, response, url) {
      if (url.pathname === '/api/v1/personal-assistant') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ assistant: account }))
        return true
      }
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (isReplyPredictionRequest(body)) return false
      const users = modelRequestTexts(body, 'user')
      if (!users.includes(PROMPT)) return false
      nextMessageDelivered ||= users.includes(NEXT)
      const turn = nextMessageDelivered ? 1 : 0
      const call = `skipped-question-${turn}`
      const events = requestContainsToolOutput(body, call)
        ? [assistantMessage(turn ? `${REPLY} ${ASKED[turn]}` : ASKED[turn])]
        : selectedToolCall(
            call,
            selectTool(body, 'request_user_input_async', {
              questions: [{ title: QUESTIONS[turn] }],
            })
          )
      const id = `${call}-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      const primary = async () => (await rpc('runtime.tasks.get', { taskId: STORY_PRIMARY })).task
      const send = async text => {
        await control.command('fill', EDITOR, { value: text })
        await control.command('clickWhenEnabled', SEND)
      }
      const awaitQuestion = async turn => {
        await control.command('waitFor', CARD, {
          text: QUESTIONS[turn],
          visible: true,
          timeoutMs: modelResponseTimeoutMs,
        })
        await storyUntil(
          primary,
          task => task?.interactionStatus === 'awaitingUserReply' && !task.running,
          modelResponseTimeoutMs,
          'The turn must finish while its asynchronous question stays open'
        )
      }
      await prepareStandInOnboardingFixture(control, null, WORKBENCH_READY_TIMEOUT_MS)
      await ensureExperimentalFeaturesEnabled(control)
      const { models } = await rpc('runtime.runner.catalog', {})
      const model = models.find(item => item.runtime === 'codex' && item.is_default)
      assert.ok(model, 'Use the actual configured E2E model')
      const { deviceId } = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
      const { runtime, provider, model_id, local_model_id } = model
      account = assistantAccount(deviceId, { runtime, provider, model_id, local_model_id })
      await openStoryPrimary(control)

      await send(PROMPT)
      await awaitQuestion(0)
      await control.command(
        'clickWhenEnabled',
        `${CARD} [data-testid="request-user-input-skip-button"]`
      )
      await control.command('waitFor', CARD, { visible: false })
      await captureScreenshot(control, 'skipped-question-composer.png', CHAT)
      await send(NEXT)
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.ok(nextMessageDelivered, 'The next ordinary message must reach the model')
      await captureScreenshot(control, 'skipped-question-next-message-sent.png', CHAT)

      // The new question is only collapsed, so it still has to be handled first.
      await awaitQuestion(1)
      await control.command(
        'clickWhenEnabled',
        `${CARD} [data-testid="request-user-input-ignore-button"]`
      )
      await send('STAND_IN_BLOCKED_DRAFT')
      await control.command('waitFor', ERROR, { text: '请先通过当前问题', visible: true })
      await captureScreenshot(control, 'collapsed-question-blocks-send.png', CHAT)
      await control.command('clickWhenEnabled', `${ERROR} [data-testid="open-pending-interaction"]`)
      // The skipped question is still listed there, so the detail must be the blocking one.
      await control.command('waitFor', '[data-testid^="interaction-question"]', {
        text: QUESTIONS[1],
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'blocked-send-opens-pending-question.png')
    },
  }
}
