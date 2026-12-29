import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { stopProcessGroup } from '../process-lifecycle.mjs'
import { DEFAULT_MODEL_ID, WORKBENCH_READY_TIMEOUT_MS, fetchJson, repoDir } from './shared.mjs'
import { withTimeout } from './wait.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { setNativeCatalogOverride } from './model-catalog-recovery.mjs'
import { interpretedImReplyEvents } from './runtime-im-question-understanding.mjs'
import { until } from './plugin-regression-fixture.mjs'
import {
  waitForBackendRuntimeTerminal,
  waitForCompletedRuntimeTaskThread,
} from './runtime-task-evidence.mjs'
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
} from './response-protocol.mjs'

const PREFIX = 'WEWORK_IM_QUESTION_'

// The six IM cases share one Backend interpreter. Requests remain sequential.
async function startQuestionFixture(cloud, userId, timeoutMs) {
  const child = spawn(
    'uv',
    ['run', '--no-sync', 'python', '../backend-rs/tests/e2e/runtime_question_reply_fixture.py'],
    {
      cwd: join(repoDir, 'backend'),
      env: {
        ...cloud.backendEnv,
        PYTHONPATH: [repoDir, await cloud.legacyFixtureRoot()].join(delimiter),
      },
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'inherit'],
    }
  )
  const lines = createInterface({ input: child.stdout })
  let sequence = 0
  const ready = Promise.withResolvers()
  ready.promise.catch(() => {})
  let readySettled = false
  let pending
  let failure
  let closing = false
  const fail = error => {
    failure ??= error
    if (!readySettled) {
      readySettled = true
      ready.reject(error)
    }
    pending?.reject(error)
  }
  child.once('error', fail)
  child.stdin.on('error', fail)
  lines.on('error', fail)
  const closed = new Promise(resolve =>
    child.once('close', (code, signal) => {
      if (!closing || code !== 0) fail(new Error(`IM question fixture exited (${signal ?? code})`))
      resolve()
    })
  )
  lines.on('line', line => {
    if (!readySettled && line === 'im-reply:ready') {
      readySettled = true
      ready.resolve()
      return
    }
    if (pending && line.startsWith(pending.prefix))
      pending.resolve(line.slice(pending.prefix.length))
  })
  return {
    async request(payload) {
      if (failure) throw failure
      assert.ok(!closing && !pending, 'Overlapping IM fixture requests')
      if (!readySettled) {
        try {
          await withTimeout(
            ready.promise,
            WORKBENCH_READY_TIMEOUT_MS,
            'IM question fixture startup timed out'
          )
        } catch (error) {
          failure ??= error
          throw error
        }
      }
      const label = `IM question fixture ${payload.operation}`
      pending = { ...Promise.withResolvers(), prefix: `im-reply:${++sequence}:` }
      let response
      try {
        child.stdin.write(JSON.stringify({ ...payload, userId, sequence }) + '\n')
        response = await withTimeout(pending.promise, timeoutMs, `${label} timed out`)
      } catch (error) {
        failure ??= error
        throw error
      } finally {
        pending = undefined
      }
      const result = JSON.parse(response)
      if (result.error) throw new Error(`${label} failed: ${result.error}`)
      return result
    },
    async close() {
      closing = true
      child.stdin.end()
      try {
        if (!failure) await withTimeout(closed, 10_000, 'IM question fixture did not exit')
        if (failure) throw failure
      } finally {
        lines.close()
        if (child.pid && child.exitCode === null && child.signalCode === null)
          await stopProcessGroup(child)
      }
    },
  }
}

async function cleanupQuestionFixture(fixture, cloud, userId, timeoutMs) {
  try {
    await fixture.close()
  } finally {
    // Restore the snapshot independently even if a message crashed or stalled the worker.
    const cleanup = await startQuestionFixture(cloud, userId, timeoutMs)
    try {
      await cleanup.request({ operation: 'cleanup' })
    } finally {
      await cleanup.close()
    }
  }
}

