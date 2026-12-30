import { fetchLocalRuntimeJson } from '../modules/runtime-request.mjs'
import assert from 'node:assert/strict'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { accountCommandResult } from '../modules/account-auth-command.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import {
  shellCommandResponse,
  shellCommandPollResponse,
} from '../modules/shell-command-response.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  revealGroupedModelOption,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const MARKER = 'WEWORK_REPLY_PREDICTION_AUTH'
const API_KEY = 'reply-prediction-fixture-key'
const MODEL = 'reply-prediction-auth-model'
const ENV_CALL = 'prediction-parent-shell-identity'
const ENV_OK = 'PREDICTION_PARENT_SHELL_IDENTITY_OK'
const CUSTOM_PREF = '始终简短直接'
const LEARNED_STYLE = '- 中文极简直接，不寒暄'
const GHOST = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input-prediction"]`
const PENDING = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input-prediction-pending"]`
const ERROR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="reply-prediction-error"]`

function extractPromptInputJson(promptText) {
  const marker = '\n\n{'
  const index = promptText.lastIndexOf(marker)
  if (index === -1) return null
  try {
    return JSON.parse(promptText.slice(index + 2))
  } catch {
    return null
  }
}

export function createDesktopScenario({ workspacePath, modelResponseTimeoutMs }) {
  let normalRequests = 0
  let predictionRequests = 0
  let rejectedPredictions = 0
  let learningProposeRequests = 0
  let learningReplayRequests = 0
  let learningJudgeRequests = 0
  let learningFailedProposes = 0
  let failNextLearningPropose = false
  let lastPredictionPrompt = ''
  let verifiedAssistantTailCount = 0
  let shellIdentityVerified = false
  let identity
  let taskDeviceId
  let releasePredictionFailure
  const predictionFailure = new Promise(resolve => {
    releasePredictionFailure = resolve
  })

  async function assertRedactedTask(control) {
    const state = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    const address = state.workbench?.currentRuntimeTask
    assert.ok(address?.taskId, 'The conversation address is missing')
    if (address?.deviceId) taskDeviceId = address.deviceId
    const origin = await control.command('getLocationOrigin', 'body')
    const response = await fetchLocalRuntimeJson(control, `${origin}/wework/executor/v1/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'prediction-auth-task',
        method: 'runtime.tasks.get',
        params: { address },
      }),
      timeoutMs: modelResponseTimeoutMs,
    })
    assert.equal(response.ok, true)
    const task = response.result?.task
    assert.ok(task?.threadId)
    assert.ok(!JSON.stringify(task).includes(API_KEY), 'Prediction credentials were persisted')
    const current = { taskId: task.taskId, threadId: task.threadId }
    if (identity)
      assert.deepEqual(current, identity, 'Prediction recovery changed the conversation')
    identity = current
  }

  async function send(control, round) {
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: `${MARKER} ${round}` })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
    )
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      {
        text: `${MARKER} answer ${round}`,
        timeoutMs: modelResponseTimeoutMs,
      }
    )
  }

  function handleLearningRequest(request, response, body, promptText) {
    assert.equal(
      request.headers.authorization,
      `Bearer ${API_KEY}`,
      'Style learning lost the selected local model credentials'
    )
    assert.equal(body.model, MODEL, 'Style learning changed the selected local model')
    const parsedInput = extractPromptInputJson(promptText)
    assert.ok(parsedInput, 'Style learning prompt did not include a JSON input payload')

    if (promptText.includes('You are distilling a concise, durable user reply-style profile')) {
      learningProposeRequests += 1
      if (failNextLearningPropose) {
        failNextLearningPropose = false
        learningFailedProposes += 1
        response.writeHead(500, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            error: { type: 'server_error', message: 'Fixture learning distillation failure' },
          })
        )
        return true
      }
      const samples = parsedInput.trainingSamples
      assert.ok(
        Array.isArray(samples) && samples.length >= 4,
        'Expected training samples in propose'
      )
      for (const sample of samples) {
        assert.ok(
          typeof sample.assistantTail === 'string' &&
            sample.assistantTail.includes(`${MARKER} answer`),
          `Expected non-empty assistantTail from completedTranscriptMessages, got: ${JSON.stringify(sample)}`
        )
      }
      verifiedAssistantTailCount = samples.length
      const id = `learning-propose-${learningProposeRequests}`
      const payload = JSON.stringify({
        profile: LEARNED_STYLE,
        reason: '近期样本偏好简短直接的中文指令',
      })
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([responseCreated(id), assistantMessage(payload), responseCompleted(id)])
      )
      return true
    }

    if (promptText.includes('Apply the style profile for tone, brevity, language')) {
      learningReplayRequests += 1
      const hasCandidate =
        typeof parsedInput.styleProfile === 'string' &&
        parsedInput.styleProfile.includes('中文极简直接')
      const id = `learning-replay-${learningReplayRequests}`
      const payload = JSON.stringify({
        prediction: hasCandidate ? '继续' : '好的，请帮我详细说明一下接下来的完整步骤。',
      })
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([responseCreated(id), assistantMessage(payload), responseCompleted(id)])
      )
      return true
    }

    if (promptText.includes('Compare two blinded next-reply predictions (A and B)')) {
      learningJudgeRequests += 1
      const winner = parsedInput.A === '继续' ? 'A' : parsedInput.B === '继续' ? 'B' : 'tie'
      const id = `learning-judge-${learningJudgeRequests}`
      const payload = JSON.stringify({
        winner,
        reason: '更贴合简短直接的回复习惯',
      })
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([responseCreated(id), assistantMessage(payload), responseCompleted(id)])
      )
      return true
    }

    return false
  }

  return {
    handlesReplyPredictions: true,
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      const promptText = Array.isArray(body.input)
        ? body.input.map(item => (typeof item?.content === 'string' ? item.content : '')).join('\n')
        : ''
      if (
        body.instructions === 'You are a concise, strict JSON-only analyzer.' &&
        handleLearningRequest(request, response, body, promptText)
      ) {
        return true
      }
      const input = JSON.stringify(body.input ?? [])
      if (!input.includes(MARKER)) return false
      const prediction = input.includes('Predict one natural next USER message')
      assert.equal(
        request.headers.authorization,
        `Bearer ${API_KEY}`,
        'The model request lost its current credentials'
      )
      assert.equal(body.model, MODEL, 'Prediction changed the selected model')
      const command = shellIdentityVerified ? null : accountCommandResult(body.input, ENV_CALL)
      if (!prediction && command) {
        const id = `${ENV_CALL}-result`
        const events = command.sessionId
          ? shellCommandPollResponse(body, command.pollId, command.sessionId)
          : [assistantMessage(`${MARKER} answer ${normalRequests}`)]
        if (!command.sessionId) {
          assert.ok(command.output.includes(ENV_OK), command.output)
          shellIdentityVerified = true
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
        return true
      }
      if (prediction) {
        predictionRequests += 1
        lastPredictionPrompt = input
      } else {
        normalRequests += 1
      }
      if (!prediction && normalRequests === 2) {
        const id = `${ENV_CALL}-start`
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            ...shellCommandResponse(
              body,
              ENV_CALL,
              `node -e 'const fs = require("node:fs"); const assert = require("node:assert/strict"); assert.ok(fs.statSync(process.env.WEGENT_EXECUTOR_BINARY).isFile()); fs.accessSync(process.env.WEGENT_EXECUTOR_BINARY, fs.constants.X_OK); assert.equal(fs.realpathSync(process.env.WEGENT_TASK_WORKSPACE), fs.realpathSync(process.cwd())); console.log("${ENV_OK}")'`,
              workspacePath
            ),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (prediction && normalRequests === 2) {
        rejectedPredictions += 1
        await predictionFailure
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            error: { type: 'authentication_error', message: 'Fixture credentials rejected' },
          })
        )
        return true
      }
      const text = prediction
        ? JSON.stringify({ suggestion: `继续第 ${normalRequests} 轮方案` })
        : `${MARKER} answer ${normalRequests}`
      const id = `prediction-auth-${normalRequests}-${predictionRequests}`
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), assistantMessage(text), responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const getLearningReport = () =>
        requestExecutor(
          control,
          'runtime.reply_prediction.learning.get',
          {},
          modelResponseTimeoutMs
        )

      await control.command('navigate', 'body', { value: '/settings/general' })
      await control.command('waitFor', '[data-testid="reply-prediction-enabled"]')
      await control.command('scrollIntoView', '[data-testid="reply-prediction-settings"]')
      await control.command(
        'waitFor',
        '[data-testid="reply-prediction-enabled"][aria-checked="true"]'
      )
      await control.command(
        'waitFor',
        '[data-testid="reply-prediction-learning-enabled"][aria-checked="false"]'
      )

      await control.command('navigate', 'body', { value: '/settings/personal/models' })
      await control.command('waitFor', '[data-testid="provider-add"]')
      await control.command('click', '[data-testid="provider-add"]')
      await control.command('waitFor', '[data-testid="provider-editor"]')
      await control.command('select', '[data-testid="provider-preset"]', { value: 'custom' })
      await control.command('fill', '[data-testid="provider-name"]', { value: MODEL })
      await control.command('select', '[data-testid="provider-protocol"]', {
        value: 'openai-responses',
      })
      await control.command('fill', '[data-testid="provider-base-url"]', {
        value: `${control.url}/v1`,
      })
      await control.command('fill', '[data-testid="provider-api-key"]', { value: API_KEY })
      await control.command('click', '[data-testid="provider-model-add"]')
      const editor = JSON.parse(
        await control.command('snapshot', '[data-testid="provider-editor"]')
      )
      const input = editor.testIds.find(id => id.startsWith('provider-model-id-'))
      assert.ok(input)
      const modelId = input.slice('provider-model-id-'.length)
      await control.command('fill', `[data-testid="${input}"]`, { value: MODEL })
      await control.command('click', '[data-testid="provider-editor-save"]')
      await control.command('waitFor', '[data-testid="provider-editor"]', { visible: false })
      await control.command('navigate', 'body', { value: '/' })
      await createSingleRootLocalProject(control, workspacePath, '回复建议认证回归')
      await selectE2EModel(control, `local-model:${modelId}`, MODEL)
      await send(control, 1)
      await control.command('waitFor', GHOST, {
        text: '继续第 1 轮方案',
        timeoutMs: modelResponseTimeoutMs,
      })
      await assertRedactedTask(control)
      // Make prediction the first reader to restore this parent after a native restart.
      // The following real shell call must retain task identity even in this ordering.
      // Sidebar reads may still be in flight after the prediction has completed.
      const restarted = await waitForValue(
        async () => JSON.parse(await control.command('restartLocalCodexAppServerIfIdle', 'body')),
        result => result.restarted === true,
        'The native app server did not become idle before prediction',
        10_000
      )
      assert.equal(restarted.restarted, true, 'The parent must be unloaded before prediction')
      const predicted = await requestExecutor(
        control,
        'runtime.text.predict_reply',
        {
          ...identity,
          requestId: 'prediction-auth-cold-parent',
          modelConfig: {
            model_id: MODEL,
            base_url: `${control.url}/v1`,
            api_key: API_KEY,
            api_format: 'openai-responses',
          },
        },
        modelResponseTimeoutMs
      )
      assert.equal(predicted.suggestion, '继续第 1 轮方案')
      await send(control, 2)
      await control.command('waitFor', PENDING, {
        timeoutMs: modelResponseTimeoutMs,
      })
      releasePredictionFailure()
      await control.command('waitFor', PENDING, {
        visible: false,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(Number(await control.command('getElementCount', ERROR)), 0)
      assert.equal(Number(await control.command('getElementCount', PENDING)), 0)
      assert.equal(Number(await control.command('getElementCount', GHOST)), 0)
      assert.ok(rejectedPredictions > 0, 'The failure case never reached the model')
      await send(control, 3)
      await control.command('waitFor', GHOST, {
        text: '继续第 3 轮方案',
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(Number(await control.command('getElementCount', ERROR)), 0)
      await assertRedactedTask(control)
      assert.equal(normalRequests, 3, 'Predictions sent a user message')
      assert.equal(
        shellIdentityVerified,
        true,
        'The resumed parent never verified its shell environment'
      )
      assert.equal(
        (await getLearningReport()).stats.totalSamples,
        0,
        'Samples must not be captured while learning is disabled'
      )

      // --- Reply prediction style learning cross-boundary flow ---
      await control.command('navigate', 'body', { value: '/settings/general' })
      await control.command('waitFor', '[data-testid="reply-prediction-learning-enabled"]')
      await control.command('scrollIntoView', '[data-testid="reply-prediction-learning-settings"]')
      await control.command('clickWhenEnabled', '[data-testid="reply-prediction-learning-enabled"]')
      await control.command(
        'waitFor',
        '[data-testid="reply-prediction-learning-enabled"][aria-checked="true"]'
      )

      // Pin the local fixture model so distillation resolves live host credentials from local_runner_models.
      const learningModelTrigger = '[data-testid="reply-prediction-learning-model-select"]'
      const learningModelOptionId = `reply-prediction-learning-model-select-option-runtime:local-model:${modelId}`
      const learningModelOption = `[data-testid="${learningModelOptionId}"]`
      await control.command('clickWhenEnabled', learningModelTrigger)
      await control.command('waitFor', '[data-testid="model-selector-menu"]')
      if (
        Number(
          await control.command('getElementCount', '[data-testid="model-advanced-toggle"]', {
            visible: true,
          })
        ) > 0
      ) {
        await control.command('clickWhenEnabled', '[data-testid="model-advanced-toggle"]')
      }
      if (
        Number(await control.command('getElementCount', learningModelOption, { visible: true })) ===
        0
      ) {
        await revealGroupedModelOption(control, [learningModelOptionId])
      }
      await control.command('waitFor', learningModelOption, {
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('clickWhenEnabled', learningModelOption)
      if (
        Number(
          await control.command('getElementCount', '[data-testid="model-selector-menu"]', {
            visible: true,
          })
        ) > 0
      ) {
        await control.command('press', '[data-testid="model-selector-menu"]', { key: 'Escape' })
      }
      await control.command('waitFor', '[data-testid="model-selector-menu"]', { visible: false })

      // Configure custom cadence and pinned preferences.
      await control.command(
        'clickWhenEnabled',
        '[data-testid="reply-prediction-learning-interval-custom"]'
      )
      await control.command(
        'fill',
        '[data-testid="reply-prediction-learning-interval-custom-input"]',
        { value: '12' }
      )
      await control.command(
        'press',
        '[data-testid="reply-prediction-learning-interval-custom-input"]',
        { key: 'Enter' }
      )
      await control.command('fill', '[data-testid="reply-prediction-learning-custom"]', {
        value: CUSTOM_PREF,
      })
      await control.command(
        'clickWhenEnabled',
        '[data-testid="reply-prediction-learning-custom-save"]'
      )
      await control.command('waitFor', '[data-testid="reply-prediction-learning-custom-save"]', {
        visible: false,
      })

      const savedReport = await waitForValue(
        getLearningReport,
        report =>
          report.settings?.enabled === true &&
          report.settings?.intervalHours === 12 &&
          report.settings?.model?.executionModelId === `local-model:${modelId}` &&
          report.profile?.customInstructions === CUSTOM_PREF,
        'Saved reply prediction learning settings did not persist to SQLite',
        10_000
      )
      assert.ok(
        !JSON.stringify(savedReport).includes(API_KEY),
        'Learning settings leaked local API credentials into SQLite'
      )

      // Verify settings survive a full renderer reload from SQLite.
      await reloadMainWindow(control, 'Workbench did not reload after saving learning settings')
      await control.command('navigate', 'body', { value: '/settings/general' })
      await control.command('waitFor', '[data-testid="reply-prediction-learning-settings"]')
      await control.command('scrollIntoView', '[data-testid="reply-prediction-learning-settings"]')
      await control.command(
        'waitFor',
        '[data-testid="reply-prediction-learning-enabled"][aria-checked="true"]'
      )
      await control.command(
        'waitFor',
        '[data-testid="reply-prediction-learning-interval-custom-input"]'
      )
      const afterReload = await getLearningReport()
      assert.equal(afterReload.settings.enabled, true)
      assert.equal(afterReload.settings.intervalHours, 12)
      assert.equal(afterReload.settings.model.executionModelId, `local-model:${modelId}`)
      assert.equal(afterReload.profile.customInstructions, CUSTOM_PREF)

      // Return to the conversation and collect 6 real paired samples with style injection active.
      assert.ok(taskDeviceId, 'Missing local deviceId for conversation navigation')
      await control.command('openWeworkScheme', 'body', {
        value: `wework://tasks/${encodeURIComponent(taskDeviceId)}/${encodeURIComponent(identity.taskId)}`,
      })
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        {
          text: `${MARKER} answer 3`,
          timeoutMs: modelResponseTimeoutMs,
        }
      )
      for (let round = 4; round <= 10; round += 1) {
        await send(control, round)
        if (round < 10) {
          await control.command('waitFor', GHOST, {
            text: `继续第 ${round} 轮方案`,
            timeoutMs: modelResponseTimeoutMs,
          })
          assert.ok(
            lastPredictionPrompt.includes(CUSTOM_PREF),
            'Enabled custom style preferences were not injected into the Codex prediction fork'
          )
        }
      }

      const sampledReport = await waitForValue(
        getLearningReport,
        report => (report.stats?.totalSamples ?? 0) >= 6,
        'Expected 6 captured reply prediction samples in SQLite',
        10_000
      )
      assert.ok(sampledReport.stats.totalSamples >= 6)

      // Open Settings report panel and test the distillation failure path first.
      await control.command('navigate', 'body', { value: '/settings/general' })
      await control.command('waitFor', '[data-testid="reply-prediction-learning-settings"]')
      await control.command('scrollIntoView', '[data-testid="reply-prediction-learning-settings"]')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="reply-prediction-learning-report-toggle"]'
      )
      await control.command('waitFor', '[data-testid="reply-prediction-learning-report-panel"]')

      failNextLearningPropose = true
      await control.command('clickWhenEnabled', '[data-testid="reply-prediction-learning-run"]')
      await control.command('waitFor', '[data-testid="reply-prediction-learning-notice"]')
      const failedReport = await waitForValue(
        getLearningReport,
        report => report.lastError != null,
        'Asynchronous learning failure was not persisted to the report',
        modelResponseTimeoutMs
      )
      assert.equal(failedReport.iterations, 0, 'Failed distillation must not record a round')
      assert.equal(failedReport.profile.content, '', 'Failed distillation must not mutate profile')
      assert.equal(learningFailedProposes, 1)
      await control.command('clickWhenEnabled', '[data-testid="reply-prediction-learning-refresh"]')
      await control.command('waitFor', '[data-testid="reply-prediction-learning-last-error"]')

      // Run distillation without explicit modelConfig (simulating scheduled/post-restart execution)
      // and verify Propose -> Holdout Replay -> Swapped-Order Judge -> Applied.
      const runResult = await requestExecutor(
        control,
        'runtime.reply_prediction.learning.run',
        {},
        modelResponseTimeoutMs
      )
      assert.equal(runResult.status, 'started')
      const appliedReport = await waitForValue(
        getLearningReport,
        report => report.iterations >= 1 && report.latest?.status === 'applied',
        'Style distillation did not apply after dual-order holdout judging',
        modelResponseTimeoutMs
      )
      assert.ok(appliedReport.latest.checked >= 2, 'Holdout blind judging must check >= 2 cases')
      assert.ok(appliedReport.profile.content.includes('中文极简直接'))
      assert.ok(appliedReport.revision != null, 'Applied revision must be undoable')
      assert.equal(appliedReport.lastError, null, 'Successful round must clear prior lastError')
      assert.ok(
        verifiedAssistantTailCount >= 4,
        'Propose request did not include non-empty assistantTail values'
      )
      assert.ok(learningReplayRequests >= 4, 'Expected baseline and candidate holdout replays')
      assert.ok(learningJudgeRequests >= 4, 'Expected dual-order swapped A/B blind judging')

      await control.command('clickWhenEnabled', '[data-testid="reply-prediction-learning-refresh"]')
      await control.command('waitFor', '[data-testid="reply-prediction-learning-undo"]')
      await control.command('waitFor', '[data-testid="reply-prediction-learning-history"]')

      // Verify the newly applied learned style is injected into the next prediction fork.
      const afterApplyPred = await requestExecutor(
        control,
        'runtime.text.predict_reply',
        {
          ...identity,
          requestId: 'prediction-learning-injected',
          modelConfig: {
            model_id: MODEL,
            base_url: `${control.url}/v1`,
            api_key: API_KEY,
            api_format: 'openai-responses',
          },
        },
        modelResponseTimeoutMs
      )
      assert.ok(afterApplyPred.suggestion)
      assert.ok(
        lastPredictionPrompt.includes('中文极简直接'),
        'Distilled style profile was not injected into subsequent prediction prompts'
      )

      // Verify Undo restores previous profile while keeping customInstructions.
      await control.command('clickWhenEnabled', '[data-testid="reply-prediction-learning-undo"]')
      await control.command('waitFor', '[data-testid="reply-prediction-learning-undo"]', {
        visible: false,
      })
      const undoneReport = await getLearningReport()
      assert.equal(undoneReport.profile.content, '')
      assert.equal(undoneReport.profile.customInstructions, CUSTOM_PREF)
      assert.equal(undoneReport.latest.status, 'reverted')
      assert.equal(undoneReport.revision, null)

      // Verify Clear Data removes samples and rounds.
      await control.command('clickWhenEnabled', '[data-testid="reply-prediction-learning-clear"]')
      const clearedReport = await waitForValue(
        getLearningReport,
        report => report.stats.totalSamples === 0 && report.iterations === 0,
        'Clear data did not remove reply prediction learning samples and history',
        10_000
      )
      assert.equal(clearedReport.profile.content, '')

      // Verify disabling stops style injection immediately.
      await control.command('clickWhenEnabled', '[data-testid="reply-prediction-learning-enabled"]')
      await control.command(
        'waitFor',
        '[data-testid="reply-prediction-learning-enabled"][aria-checked="false"]'
      )
      const disabledReport = await getLearningReport()
      assert.equal(disabledReport.settings.enabled, false)
      await requestExecutor(
        control,
        'runtime.text.predict_reply',
        {
          ...identity,
          requestId: 'prediction-learning-disabled',
          modelConfig: {
            model_id: MODEL,
            base_url: `${control.url}/v1`,
            api_key: API_KEY,
            api_format: 'openai-responses',
          },
        },
        modelResponseTimeoutMs
      )
      assert.ok(
        !lastPredictionPrompt.includes(CUSTOM_PREF),
        'Disabled learning still injected style preferences into prediction prompt'
      )
    },
    diagnostics() {
      return {
        normalRequests,
        predictionRequests,
        rejectedPredictions,
        learningProposeRequests,
        learningReplayRequests,
        learningJudgeRequests,
        learningFailedProposes,
        verifiedAssistantTailCount,
      }
    },
  }
}
