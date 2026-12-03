import { assertFeedbackModelSnapshot } from '../modules/task-feedback-model-identity.mjs'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { inputUserMessageTexts } from '../modules/desktop-server.mjs'
import { join } from 'node:path'
import { createDesktopScenario as createCloudModelRecovery } from './cloud-model-recovery.scenario.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  fetchJson,
} from '../modules/shared.mjs'
import {
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  streamingTextEvents,
  responseCreated,
  responseCompleted,
} from '../modules/response-protocol.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import { waitForTranscriptState } from '../modules/transcript-restoration.mjs'
import { createRuntimeNotificationReconnect } from '../modules/runtime-notification-reconnect.mjs'
import { createRuntimeImQuestions } from '../modules/runtime-im-questions.mjs'
import { createCloudQuestionAttachments } from '../modules/cloud-question-attachments.mjs'
import { createCloudConsecutiveQuestions } from '../modules/cloud-consecutive-questions.mjs'
import {
  archivedTaskInteractionEvents,
  verifyCloudArchivedTaskInteractionCleanup,
} from '../modules/human-interaction-archived-task.mjs'

const PROMPT = 'WEWORK_E2E_CLOUD_STREAM_RECOVERY'
const PARTIAL = 'CLOUD_STREAM_PARTIAL'
const COMPLETED = `${PARTIAL}_COMPLETED_WHILE_DISCONNECTED`
const ASSISTANT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
const MODEL_PREFERENCE_PROMPT = 'WEWORK_E2E_CLOUD_MODEL_PREFERENCE'
const MODEL_PREFERENCE_REPLY = 'Cloud model preference reply received'
const PAUSE = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`

export async function assertSingleRecoveredCloudAnswer(control) {
  const text = await control.command('getText', ASSISTANT)
  assert.equal(text.split(COMPLETED).length - 1, 1, 'Recovery duplicated the completed answer')
}

// Extend the existing CI checkpoint without another Backend/Executor bootstrap.
// Only the model is scripted; the relay, history, task state and Electron stay real.
export function createDesktopScenario(options) {
  const existing = createCloudModelRecovery(options)
  const notifications = createRuntimeNotificationReconnect(options)
  const questions = createRuntimeImQuestions(options)
  const questionFiles = createCloudQuestionAttachments(options)
  const consecutiveQuestions = createCloudConsecutiveQuestions(options)
  const appEnvironment = { ...existing.appEnvironment }
  let cloud
  let proxy
  let active = false
  let finishModel
  let questionResponseCount = 0

  return {
    ...existing,
    appEnvironment,
    // Cloud resources use this Codex capability identity independently of their
    // public resource name and upstream model ID.
    cloudModelCatalogOverrides: [
      {
        slug: 'wework-gpt-6.1-sol',
        fields: { experimental_supported_tools: ['request_user_input_async'] },
      },
    ],
    async prepareCloud(value) {
      await existing.prepareCloud(value)
      proxy = await new TransportFaultProxy(value.backendUrl).start()
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_BACKEND_URL = proxy.url
      appEnvironment.WEWORK_SOCKET_URL = proxy.url
    },
    setCloudEnvironment(value) {
      cloud = value
      existing.setCloudEnvironment(value)
    },
    async prepareRemoteEnvironment(environment) {
      await existing.prepareRemoteEnvironment?.(environment)
      environment.appEnvironment.WEGENT_CODEX_STREAM_DEBUG = '1'
    },
    async handleHttp(request, response, url) {
      if (await questions.handleHttp(request, response, url)) return true
      if (await notifications.handleHttp(request, response, url)) return true
      if (!active) return existing.handleHttp?.(request, response, url) ?? false
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const questionResponseId = `cloud-question-${++questionResponseCount}`
      const questionEvents =
        questionFiles.respond(body) ??
        archivedTaskInteractionEvents(body) ??
        (await consecutiveQuestions.respond(body, questionResponseId))
      if (questionEvents) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          createSse([
            responseCreated(questionResponseId),
            ...questionEvents,
            responseCompleted(questionResponseId),
          ])
        )
        return true
      }
      const input = JSON.stringify(body)
      if (inputUserMessageTexts(body).at(-1)?.includes(MODEL_PREFERENCE_PROMPT)) {
        const stream = streamingTextEvents(
          'cloud-model-preference',
          MODEL_PREFERENCE_REPLY,
          'final_answer'
        )
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        const deltas = stream.chunks.map(delta => ({
          type: 'response.output_text.delta',
          item_id: stream.itemId,
          output_index: 0,
          content_index: 0,
          delta,
        }))
        response.end(createSse([...stream.start, ...deltas, ...stream.finish]))
        return true
      }
      if (!input.includes(PROMPT)) return false
      assert.equal(finishModel, undefined, 'The held cloud model request was duplicated')
      const stream = streamingTextEvents('cloud-stream-recovery', COMPLETED, 'final_answer')
      const delta = (text, offset) => ({
        type: 'response.output_text.delta',
        item_id: stream.itemId,
        output_index: 0,
        content_index: 0,
        delta: text,
        offset,
      })
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(createSse([...stream.start, delta(PARTIAL, 0)]))
      let finished = false
      finishModel = () => {
        if (finished) return
        finished = true
        response.end(
          createSse([delta(COMPLETED.slice(PARTIAL.length), PARTIAL.length), ...stream.finish])
        )
      }
      return true
    },
    async verify(control) {
      await existing.verify(control)
      // The base recovery restarts Backend and waits for the App device only.
      await cloud.waitForDevice(CLOUD_DEVICE_ID, cloud.remoteExecutorLogPath)
      active = true
      const request = (path, body) =>
        fetchJson(`${cloud.backendUrl}${path}`, {
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
          headers: {
            Authorization: `Bearer ${cloud.authToken}`,
            'Content-Type': 'application/json',
          },
        })
      try {
        const teams = await request('/api/teams?page=1&limit=100')
        assert.ok(teams.items?.[0]?.id, 'The cloud task requires a Team fixture')
        const workspacePath = join(cloud.runtimeWorkspaceRoot, `stream-recovery-${process.pid}`)
        await mkdir(workspacePath, { recursive: true })
        const task = await request('/api/runtime-work/create', {
          deviceId: CLOUD_DEVICE_ID,
          workspacePath,
          teamId: teams.items[0].id,
          runtime: 'codex',
          message: PROMPT,
          title: 'Cloud stream recovery',
          modelId: CLOUD_PUBLIC_MODEL_NAME,
          modelType: 'public',
          modelOptions: CLOUD_PUBLIC_MODEL_OPTIONS,
          modelSelection: {
            modelName: CLOUD_PUBLIC_MODEL_NAME,
            modelType: 'public',
            options: CLOUD_PUBLIC_MODEL_OPTIONS,
          },
        })
        assert.equal(task.accepted, true, `Cloud task was rejected: ${task.error}`)
        assert.ok(task.taskId, 'The cloud task has no identity')
        const address = { deviceId: CLOUD_DEVICE_ID, taskId: task.taskId, workspacePath }
        const route = new URLSearchParams({ deviceId: address.deviceId, taskId: address.taskId })
        await control.command('navigate', 'body', { value: `/runtime-tasks?${route}` })
        await control.command('waitFor', ASSISTANT, {
          text: PARTIAL,
          timeoutMs: options.modelResponseTimeoutMs,
        })
        await control.command('waitFor', PAUSE)
        assert.equal(typeof finishModel, 'function', 'The real Executor never reached the model')
        assert.ok(proxy.websockets.size > 0, 'The renderer bypassed the transport fault proxy')
        const readyCount = control.readyCount

        proxy.disconnectWebSockets(true)
        finishModel()
        const completed = await cloud.waitForRuntimeTask(address)
        // runtime-work exposes the list projection, not the native execution snapshot.
        assert.equal(completed.status, 'done', 'The cloud Executor did not complete successfully')
        assert.equal(completed.running, false, 'The cloud Executor is still running')
        assert.ok(!(await control.command('getText', ASSISTANT)).includes(COMPLETED))

        proxy.disconnectWebSockets(false)
        await control.command('waitFor', ASSISTANT, {
          text: COMPLETED,
          timeoutMs: options.modelResponseTimeoutMs,
        })
        await control.command('waitFor', PAUSE, { visible: false })
        await waitForTranscriptState(
          control,
          snapshot =>
            snapshot.pane?.currentRuntimeTask?.taskId === address.taskId &&
            snapshot.pane?.status?.isBusy === false &&
            snapshot.pane?.transcript?.loading === false,
          'Cloud recovery did not settle the mounted conversation',
          options.uiTimeoutMs
        )
        await assertSingleRecoveredCloudAnswer(control)
        assert.equal(
          await control.command(
            'getElementCount',
            `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
          ),
          '1',
          'Recovery duplicated the original user message'
        )
        assert.equal(
          Number(await control.command('getElementCount', ASSISTANT)),
          1,
          'Recovery duplicated the assistant message'
        )
        assert.equal(control.readyCount, readyCount, 'Cloud recovery required a renderer reload')
        await assertFeedbackModelSnapshot(control, address, CLOUD_PUBLIC_MODEL_NAME)
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: MODEL_PREFERENCE_PROMPT })
        await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
        await control.command('waitFor', ASSISTANT, {
          text: MODEL_PREFERENCE_REPLY,
          timeoutMs: options.modelResponseTimeoutMs,
        })
        await until(
          () => request('/api/users/me'),
          account =>
            account.preferences?.wework_recent_non_codex_model?.modelName ===
            CLOUD_PUBLIC_MODEL_NAME,
          'A real cloud conversation reply did not record its model on the account',
          10_000
        )
      } finally {
        finishModel?.()
        proxy.disconnectWebSockets(false)
        active = false
      }
      active = true
      try {
        await questionFiles.verify(cloud, control)
        await consecutiveQuestions.verify(cloud, control)
        await verifyCloudArchivedTaskInteractionCleanup(
          cloud,
          control,
          options.modelResponseTimeoutMs
        )
      } finally {
        active = false
      }
      await notifications.verify(cloud, control)
      await questions.verify(cloud, control)
    },
    async cleanup() {
      const errors = []
      for (const cleanup of [
        () => finishModel?.(),
        () => notifications.cleanup(),
        () => questions.cleanup(),
        () => proxy?.stop(),
        () => existing.cleanup?.(),
      ]) {
        try {
          await cleanup()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Cloud recovery cleanup failed')
    },
  }
}
