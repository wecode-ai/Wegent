import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  PORTABLE_TURN_FORMAT,
  readPortableSegment,
} from '../../../dsh/transcript-sync/portable-segment.js'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { verifyFeedbackRecovery } from '../modules/feedback-recovery.mjs'
import { nativeCloudAuthorizationFixture } from '../modules/native-cloud-authorization-client.mjs'
import { prepareNativeKeychainPreferences } from '../modules/native-keychain-preferences.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { startRealObjectStorage } from '../modules/real-object-storage.mjs'
import {
  createSse,
  localProtocolCase,
  modelMessageText,
  readRequestBody,
  responseCompleted,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { waitForValue } from '../modules/wait.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from '../modules/workspace-flows.mjs'
import {
  OPEN_CODE_MODEL_LABEL,
  OPEN_CODE_MODEL_PATH,
  prepareOpenCodeModel,
  registerOpenCodeProvider,
  writeOpenCodeText,
} from './acp-conversation.scenario.mjs'

const turns = [
  { prompt: 'WEWORK_E2E_HISTORY_FIRST', reply: 'WEWORK_E2E_HISTORY_FIRST_RECORDED' },
  { prompt: 'WEWORK_E2E_HISTORY_SECOND', reply: 'WEWORK_E2E_HISTORY_SECOND_RECORDED' },
  { prompt: 'HISTORY_THIRD_REQUEST', reply: 'HISTORY_THIRD_RECORDED' },
  { prompt: 'HISTORY_FOURTH_REQUEST', reply: 'HISTORY_FOURTH_RECORDED' },
  { prompt: 'HISTORY_ACCEPTED_SUGGESTION', reply: 'HISTORY_SUGGESTION_RECORDED' },
  { prompt: 'HISTORY_AUTO_CORRECTION', reply: 'HISTORY_CORRECTION_RECORDED' },
  { prompt: 'HISTORY_USER_FOLLOWUP', reply: 'HISTORY_FOLLOWUP_RECORDED' },
]
const reviewTurns = [
  [4, 'suggest'],
  [5, 'auto'],
]
const reviewInstruction = 'Verify the last handoff in the history sync test'
const reviewModel = 'desktop-e2e-responses-model'
const SYNC_DEADLINE_MS = 25_000
const selector = id => `[data-testid="${id}"]`

async function sendTurn(control, turn, timeoutMs) {
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { visible: true, timeoutMs })
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: turn.prompt })
  await control.command('waitFor', selector('send-message-button'), { enabled: true, timeoutMs })
  await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
  await control.command('waitFor', selector('message-assistant'), { text: turn.reply, timeoutMs })
}

function hasHandoffContext(text, from, previous) {
  if (text && typeof text === 'object') {
    return Object.values(text).some(value => hasHandoffContext(value, from, previous))
  }
  if (typeof text !== 'string') return false
  const start = text.indexOf(`<wework_portable_handoff from="${from}"`)
  const end = text.indexOf('</wework_portable_handoff>', start)
  if (start < 0 || end < 0) return false
  // The original reply includes its prompt as a prefix. Require both messages.
  const lines = text.slice(start, end).split('\n')
  return lines.includes(previous.prompt) && lines.includes(previous.reply)
}

async function settledWriterTask(control, executorHome, taskId) {
  await waitForWorkbenchDebugState(
    control,
    state =>
      currentRuntimeTaskFromDebugSnapshot(state)?.taskId === taskId &&
      state.pane?.status?.canSendQueuedMessage === true,
    'The original writer task did not settle after its reply'
  )
  const task = readPersistedRuntimeWorkTask(executorHome, taskId)
  assert.equal(task?.local_task_id, taskId)
  return task
}

async function verifySegments(control, task, expected, timeoutMs) {
  const { segments } = await requestExecutor(
    control,
    'runtime.tasks.handoff.segments',
    { taskId: task.local_task_id },
    timeoutMs
  )
  assert.deepEqual(
    segments.map(segment => [segment.runtime, segment.providerInstanceId, segment.nativeSessionId]),
    expected
  )
  const active = segments.at(-1)
  assert.equal(active.executionState, 'completed')
  assert.equal(active.segmentId, task.active_segment_id)
  assert.equal(active.providerRevision, task.runtime_handle.providerRevision)
}