// Protocol integration: only the model and external DingTalk API are simulated.
export function createRuntimeImQuestions({ workspacePath, uiTimeoutMs, modelResponseTimeoutMs }) {
  let active = false
  let cloud
  let api
  let userId
  let fixture
  let standInSnapshot
  let nativeControl
  let standInTaskId
  let finishBusyResponse
  let transientSendFailed = false
  let heldQuestionText = null
  const delivered = []
  const requested = new Set()
  const pendingWaits = new Map()
  return {
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = JSON.stringify(body.input)
      if (input.includes(`${PREFIX}delivery-probe`)) {
        const id = `${PREFIX}delivery-probe`
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage(`${id}_complete`),
            responseCompleted(id),
          ])
        )
        return true
      }
      const interpreted = interpretedImReplyEvents(body)
      if (interpreted) {
        const id = `${PREFIX}stand_in_reply`
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(createSse([responseCreated(id), ...interpreted, responseCompleted(id)]))
        return true
      }
      const requestText = JSON.stringify(body)
      const mode = ['inferred-sync', 'inferred-async', 'busy-async', 'sync', 'async', 'im'].find(
        value => requestText.includes(`${PREFIX}${value}`)
      )
      if (!mode) return false
      const callId = `${PREFIX}${mode}_call`
      const answered = input.includes(`${PREFIX}${mode}_answer`)
      const result = toolOutputText(body, pendingWaits.get(mode) ?? callId)
      // The IM answer can be persisted while Code Mode still reports a running cell.
      // Drain that same call before deciding whether the original task was answered.
      const cellId = result?.match(/^Script running with cell ID (\S+)/)?.[1]
      if (!answered && cellId) {
        const waitId = `wait-${randomUUID()}`
        const wait = selectTool(body, 'wait', { cell_id: cellId, yield_time_ms: 1000 })
        pendingWaits.set(mode, waitId)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          createSse([
            responseCreated(waitId),
            ...selectedToolCall(waitId, wait),
            responseCompleted(waitId),
          ])
        )
        return true
      }
      if (mode === 'busy-async' && !answered && result !== null) {
        assert.equal(
          finishBusyResponse,
          undefined,
          'The active model request must not be duplicated'
        )
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(createSse([responseCreated(callId)]))
        let finished = false
        finishBusyResponse = () => {
          if (finished) return
          finished = true
          response.end(createSse([assistantMessage('独立工作已完成。'), responseCompleted(callId)]))
        }
        return true
      }
      const output = answered
        ? [assistantMessage(`${PREFIX}${mode}_complete`)]
        : result !== null
          ? [assistantMessage('等待用户回答。')]
          : selectedToolCall(
              callId,
              selectTool(
                body,
                mode.endsWith('sync') && !mode.endsWith('async')
                  ? 'request_user_input'
                  : 'request_user_input_async',
                mode === 'sync' || mode === 'inferred-sync'
                  ? {
                      questions: [
                        {
                          id: 'scope',
                          header: 'Scope',
                          question: `${PREFIX}${mode}_question`,
                          options: [
                            { label: '确认', description: '继续原任务' },
                            { label: '调整', description: '提供补充要求' },
                          ],
                        },
                      ],
                    }
                  : { questions: [{ title: `${PREFIX}${mode}_question`, options: ['确认'] }] }
              )
            )
      if (!answered && result === null) {
        assert.equal(requested.has(mode), false, 'The model asked the same question twice')
        requested.add(mode)
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([responseCreated(callId), ...output, responseCompleted(callId)]))
      return true
    },
    async verify(environment, control) {
      cloud = environment
      nativeControl = control
      active = true
      const user = await fetchJson(`${cloud.backendUrl}/api/users/me`, {
        headers: { Authorization: `Bearer ${cloud.authToken}` },
      })
      userId = user.id
      await setNativeCatalogOverride(
        control,
        DEFAULT_MODEL_ID,
        {
          experimental_supported_tools: ['request_user_input_async'],
        },
        uiTimeoutMs
      )
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
      const model = catalog.models.find(value => value.runtime === 'codex' && value.is_default)
      assert.ok(model, 'The real Codex model route must be configured')
      const app = await cloud.waitForConnectedAppDevice()
      const createTask = async (mode, options = {}) => {
        const taskId = `im-question-${mode}-${randomUUID()}`
        const workspace = join(workspacePath, taskId)
        await mkdir(workspace, { recursive: true })
        const created = await requestExecutor(
          control,
          'runtime.tasks.create',
          {
            taskId,
            workspacePath: workspace,
            message: `${PREFIX}${mode}`,
            title: taskId,
            ...options,
            executionRequest: {
              task_id: taskId,
              subtask_id: `${taskId}-initial`,
              user_id: userId,
              prompt: `${PREFIX}${mode}`,
              new_session: true,
              bot: [{ shell_type: 'Codex', name: 'IM question verification' }],
              model_config: {
                model_id: model.local_model_id,
                model_provider: model.provider,
                runtime_config: { codex: { use_user_config: true, configured: true } },
              },
            },
          },
          uiTimeoutMs
        )
        assert.equal(created.accepted, true, created.error)
        return taskId
      }
      api = createServer(async (req, res) => {
        try {
          const body = await readRequestBody(req)
          res.setHeader('content-type', 'application/json')
          if (req.url === '/v1.0/oauth2/accessToken') {
            assert.deepEqual(body, { appKey: 'question-ci-app', appSecret: 'question-ci-secret' })
            res.end(JSON.stringify({ accessToken: 'question-ci-access', expireIn: 7200 }))
          } else {
            assert.equal(req.url, '/v1.0/robot/oToMessages/batchSend')
            assert.deepEqual(body.userIds, ['question-ci-staff'])
            assert.equal(body.msgKey, 'sampleText')
            const text = JSON.parse(body.msgParam).content
            assert.notEqual(
              text,
              heldQuestionText,
              'A provider timeout must not hide a blocked Runtime event turn'
            )
            if (!transientSendFailed && text.includes(`${PREFIX}sync_question`)) {
              transientSendFailed = true
              heldQuestionText = text
              // Keep this provider request open while a later event must pass
              // through the same real device connection and Rust FIFO handler.
              const probeTaskId = await createTask('delivery-probe')
              await waitForBackendRuntimeTerminal(
                cloud,
                app.socket_device_id,
                probeTaskId,
                uiTimeoutMs
              )
              assert.equal(
                res.destroyed,
                false,
                'Later Runtime events must pass before IM times out'
              )
              heldQuestionText = null
              res.writeHead(503).end(JSON.stringify({ message: 'Temporary provider failure' }))
              return
            }
            const id = `question-ci-${delivered.length + 1}`
            delivered.push({ id, text })
            res.end(JSON.stringify({ processQueryKey: id }))
          }
        } catch (error) {
          api.failure = error
          res.writeHead(500).end('{}')
        }
      })
      await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
      try {
        fixture = await startQuestionFixture(cloud, userId, modelResponseTimeoutMs)
        const session = await fixture.request({
          operation: 'seed',
          apiBase: `http://127.0.0.1:${api.address().port}`,
        })
        standInSnapshot = await requestExecutor(
          control,
          'runtime.stand_in.personal.get',
          { userId },
          uiTimeoutMs
        )
        const roleId = 'im-question-context'
        const projectKey = 'im-question-context-workspace'
        await control.command('seedLocalProject', 'body', {
          value: JSON.stringify({ projectKey, name: projectKey, path: workspacePath }),
        })
        await requestExecutor(
          control,
          'runtime.stand_in.personal.save',
          {
            userId,
            settings: {
              ...standInSnapshot,
              roles: [
                ...standInSnapshot.roles,
                {
                  id: roleId,
                  name: 'IM question context',
                  enabled: true,
                  prompt: '',
                  executionDeviceId: standInSnapshot.executionDeviceId,
                  model,
                  workspace: { projectKey, workspacePath, executionMode: 'current_workspace' },
                  connections: [],
                  tags: [],
                  collaboration: {
                    enabled: false,
                    allProjects: false,
                    projects: [],
                    excludedProjects: [],
                    tags: [],
                  },
                },
              ],
            },
          },
          uiTimeoutMs
        )
        standInTaskId = `stand-in-chat-${userId}-role-${roleId}`
        await fetchJson(
          `${cloud.backendUrl}/api/im/private-sessions/${encodeURIComponent(session.sessionKey)}/stand-in`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${cloud.authToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ deviceId: standInSnapshot.executionDeviceId, roleId }),
          }
        )
        for (const mode of [
          'sync',
          'async',
          'busy-async',
          'inferred-sync',
          'inferred-async',
          'im',
        ]) {
          const synchronous = mode === 'sync' || mode === 'inferred-sync'

          if (mode === 'im') await fixture.request({ operation: 'disable' })
          const taskId = await createTask(mode, {
            ...(synchronous ? { modelOptions: { collaboration_mode: 'plan' } } : {}),
            ...(mode === 'im'
              ? {
                  source: {
                    source: 'im',
                    external_id: session.sessionKey,
                    channel_type: 'dingtalk',
                    channel_id: 779179,
                    conversation_id: 'question-ci',
                    sender_id: 'question-ci-owner',
                  },
                }
              : {}),
          })
          const message = await until(
            () => {
              assert.ifError(api.failure)
              return delivered.find(value => value.text.includes(`${PREFIX}${mode}_question`))
            },
            Boolean,
            `The ${mode} question was not delivered to IM`,
            modelResponseTimeoutMs
          )
          assert.equal(
            transientSendFailed,
            true,
            'The real delivery path must recover from a provider failure'
          )
          if (mode === 'busy-async')
            await until(
              () => Boolean(finishBusyResponse),
              Boolean,
              'The async task must continue into an active model request before the IM answer',
              modelResponseTimeoutMs
            )
          else if (!synchronous)
            await waitForCompletedRuntimeTaskThread(control, taskId, modelResponseTimeoutMs)
          if (mode.startsWith('inferred-')) {
            await fixture.request({
              operation: 'send',
              messageId: `${mode}-chat`,
              message: `${PREFIX}chat_${mode}`,
            })
            await until(
              () =>
                requestExecutor(
                  control,
                  'runtime.tasks.transcript',
                  { taskId: standInTaskId, limit: 100, includeFullContent: true },
                  uiTimeoutMs
                ),
              transcript =>
                JSON.stringify(transcript.turns).includes(`${PREFIX}chat_${mode}_complete`),
              'Unrelated IM chat must enter the actual stand-in conversation',
              modelResponseTimeoutMs
            )
            const before = await requestExecutor(
              control,
              'runtime.tasks.transcript',
              { taskId, limit: 100, includeFullContent: true },
              uiTimeoutMs
            )
            assert.equal(
              JSON.stringify(before.turns).includes(`${PREFIX}${mode}_complete`),
              false,
              'Unrelated chat must leave the original question unanswered'
            )
            await fixture.request({
              operation: 'send',
              messageId: `${mode}-answer`,
              message: `${PREFIX}interpret_${mode}`,
            })
            await until(
              () =>
                requestExecutor(
                  control,
                  'runtime.tasks.transcript',
                  { taskId: standInTaskId, limit: 100, includeFullContent: true },
                  uiTimeoutMs
                ),
              transcript =>
                JSON.stringify(transcript.turns).includes(`${PREFIX}interpreted_${mode}`),
              'The stand-in must submit the answer through its real scoped MCP tool',
              modelResponseTimeoutMs
            )
          } else {
            const sent = await fixture.request({
              operation: 'send',
              messageId: `${mode}-answer`,
              message: `${PREFIX}${mode}_answer`,
              replyTo: message.id,
            })
            assert.equal(sent.accepted, true)
            assert.ok(sent.replies.includes('已将回答提交给原任务。'), JSON.stringify(sent))
            if (mode === 'busy-async') finishBusyResponse()
          }
          await until(
            async () =>
              requestExecutor(
                control,
                'runtime.tasks.transcript',
                {
                  taskId,
                  limit: 100,
                  includeFullContent: true,
                },
                uiTimeoutMs
              ),
            transcript => JSON.stringify(transcript.turns).includes(`${PREFIX}${mode}_complete`),
            `The ${mode} IM answer did not continue its original task`,
            modelResponseTimeoutMs
          )
          const duplicate = await fixture.request({
            operation: 'send',
            messageId: `${mode}-duplicate`,
            replyTo: message.id,
            message: `${PREFIX}${mode}_answer`,
          })
          assert.equal(duplicate.accepted, true)
          assert.ok(
            duplicate.replies.some(text => text.includes('已回答')),
            JSON.stringify(duplicate)
          )
          assert.equal(
            delivered.filter(value => value.text.includes(`${PREFIX}${mode}_question`)).length,
            1
          )
        }
      } finally {
        await this.cleanup()
      }
    },
    async cleanup() {
      finishBusyResponse?.()
      active = false
      try {
        if (fixture) {
          const current = fixture
          fixture = undefined
          await cleanupQuestionFixture(current, cloud, userId, modelResponseTimeoutMs)
        }
      } finally {
        try {
          if (standInSnapshot && nativeControl) {
            const current = await requestExecutor(
              nativeControl,
              'runtime.stand_in.personal.get',
              { userId },
              uiTimeoutMs
            )
            await requestExecutor(
              nativeControl,
              'runtime.stand_in.personal.save',
              { userId, settings: { ...standInSnapshot, version: current.version } },
              uiTimeoutMs
            )
            standInSnapshot = undefined
          }
        } finally {
          if (api?.listening) {
            api.closeAllConnections()
            await new Promise(resolve => api.close(resolve))
          }
        }
      }
    },
  }
}
