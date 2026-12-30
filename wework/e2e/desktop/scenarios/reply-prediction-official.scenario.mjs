import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createCloudConfigModelService } from '../modules/cloud-config-model-service.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
  waitForLogPattern,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  modelMessageText,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { join } from 'node:path'

const MODEL = 'gpt-6.1-sol'
const MARKER = 'WEWORK_OFFICIAL_REPLY_PREDICTION'
const SUGGESTION = '请继续验证官方模型的回复建议。'
const GHOST = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input-prediction"]`
const TITLE_PROMPT = 'Summarize the example release notes'
const GENERATED_TITLE = '整理版本说明'
const FOREGROUND_ANSWER = 'The example release is ready.'

// Only the subscription model service is simulated. Electron, OAuth account
// loading, Codex forks, proxy authorization, persistence and IPC remain real.
export function createDesktopScenario(options) {
  const subscription = createCloudConfigModelService()
  const prediction = createOfficialPredictionStory(options)
  const titles = subscription.plan(TITLE_PROMPT, body => {
    assert.equal(body.model, MODEL)
    if (body.tool_choice !== 'none') return { text: FOREGROUND_ANSWER }
    assert.equal(body.parallel_tool_calls, false)
    assert.deepEqual(body.tools, [])
    return { text: GENERATED_TITLE }
  })
  return {
    ...prediction,
    prepareApp: subscription.prepareApp,
    attachServer: subscription.attachServer,
    close: subscription.close,
    async handleHttp(request, response, url) {
      if (await prediction.handleHttp(request, response, url)) return true
      if (request.method !== 'POST' || url.pathname !== '/backend-api/codex/responses') return false
      const body = await readRequestBody(request)
      if (
        !body.input?.some(
          item => item.role === 'user' && modelMessageText(item).includes(TITLE_PROMPT)
        )
      )
        return false
      if (body.tool_choice === 'none') {
        assert.equal(request.headers['x-openai-internal-codex-responses-lite'], 'true')
      }
      return subscription.handleHttp(request, response, url)
    },
    async verify(control) {
      await prediction.verify(control)
      await verifyFriendlyTitle(control, options.modelResponseTimeoutMs)
      assert.equal(titles.count, 2, 'Expected one foreground turn and one title request')
    },
  }
}

async function verifyFriendlyTitle(control, timeoutMs) {
  const preferences = JSON.parse(
    await control.command('setAppPreferences', 'body', {
      value: JSON.stringify({
        replyPredictionsEnabled: false,
        friendlyTaskTitlesEnabled: true,
        friendlyTaskTitleModel: null,
      }),
    })
  )
  assert.equal(preferences.friendlyTaskTitlesEnabled, true)
  await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
  await selectE2EModel(control, MODEL, 'GPT-6.1 Sol', ACTIVE_WORKBENCH_SELECTOR, 'openai')
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: TITLE_PROMPT })
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: FOREGROUND_ANSWER,
      timeoutMs,
    }
  )
  await control.command('waitFor', '[data-testid="workbench-pane-task-title"]', {
    text: GENERATED_TITLE,
    visible: true,
  })
  const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const address = snapshot.workbench.currentRuntimeTask
  assert.ok(address?.taskId)
  const { task } = await requestExecutor(control, 'runtime.tasks.get', { address }, timeoutMs)
  assert.equal(task.title, GENERATED_TITLE)
}