async function selectLocalHistoryModel(control) {
  const model = localProtocolCase(reviewModel)
  await selectE2EModel(control, model.optionIds, model.labels)
}

async function selectHandoffTool(control, providerId) {
  const trigger = selector('model-selector-button')
  const tool = selector(
    providerId ? `workbench-conversation-tool-acp:${providerId}` : 'workbench-harness-option-codex'
  )
  await control.command('clickWhenEnabled', trigger)
  await control.command('clickWhenEnabled', tool)
  await control.command('waitFor', `${tool}[aria-pressed="true"]`, { visible: true })
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
  await control.command('waitFor', selector('model-selector-menu'), { visible: false })
  if (providerId) {
    await control.command('waitFor', `${trigger}[data-model-provider-id="${providerId}"]`, {
      text: OPEN_CODE_MODEL_LABEL,
    })
  } else {
    await selectLocalHistoryModel(control)
  }
  await control.command('waitFor', selector('pending-handoff-banner'), { visible: true })
}

async function openSyncSettings(control, timeoutMs) {
  await control.command('clickWhenEnabled', selector('settings-button'), { timeoutMs })
  await control.command('clickWhenEnabled', selector('settings-menu-button'), { timeoutMs })
  await control.command('clickWhenEnabled', selector('settings-nav-connections'), { timeoutMs })
}

async function hasPendingTurn(userDataDirectory) {
  const root = join(userDataDirectory, 'dsh-core', 'wework-transcript-accounts')
  const entries = await readdir(root, { withFileTypes: true })
  const accounts = entries.filter(entry => entry.isDirectory())
  assert.equal(accounts.length, 1, 'The writer profile must only enroll the fixture account')
  const database = new DatabaseSync(join(root, accounts[0].name, 'outbox.sqlite3'), {
    readOnly: true,
  })
  try {
    return (
      database.prepare('SELECT EXISTS(SELECT 1 FROM pending_turns) AS pending').get().pending === 1
    )
  } finally {
    database.close()
  }
}

function transcriptClient(cloud) {
  const root = `${cloud.backendUrl}/api/wework-transcripts`
  const headers = { Authorization: `Bearer ${cloud.authToken}` }
  async function request(path) {
    const response = await fetch(`${root}${path}`, { headers, signal: AbortSignal.timeout(10_000) })
    assert.ok(response.ok, `Backend transcript GET ${path} returned ${response.status}`)
    return response
  }
  const json = async path => (await request(path)).json()
  return {
    list: async () => (await json('/portable-history/page')).items,
    async verifyTurn(transcriptId, sequence, expected) {
      const base = `/${encodeURIComponent(transcriptId)}`
      const { archives } = await json(`${base}?portableArchiveSequence=${sequence}`)
      assert.equal(archives.length, 1)
      const [archive] = archives
      assert.equal(archive.format, PORTABLE_TURN_FORMAT)
      assert.equal(archive.fromSequence, sequence)
      assert.equal(archive.toSequence, sequence)
      const result = await json(`${base}/turns?after=${sequence - 1}&limit=1`)
      assert.equal(result.turns.length, 1)
      const [turn] = result.turns
      assert.equal(turn.sequence, sequence)
      assert.deepEqual(turn.payload, {}, 'Backend returned a plaintext turn')
      const { algorithm, key } = await json(`${base}/encryption-key`)
      assert.equal(algorithm, 'aes-256-gcm')
      const download = await request(`${base}/archives/${archive.id}/download`)
      const bytes = Buffer.from(await download.arrayBuffer())
      const content = readPortableSegment({
        ...archive,
        transcriptId,
        sequence,
        turnId: turn.turnId,
        bytes,
        encryptionKey: key,
      })
      assert.equal(content.userText, expected.prompt)
      assert.equal(content.assistantText, expected.reply)
      return { id: archive.id, sha256: archive.sha256 }
    },
  }
}

