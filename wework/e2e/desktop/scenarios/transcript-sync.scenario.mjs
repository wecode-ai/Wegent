import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  PORTABLE_TURN_FORMAT,
  readPortableSegment,
} from '../../../dsh/transcript-sync/portable-segment.js'
import { verifyFeedbackRecovery } from '../modules/feedback-recovery.mjs'
import { nativeCloudAuthorizationFixture } from '../modules/native-cloud-authorization-client.mjs'
import { prepareNativeKeychainPreferences } from '../modules/native-keychain-preferences.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { startRealObjectStorage } from '../modules/real-object-storage.mjs'
import { createSse, readRequestBody, streamingTextEvents } from '../modules/response-protocol.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { waitForValue } from '../modules/wait.mjs'

const turns = [
  { prompt: 'WEWORK_E2E_HISTORY_FIRST', reply: 'WEWORK_E2E_HISTORY_FIRST_RECORDED' },
  { prompt: 'WEWORK_E2E_HISTORY_SECOND', reply: 'WEWORK_E2E_HISTORY_SECOND_RECORDED' },
]
const SYNC_DEADLINE_MS = 25_000
const selector = id => `[data-testid="${id}"]`

async function sendTurn(control, turn, timeoutMs) {
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { visible: true, timeoutMs })
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: turn.prompt })
  await control.command('waitFor', selector('send-message-button'), { enabled: true, timeoutMs })
  await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
  await control.command('waitFor', selector('message-assistant'), { text: turn.reply, timeoutMs })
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
  resultDir,
  restartDesktopApp,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
  workspacePath,
}) {
  const storage = await startRealObjectStorage(resultDir, workbenchReadyTimeoutMs)
  const modelCalls = []
  const appEnvironment = {}
  const storageProxy = await new TransportFaultProxy(storage.backendEnv.ATTACHMENT_S3_ENDPOINT, {
    preserveHost: true,
  }).start()
  let apiProxy
  let cloud
  let reader
  let transcriptId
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
    async prepareCloud({ backendUrl }) {
      apiProxy = await new TransportFaultProxy(backendUrl).start()
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = apiProxy.url
      appEnvironment.VITE_WEWORK_FEEDBACK_URL = apiProxy.url + '/api/v1/feedback'
    },
    setCloudEnvironment(value) {
      cloud = value
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = JSON.stringify(await readRequestBody(request))
      const turn = turns.findLast(({ prompt }) => body.includes(prompt))
      modelCalls.push({
        prompt: turn?.prompt ?? null,
        includesFirstReply: body.includes(turns[0].reply),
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
      await selectE2EModel(control)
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
        if (index === 0) {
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
      assert.equal(readBack[0].currentSequence, 2)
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