export function createOfficialPredictionStory({
  resultDir,
  workspacePath,
  modelResponseTimeoutMs,
  cloudProject,
}) {
  let normalRequests = 0
  let predictionRequests = 0
  const predictionThreads = new Set()

  return {
    modelProviderId: 'openai',
    modelId: MODEL,
    handlesReplyPredictions: true,
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || url.pathname !== '/backend-api/codex/responses') return false
      const body = await readRequestBody(request)
      const prediction = isReplyPredictionRequest(body)
      const input = JSON.stringify(body.input ?? [])
      if (!input.includes(MARKER)) return false
      assert.equal(body.model, MODEL)
      assert.equal(request.headers.authorization, 'Bearer synthetic-cloud-config-recovery-access')
      assert.equal(request.headers['chatgpt-account-id'], 'cloud-config-recovery-enterprise')
      if (prediction) {
        predictionRequests += 1
        assert.equal(body.reasoning?.effort, 'low')
        assert.ok(body.client_metadata?.thread_id, 'Prediction lost its native thread identity')
        predictionThreads.add(body.client_metadata.thread_id)
      } else normalRequests += 1
      const id = randomUUID()
      const text = prediction
        ? JSON.stringify({ suggestion: SUGGESTION })
        : `${MARKER} answer ${normalRequests}`
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), assistantMessage(text), responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const preferences = JSON.parse(
        await control.command('setAppPreferences', 'body', {
          value: JSON.stringify({ replyPredictionsEnabled: true, trayUsageEnabled: false }),
        })
      )
      assert.equal(preferences.replyPredictionsEnabled, true)
      const rpc =
        cloudProject?.request ??
        ((method, params) => requestExecutor(control, method, params, modelResponseTimeoutMs))
      if (cloudProject) await cloudProject.open()
      else await createSingleRootLocalProject(control, workspacePath, '官方模型回复建议回归')
      await selectE2EModel(control, MODEL, 'GPT-6.1 Sol', ACTIVE_WORKBENCH_SELECTOR, 'openai')
      const send = async round => {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: `${MARKER} ${round}` })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          { text: `${MARKER} answer ${round}`, timeoutMs: modelResponseTimeoutMs }
        )
        await control.command('waitFor', GHOST, {
          text: SUGGESTION,
          timeoutMs: modelResponseTimeoutMs,
        })
      }
      await send(1)
      const slots = JSON.parse(
        await control.command('getAttribute', '[data-testid="wework-dsh-root"]', {
          value: 'data-wework-dsh-slots',
        })
      )
      assert.ok(
        slots['wework.composer.prediction']?.includes('reply-predictions'),
        'Official prediction must run through the installed DSH contribution'
      )
      assert.equal(predictionRequests, 1, 'The first completed turn did not predict exactly once')
      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const address = snapshot.workbench?.currentRuntimeTask
      assert.ok(address?.taskId)
      if (cloudProject) {
        const owner = await cloudProject.readTask()
        assert.equal(address.deviceId, owner.deviceId)
        assert.equal(address.taskId, owner.taskId)
        assert.equal(owner.workspacePath, workspacePath)
      }
      const { task: before } = await rpc('runtime.tasks.get', { address })
      assert.ok(before.threadId)
      assert.ok(!predictionThreads.has(before.threadId), 'Prediction ran on the parent thread')
      await send(2)
      assert.equal(normalRequests, 2, 'Predictions sent a foreground message')
      assert.equal(predictionRequests, 2, 'Parent follow-up lost its inherited route')
      const { task: after } = await rpc('runtime.tasks.get', { address })
      assert.equal(after.threadId, before.threadId, 'Prediction replaced the parent conversation')
      assert.equal(predictionThreads.size, 2, 'Each prediction must use its own temporary fork')
      await waitForLogPattern(
        cloudProject?.logPath ?? join(resultDir, 'executor.log'),
        /route=local_proxy_official_subscription/,
        { timeoutMs: modelResponseTimeoutMs }
      )
      await waitForValue(
        cloudProject
          ? () => rpc('runtime.codex.app_server.restart', { ifIdle: true })
          : async () =>
              JSON.parse(await control.command('restartLocalCodexAppServerIfIdle', 'body')),
        value => value.restarted === true,
        'The native app server did not become idle before cold prediction',
        modelResponseTimeoutMs
      )
      const cold = await rpc('runtime.text.predict_reply', {
        address,
        requestId: randomUUID(),
        latestTurnId: after.executionState.latestTurnId,
      })
      assert.equal(cold.suggestion, SUGGESTION, 'Restored official conversation lost predictions')
      assert.equal(predictionRequests, 3)
      await send(3)
      const { task: resumed } = await rpc('runtime.tasks.get', { address })
      assert.equal(resumed.threadId, before.threadId)
      assert.equal(normalRequests, 3)
      assert.equal(predictionRequests, 4)
      if (!cloudProject) {
        // Exercise Mobile's actual RPC and edit policy on this same live parent.
        const { requestReplyPrediction } =
          await import('../../../../wework-mobile/src/services/replyPredictionRequest.ts')
        const { predictionEdit } =
          await import('../../../../wework-mobile/src/domain/replyPrediction.ts')
        const suggestion = await requestReplyPrediction(
          { request: rpc },
          address,
          resumed.executionState.latestTurnId,
          undefined,
          `reply-prediction-${randomUUID()}`,
          new AbortController().signal
        )
        assert.equal(suggestion, SUGGESTION)
        assert.equal(predictionEdit('', ' ', suggestion), SUGGESTION)
        assert.equal(predictionEdit('草稿', '草稿 ', suggestion), '草稿 ')
        assert.equal(predictionRequests, 5)
        assert.equal(normalRequests, 3, 'Mobile acceptance must leave the draft unsent')
        const { task } = await rpc('runtime.tasks.get', { address })
        assert.equal(task.executionState.latestTurnId, resumed.executionState.latestTurnId)
      }
    },
    diagnostics() {
      return { normalRequests, predictionRequests, predictionThreadCount: predictionThreads.size }
    },
  }
}