async function openReaderDevice(control, restartDesktopApp, resultDir, cloud, timeoutMs) {
  const home = join(resultDir, 'history-reader', 'home')
  const userData = join(resultDir, 'history-reader', 'electron-user-data')
  const executorHome = join(resultDir, 'history-reader', 'executor')
  const codexSqliteHome = join(resultDir, 'history-reader', 'codex-sqlite')
  await restartDesktopApp({
    async afterStop() {
      await mkdir(home, { recursive: true })
      await mkdir(codexSqliteHome, { recursive: true })
      await prepareNativeKeychainPreferences(home)
      await writeFile(join(home, '.zshrc'), '# Wework transcript reader fixture\n')
    },
    appEnvironmentOverrides: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'xdg-config'),
      XDG_DATA_HOME: join(home, 'xdg-data'),
      XDG_CACHE_HOME: join(home, 'xdg-cache'),
      CODEX_SQLITE_HOME: codexSqliteHome,
      WORKSPACE_ROOT: join(home, '.wegent', 'workspace'),
      WEGENT_STANDALONE_WORKSPACE_ROOT: join(home, 'Documents', 'Codex'),
      WEGENT_CODEX_HOME: join(executorHome, 'codex'),
      WEGENT_EXECUTOR_HOME: executorHome,
      WEGENT_EXECUTOR_LOG_FILE: 'executor-history-reader.log',
      WEWORK_APP_CONFIG_DIR: join(home, 'app-config'),
      WEWORK_USER_DATA_DIR: userData,
    },
    expectNewDeviceIdentity: true,
  })
  await control.command('clickWhenEnabled', selector('telemetry-consent-decline'), { timeoutMs })
  const authorization = nativeCloudAuthorizationFixture(cloud, userData, control)
  try {
    await authorization.authorize()
  } catch (error) {
    await authorization.restore()
    throw error
  }
  return { authorization, executorHome }
}

export async function createDesktopScenario({
  captureScreenshot,
  electronUserDataDirectory,
  executorHome,
  resultDir,
  restartDesktopApp,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
  workspacePath,
}) {
  const storage = await startRealObjectStorage(resultDir, workbenchReadyTimeoutMs)
  const modelCalls = []
  let reviews = 0
  const appEnvironment = {}
  const storageProxy = await new TransportFaultProxy(storage.backendEnv.ATTACHMENT_S3_ENDPOINT, {
    preserveHost: true,
  }).start()
  let apiProxy
  let cloud
  let reader
  let transcriptId

  async function verifyHandoffs(control, api) {
    const source = await settledWriterTask(control, executorHome, transcriptId)
    assert.equal(source.runtime, 'codex')
    assert.ok(source.thread_id)
    for (const { prompt } of turns.slice(0, 2)) {
      assert.ok(
        modelCalls.some(call => call.prompt === prompt && call.threadId === source.thread_id),
        'Restart must keep both original turns in the same native Codex thread'
      )
    }
    const { id: providerId } = await registerOpenCodeProvider(control)
    assert.ok(providerId)
    const expected = [['codex', undefined, source.thread_id]]
    for (const [index, runtime, provider] of [
      [2, 'acp', providerId],
      [3, 'codex', undefined],
    ]) {
      const turn = turns[index]
      await selectHandoffTool(control, provider)
      await sendTurn(control, turn, modelResponseTimeoutMs)
      const task = await settledWriterTask(control, executorHome, transcriptId)
      assert.equal(task.runtime, runtime)
      assert.equal(task.workspace_path, source.workspace_path)
      assert.equal(task.runtime_handle.providerInstanceId, provider)
      const session = provider ? task.runtime_handle.executorSession?.sessionId : task.thread_id
      assert.ok(session, `Missing the native ${runtime} session`)
      if (runtime === 'acp') assert.ok(task.runtime_handle.providerRevision)
      else assert.notEqual(session, source.thread_id, 'Returning to Codex reused its old thread')
      assert.ok(
        modelCalls.some(
          call =>
            call.prompt === turn.prompt &&
            call.runtime === runtime &&
            call.hasHandoff &&
            (runtime === 'acp' || call.threadId === session)
        ),
        `The ${runtime} model did not receive both sides of the preceding turn`
      )
      expected.push([runtime, provider, session])
      await verifySegments(control, task, expected, uiTimeoutMs)
      const sequence = index + 1
      const entries = await waitForValue(
        api.list,
        items => items.length === 1 && items[0].currentSequence === sequence,
        `The ${runtime} handoff did not append exactly turn ${sequence} to the original history`,
        SYNC_DEADLINE_MS
      )
      assert.equal(entries[0].transcriptId, transcriptId)
      await api.verifyTurn(transcriptId, sequence, turn)
    }
    await verifySupervisorTurns(control, api, expected)
  }

  async function runReview(control, rpc, mode) {
    const { supervisor } = await rpc('set', {
      instructions: reviewInstruction,
      mode,
      triggerMode: 'manual',
      reviewMode: 'fast',
      modelSelection: { modelType: 'runtime', modelName: 'local-model:desktop-e2e-responses' },
      modelConfig: {
        wework_model_kind: 'model-interface',
        upstream_api_format: 'openai-responses',
        model_id: reviewModel,
        base_url: control.url + '/v1',
      },
    })
    assert.equal(supervisor.mode, mode)
    assert.equal(supervisor.triggerMode, 'manual')
    assert.equal(supervisor.reviewMode, 'fast')
    assert.equal((await rpc('run_now')).accepted, true)
  }

  async function verifyCodexContinuation(control, api, expectedSegments, index) {
    const turn = turns[index]
    const sequence = index + 1
    const task = await settledWriterTask(control, executorHome, transcriptId)
    await verifySegments(control, task, expectedSegments, uiTimeoutMs)
    assert.deepEqual(
      modelCalls.filter(call => call.prompt === turn.prompt).map(call => call.threadId),
      [expectedSegments.at(-1)[2]],
      `Turn ${sequence} must reach the active Codex thread exactly once`
    )
    const entries = await waitForValue(
      api.list,
      items => items.length === 1 && items[0].currentSequence === sequence,
      `Turn ${sequence} did not append to the encrypted conversation after handoff`,
      SYNC_DEADLINE_MS
    )
    assert.equal(entries[0].transcriptId, transcriptId)
    await api.verifyTurn(transcriptId, sequence, turn)
  }

  async function verifySupervisorTurns(control, api, expectedSegments) {
    const rpc = (action, params = {}) =>
      requestExecutor(
        control,
        'runtime.tasks.supervisor.' + action,
        { taskId: transcriptId, ...params },
        uiTimeoutMs
      )
    const accepted = []
    for (const [index, mode] of reviewTurns) {
      const turn = turns[index]
      await runReview(control, rpc, mode)
      if (mode === 'suggest') {
        await control.command('waitFor', selector('task-supervisor-suggestion'), {
          visible: true,
          text: turn.prompt,
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.equal(reviews, 1)
        await control.command('clickWhenEnabled', selector('task-supervisor-accept-suggestion'), {
          timeoutMs: uiTimeoutMs,
        })
      }
      await control.command('waitFor', selector('message-assistant'), {
        text: turn.reply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await verifyCodexContinuation(control, api, expectedSegments, index)
      const { supervisor } = await rpc('get')
      accepted.push([turn.prompt, 'accepted'])
      assert.deepEqual(
        supervisor.suggestions.map(item => [item.message, item.status]),
        accepted
      )
      assert.equal(supervisor.consecutiveAutoCorrections, mode === 'auto' ? 1 : 0)
    }
    await sendTurn(control, turns[6], modelResponseTimeoutMs)
    await verifyCodexContinuation(control, api, expectedSegments, 6)
    const { supervisor } = await rpc('get')
    assert.equal(supervisor.mode, 'auto')
    assert.equal(supervisor.consecutiveAutoCorrections, 0)
    assert.equal(reviews, 2)
  }

  return {
    requiresCloudEnvironment: true,
    requiresNativeCloudAuthorization: true,
    requiresRemoteExecutor: false,
    backendEnv: {
      ...storage.backendEnv,
      ATTACHMENT_S3_ENDPOINT: storageProxy.url,
      WEWORK_FEEDBACK_PROJECT_ID: '900001',
    },
    appEnvironment,
    prepareApp: context => prepareOpenCodeModel(context, resultDir),
    async prepareCloud({ backendUrl }) {
      apiProxy = await new TransportFaultProxy(backendUrl).start()
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = apiProxy.url
      appEnvironment.VITE_WEWORK_FEEDBACK_URL = apiProxy.url + '/api/v1/feedback'
    },
    setCloudEnvironment(value) {
      cloud = value
    },
    async handleHttp(request, response, url) {
      if (request.method === 'POST' && url.pathname === OPEN_CODE_MODEL_PATH) {
        const body = await readRequestBody(request)
        assert.equal(body.model, 'e2e')
        assert.equal(body.stream, true)
        const title = body.messages.some(
          message =>
            message.role === 'system' &&
            modelMessageText(message).includes('You are a title generator.')
        )
        const text = modelMessageText(body.messages.findLast(message => message.role === 'user'))
        const turn = !title && text.includes(turns[2].prompt) ? turns[2] : null
        modelCalls.push({
          runtime: 'acp',
          prompt: turn?.prompt ?? null,
          hasHandoff: hasHandoffContext(text, 'codex', turns[1]),
        })
        writeOpenCodeText(response, 'history', title ? 'Conversation history' : (turn?.reply ?? ''))
        return true
      }
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const payload = await readRequestBody(request)
      const body = JSON.stringify(payload)
      if (body.includes(reviewInstruction)) {
        assert.equal(payload.model, reviewModel)
        assert.equal(payload.stream, true)
        assert.deepEqual(payload.tools, [])
        assert.ok(reviews < reviewTurns.length, 'Unexpected extra supervisor evaluation')
        const [index, mode] = reviewTurns[reviews]
        const prompt = modelMessageText(payload.input.at(-1))
        assert.ok(prompt.includes('Inspection Depth: fast'))
        assert.ok(prompt.includes(`Mode: ${mode}`))
        const { latestAiContent } = JSON.parse(prompt.split('\n').at(-1))
        assert.equal(JSON.parse(latestAiContent).content, turns[index - 1].reply)
        reviews++
        const delta = JSON.stringify({
          correction: turns[index].prompt,
          rationale: 'Confirm the reply',
        })
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            { type: 'response.output_text.delta', delta },
            responseCompleted(`history-supervisor-${reviews}`),
          ])
        )
        return true
      }
      const turn = turns.findLast(({ prompt }) => body.includes(prompt))
      if (turn === turns[0] || turn === turns[3] || turn === turns[6])
        assert.equal(payload.model, reviewModel)
      modelCalls.push({
        runtime: 'codex',
        threadId: payload.client_metadata?.thread_id,
        prompt: turn?.prompt ?? null,
        includesFirstReply: body.includes(turns[0].reply),
        hasHandoff:
          turn === turns[3] &&
          hasHandoffContext([payload.instructions, payload.input], 'acp', turns[2]),
      })
      const { start, finish } = streamingTextEvents(
        `transcript-sync-${modelCalls.length}`,
        turn?.reply ?? '',
        'final_answer'
      )
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([...start, ...finish]))
      return true
    },
    async verify(control) {
      const api = transcriptClient(cloud)
      await control.command('waitFor', selector('settings-button'), {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await ensureExperimentalFeaturesEnabled(control)
      await verifyFeedbackRecovery(control, cloud, apiProxy, storageProxy)
      await openSyncSettings(control, uiTimeoutMs)
      await control.command('waitFor', selector('transcript-sync-enabled-status'), {
        text: '同步已关闭',
        timeoutMs: uiTimeoutMs,
      })
      const transcriptRequest = request => request.path.startsWith('/api/wework-transcripts')
      assert.ok(!apiProxy.requests.some(transcriptRequest), 'Sync used the API before opt-in')
      assert.deepEqual(await api.list(), [])
      let droppedUpload
      apiProxy.rule = request => {
        if (
          !transcriptRequest(request) ||
          request.method !== 'POST' ||
          !request.path.endsWith('/segments')
        )
          return null
        if (droppedUpload) return 'disconnect'
        droppedUpload = request
        return 'drop-before-headers'
      }
      await control.command('clickWhenEnabled', selector('transcript-sync-enabled-checkbox'), {
        timeoutMs: uiTimeoutMs,
      })
      await waitForValue(
        () => control.command('getText', selector('transcript-sync-enabled-status')),
        status =>
          /同步正常|等待首次同步|Synchronization is up to date|Waiting for the first sync/i.test(
            status
          ),
        'Sync did not become ready for the authorized account',
        SYNC_DEADLINE_MS
      )
      await control.command('clickWhenEnabled', selector('settings-back-button'))
      await createSingleRootLocalProject(control, workspacePath, 'transcript-sync')
      await selectLocalHistoryModel(control)
      await sendTurn(control, turns[0], modelResponseTimeoutMs)
      const entries = await waitForValue(
        api.list,
        items => items.length === 1 && items[0].currentSequence === 1,
        'The first encrypted turn did not become available in Backend history',
        SYNC_DEADLINE_MS
      )
      transcriptId = entries[0].transcriptId
      assert.equal(entries[0].encryptedPreview, null)
      assert.ok(!JSON.stringify(entries).includes(turns[0].prompt))
      const firstArchive = await api.verifyTurn(transcriptId, 1, turns[0])
      await waitForValue(
        () => droppedUpload,
        upload => upload?.committedResponseDropped && upload.status === 200,
        'The first upload did not lose its acknowledgement after the real Backend committed',
        SYNC_DEADLINE_MS
      )
      assert.equal(await hasPendingTurn(electronUserDataDirectory), true)
      const requestsBeforeRestart = apiProxy.requests.length
      await restartDesktopApp({
        afterStop: () => {
          apiProxy.rule = () => null
        },
      })
      await waitForValue(
        async () => !(await hasPendingTurn(electronUserDataDirectory)),
        Boolean,
        'The writer did not clear the persisted turn after replay',
        SYNC_DEADLINE_MS
      )
      assert.ok(
        apiProxy.requests
          .slice(requestsBeforeRestart)
          .some(
            request =>
              request.method === 'POST' &&
              request.path === `/api/wework-transcripts/${transcriptId}/segments` &&
              request.status === 200
          )
      )
      const replayed = await api.list()
      assert.equal(replayed.length, 1)
      assert.equal(replayed[0].transcriptId, transcriptId)
      assert.equal(replayed[0].currentSequence, 1)
      assert.deepEqual(await api.verifyTurn(transcriptId, 1, turns[0]), firstArchive)

      await control.command(
        'clickWhenEnabled',
        selector(`runtime-local-task-row-${transcriptId}`),
        {
          timeoutMs: workbenchReadyTimeoutMs,
        }
      )
      await control.command('waitFor', selector('message-assistant'), {
        text: turns[0].reply,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await sendTurn(control, turns[1], modelResponseTimeoutMs)
      const continued = await waitForValue(
        api.list,
        items => items.length === 1 && items[0].currentSequence === 2,
        'The continuation did not append a second encrypted turn to the original history',
        SYNC_DEADLINE_MS
      )
      assert.equal(continued[0].transcriptId, transcriptId)
      assert.ok(modelCalls.some(call => call.prompt === turns[1].prompt && call.includesFirstReply))
      await api.verifyTurn(transcriptId, 2, turns[1])
      await verifyHandoffs(control, api)

      reader = await openReaderDevice(
        control,
        restartDesktopApp,
        resultDir,
        { authToken: cloud.authToken, backendUrl: apiProxy.url },
        workbenchReadyTimeoutMs
      )
      await ensureExperimentalFeaturesEnabled(control)
      const inferenceCount = modelCalls.filter(call => call.prompt).length
      const readerRequestStart = apiProxy.requests.length
      await control.command('navigate', 'body', { value: '/portable-history' })
      await control.command('clickWhenEnabled', selector(`portable-history-row-${transcriptId}`), {
        timeoutMs: SYNC_DEADLINE_MS,
      })
      await control.command('waitFor', selector('portable-history-detail'), {
        text: '只读历史',
        timeoutMs: uiTimeoutMs,
      })
      for (const [index, { prompt, reply }] of turns.entries()) {
        await control.command('waitFor', selector('portable-history-user-text'), {
          text: prompt,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', selector('portable-history-assistant-text'), {
          text: reply,
          timeoutMs: uiTimeoutMs,
        })
        await captureScreenshot(control, `transcript-sync-reader-turn-${index + 1}.png`, 'body')
        if (index + 1 < turns.length) {
          await control.command('clickWhenEnabled', selector('portable-history-next-turn'))
        }
      }
      assert.equal(modelCalls.filter(call => call.prompt).length, inferenceCount)
      assert.ok(!readPersistedRuntimeWorkTask(reader.executorHome, transcriptId))
      const readerWrites = apiProxy.requests
        .slice(readerRequestStart)
        .filter(request => transcriptRequest(request) && request.method !== 'GET')
      assert.deepEqual(readerWrites, [], 'Reading history must not request a write lease or upload')
      const readBack = await api.list()
      assert.equal(readBack.length, 1)
      assert.equal(readBack[0].transcriptId, transcriptId)
      assert.equal(readBack[0].currentSequence, turns.length)
    },
    diagnostics: () => ({ transcriptId, modelCalls, apiRequests: apiProxy?.requests }),
    async cleanup() {
      try {
        await reader?.authorization.restore()
      } finally {
        await Promise.all([apiProxy?.stop(), storageProxy.stop(), storage.stop()])
      }
    },
  }
}
