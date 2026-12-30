import assert from 'node:assert/strict'
import { rejectModelWebSocketUpgrade } from '../modules/reject-model-upgrade.mjs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  createSingleRootLocalProject,
  selectE2EModel,
  waitForLogPattern,
} from '../modules/shared.mjs'
import {
  configureCatalogReasoning,
  selectCatalogEffort,
  verifyCatalogReasoning,
} from './codex-catalog-reasoning.mjs'
import {
  codexRequestKind,
  codexRequestMetadata,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'

const PROMPT = 'WEWORK_CATALOG_CONTEXT_500K'
const followUps = ['Astra correction one', 'Astra correction two']

async function verifyInTurnFollowUps(control, timeoutMs) {
  for (const [index, value] of followUps.entries()) {
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value })
    await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true, timeoutMs })
    await control.command('waitFor', '[data-testid="send-mode-menu-button"]', {
      visible: false,
      timeoutMs,
    })
    if (index === 0) await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
    else await control.command('clickWhenEnabled', ACTIVE_SEND_BUTTON_SELECTOR, { timeoutMs })
    await control.command('waitFor', '[data-testid="user-message-content"]', {
      text: value,
      timeoutMs,
    })
    await control.command('waitFor', '[data-testid="conversation-queue-panel"]', {
      visible: false,
      timeoutMs,
    })
  }
}

function catalogRestartCompleted(log) {
  const write =
    /app IPC request finished .* method=runtime\.codex\.catalog\.overrides\.(?:write|delete)[^\n]* ok=true/.exec(
      log
    )
  if (!write) return false
  const afterWrite = log.slice(write.index + write[0].length)
  for (const start of afterWrite.matchAll(
    /app IPC request started request_id=(\S+) method=runtime\.codex\.app_server\.restart/g
  )) {
    const pending = afterWrite.slice(start.index + start[0].length)
    const finishedAt = pending.indexOf(
      `app IPC request finished request_id=${start[1]} method=runtime.codex.app_server.restart `
    )
    if (finishedAt < 0) continue
    const finished = pending.slice(finishedAt).split('\n', 1)[0]
    if (!finished.endsWith(' ok=true')) continue
    const interval = pending.slice(0, finishedAt)
    for (const process of interval.matchAll(
      /codex shared app-server process starting process_id=(\d+)/g
    )) {
      const processStart = process.index
      const initialized = new RegExp(
        `codex shared app-server process initialized process_id=${process[1]}(?:\\s|$)`
      ).test(interval.slice(processStart))
      // Discovery may start a process before the restart handler replaces it with
      // the initialized process that loaded the written catalog.
      const prepared = interval.lastIndexOf('codex router model catalog prepared ', processStart)
      if (
        (prepared >= 0 && initialized) ||
        interval.includes('codex router model catalog served ', processStart)
      ) {
        return true
      }
    }
  }
  return false
}

export async function waitForCatalogRestart(control, executorLogPath, fromOffset) {
  const startedAt = Date.now()
  let confirmed = false
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    assert.ok(!snapshot.testIds.includes('codex-catalog-error'), snapshot.text)
    const confirmation = snapshot.testIds.includes('local-model-catalog-restart-dialog')
    if (confirmation && !confirmed) {
      await control.command(
        'clickWhenEnabled',
        '[data-testid="local-model-catalog-restart-now-button"]'
      )
      confirmed = true
    }
    const log = (await readFile(executorLogPath, 'utf8')).slice(fromOffset)
    const editorOpen = snapshot.testIds.includes('codex-catalog-editor-dialog')
    if (!confirmation && !editorOpen && catalogRestartCompleted(log)) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The saved Catalog was not loaded by a restarted Codex app-server')
}

export async function saveCatalogAndWaitForRestart(control, executorLogPath) {
  const restartLogOffset = (await readFile(executorLogPath, 'utf8')).length
  await control.command('clickWhenEnabled', '[data-testid="codex-catalog-editor-save"]')
  await waitForCatalogRestart(control, executorLogPath, restartLogOffset)
  await control.command('waitFor', '[data-testid="codex-catalog-editor-dialog"]', {
    visible: false,
  })
}

export function createCatalogContextVerification({
  workspacePath,
  modelId,
  modelResponseTimeoutMs,
  resultDir,
}) {
  let active = false
  let requests = 0
  let compactions = 0
  let heldResponse
  let expectedEffort
  let persistentRequests
  const reasoningRequests = []

  return {
    attachServer(server) {
      // The model fixture implements the HTTP Responses transport.
      server.on('upgrade', (_request, socket) => {
        rejectModelWebSocketUpgrade(server, socket)
      })
    },
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/v1/responses', '/responses', '/v1/responses/compact', '/responses/compact'].includes(
          url.pathname
        )
      ) {
        return false
      }
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const kind = codexRequestKind(body)
      if (kind === 'compaction' || url.pathname.endsWith('/compact')) {
        compactions += 1
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({ error: { message: 'Unexpected Catalog context compaction' } })
        )
        return true
      }
      const prewarm = kind === 'prewarm'
      if (persistentRequests && !prewarm) {
        // Codex keeps "persistent" in turn metadata and disables fixed effort for inference.
        const update = body.input.findLast(item => item.type === 'configuration_update')
        const metadata = codexRequestMetadata(body)
        const followUpInputs = body.input
          .filter(item => item.role === 'user')
          .flatMap(item => item.content)
          .map(part => part.text)
          .filter(text => followUps.includes(text))
        const requestIndex = persistentRequests.length + 1
        persistentRequests.push({
          turn: metadata?.turn_id,
          model: body.model,
          thread: body.client_metadata?.thread_id,
          effort: metadata?.reasoning_effort,
          inferenceEffort: update?.reasoning?.effort ?? body.reasoning?.effort,
          followUps: followUpInputs,
        })
        const id = `catalog-persistent-${requestIndex}`
        const stream = streamingTextEvents(id, id, 'final_answer')
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.write(createSse(stream.start))
        if (heldResponse) {
          await Promise.race([
            heldResponse.promise,
            new Promise(resolve => response.once('close', resolve)),
          ])
        }
        if (!response.destroyed && !response.writableEnded) {
          response.end(createSse(stream.finish))
        }
        return true
      }
      if (!prewarm) {
        assert.equal(body.model, modelId)
        // Codex resolves Ultra to Max for inference and pins the context baseline.
        const updates = body.input.filter(item => item.type === 'configuration_update')
        reasoningRequests.push({
          expectedEffort,
          baseline: body.reasoning?.effort,
          updates: updates.map(item => item.reasoning?.effort),
        })
        await writeFile(
          join(resultDir, 'codex-catalog-reasoning.json'),
          JSON.stringify(reasoningRequests, null, 2)
        )
        assert.equal(
          updates.at(-1)?.reasoning?.effort ?? body.reasoning?.effort,
          'max',
          'The real Codex request must use the Catalog inference effort for Max and Ultra'
        )
        assert.equal(body.reasoning?.effort, 'max', 'The context effort baseline must stay pinned')
        assert.ok(JSON.stringify(body).includes(PROMPT), 'Catalog task lost its conversation')
        requests += 1
      }
      const stream = streamingTextEvents(
        `catalog-context-${requests}${prewarm ? '-prewarm' : ''}`,
        prewarm ? '' : `${PROMPT} complete ${requests}`,
        'final_answer'
      )
      const completed = stream.finish.find(event => event.type === 'response.completed')
      completed.response.usage = {
        input_tokens: prewarm ? 0 : 300_000,
        input_tokens_details: null,
        output_tokens: prewarm ? 0 : 20,
        output_tokens_details: null,
        total_tokens: prewarm ? 0 : 300_020,
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(createSse(stream.start))
      if (!prewarm && heldResponse) await heldResponse.promise
      response.end(createSse(stream.finish))
      return true
    },
    async verify(control, modelLabel) {
      const edit = `[data-testid="codex-catalog-edit-openai-${modelId}"]`
      await control.command('clickWhenEnabled', edit)
      await control.command('fill', '[data-testid="local-model-context-window-input"]', {
        value: '500000',
      })
      await configureCatalogReasoning(control)
      const executorLogPath = join(resultDir, 'executor.log')
      await saveCatalogAndWaitForRestart(control, executorLogPath)
      await control.command(
        'waitFor',
        `[data-testid="codex-official-model-row-openai-${modelId}"]`,
        { text: '已自定义' }
      )
      await control.command('navigate', 'body', { value: '/' })
      await createSingleRootLocalProject(control, workspacePath, 'catalog-context-500k')
      // Opening the picker makes selectE2EModel explicitly select even the current default model.
      await control.command('clickWhenEnabled', '[data-testid="model-selector-button"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('waitFor', '[data-testid="model-selector-menu"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await selectE2EModel(control, modelId, modelLabel, '', 'openai')
      await verifyCatalogReasoning(control)
      active = true
      try {
        for (let turn = 1; turn <= 2; turn += 1) {
          expectedEffort = turn === 1 ? 'max' : 'ultra'
          await selectCatalogEffort(control, expectedEffort)
          await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
            value: `${PROMPT} turn ${turn}`,
          })
          await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true })
          const turnLogOffset = (await readFile(executorLogPath, 'utf8')).length
          await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
          await control.command('waitFor', '[data-testid="message-assistant"]', {
            text: `${PROMPT} complete ${turn}`,
            timeoutMs: modelResponseTimeoutMs,
          })
          await waitForWorkbenchDebugState(
            control,
            snapshot => snapshot.pane?.status?.isBusy === false,
            'Catalog context task did not finish'
          )
          await control.command('waitFor', '[data-testid="context-usage-indicator"]', {
            visible: true,
          })
          await control.command('hover', '[data-testid="context-usage-button"]')
          await control.command('waitFor', '[data-testid="context-usage-details"]', {
            visible: true,
            text: '475k',
          })
          assert.equal(compactions, 0, 'Catalog context was compacted at the obsolete 256k limit')
          assert.equal(requests, turn, 'The task made an unexpected model request')
          const turnLog = (await readFile(executorLogPath, 'utf8')).slice(turnLogOffset)
          assert.match(
            turnLog,
            new RegExp(
              `codex shared thread request finished [^\\n]*reasoning_effort=${expectedEffort} `
            ),
            'The selected Catalog effort must reach the real native Codex thread unchanged'
          )
        }
      } finally {
        active = false
      }
    },
    async verifyPersistentMode(control) {
      const picker = '[data-testid="model-selector-button"]'
      const toggle = '[data-testid="model-persistent-mode-toggle"]'
      const track = '[data-testid="model-control-reasoning-track"]'
      const timer = '[data-testid="persistent-working-timer"]'
      const timeoutMs = DEFAULT_STEP_TIMEOUT_MS
      persistentRequests = []
      active = true
      try {
        for (const [index, effort] of ['persistent', 'high'].entries()) {
          const before = persistentRequests.length
          await control.command('clickWhenEnabled', picker, { timeoutMs })
          await control.command('clickWhenEnabled', `${toggle}[aria-pressed="${index === 1}"]`, {
            timeoutMs,
          })
          await control.command('waitFor', `${toggle}[aria-pressed="${index === 0}"]`, {
            timeoutMs,
          })
          if (effort === 'persistent') {
            await control.command('waitFor', picker, { text: '持续', timeoutMs })
            await control.command('waitFor', track, { visible: false, timeoutMs })
          } else {
            await control.command('waitFor', `${track}[aria-valuetext="高"]`, { timeoutMs })
          }
          await control.command('press', 'body', { key: 'Escape' })
          await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
            value: `Astra turn ${index + 1}`,
          })
          await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
            enabled: true,
            timeoutMs,
          })
          await control.command('waitFor', timer, { visible: false, timeoutMs })
          heldResponse = Promise.withResolvers()
          try {
            await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
            await waitForWorkbenchDebugState(
              control,
              snapshot => persistentRequests.length === before + 1 && snapshot.pane?.status?.isBusy,
              `Astra ${effort} turn did not reach the model`
            )
            await control.command('waitFor', timer, { visible: effort === 'persistent', timeoutMs })
            if (effort === 'persistent') {
              await verifyInTurnFollowUps(control, timeoutMs)
            }
          } finally {
            heldResponse.resolve()
            heldResponse = null
          }
          await waitForWorkbenchDebugState(
            control,
            snapshot =>
              snapshot.pane?.status?.isBusy === false &&
              (effort !== 'persistent' ||
                persistentRequests
                  .slice(before)
                  .some(item => item.followUps.length === followUps.length)),
            `Astra ${effort} turn did not finish`,
            modelResponseTimeoutMs
          )
          await control.command('waitFor', '[data-testid="message-assistant"]', {
            text: `catalog-persistent-${persistentRequests.length}`,
            timeoutMs,
          })
          await control.command('waitFor', timer, { visible: false, timeoutMs })
          const turnRequests = persistentRequests.slice(before)
          if (effort === 'persistent') {
            // Native turn/steer may preempt an open model stream on each follow-up or batch them
            // into the next request within the same turn.
            assert.ok(
              turnRequests.length >= 2 && turnRequests.length <= 1 + followUps.length,
              `Expected 2..${1 + followUps.length} model requests for persistent turn, got ${turnRequests.length}`
            )
            let previousCount = 0
            for (const request of turnRequests) {
              assert.deepEqual(
                request.followUps,
                followUps.slice(0, request.followUps.length),
                'Follow-up corrections arrived out of submission order'
              )
              assert.ok(
                request.followUps.length >= previousCount,
                'Follow-up corrections regressed across requests in the same turn'
              )
              previousCount = request.followUps.length
            }
            assert.deepEqual(
              turnRequests.at(-1)?.followUps,
              followUps,
              'Expected both corrections in submission order'
            )
          } else {
            assert.equal(turnRequests.length, 1)
          }
          const { turn, thread } = turnRequests[0]
          assert.ok(thread && turn, 'Missing native Codex thread or turn id')
          if (index === 1) assert.notEqual(turn, persistentRequests[0].turn)
          for (const { followUps: _followUps, ...request } of turnRequests) {
            assert.deepEqual(request, {
              turn,
              model: 'gpt-6.3-astra',
              thread: persistentRequests[0].thread,
              effort,
              inferenceEffort: effort === 'persistent' ? 'disabled' : effort,
            })
          }
        }
      } finally {
        active = false
        persistentRequests = undefined
      }
    },
    async verifyActiveRestartProtection(control) {
      active = true
      const logPath = join(resultDir, 'executor.log')
      let releaseLogOffset
      let release
      heldResponse = {
        promise: new Promise(resolve => {
          release = resolve
        }),
      }
      const expected = requests + 1
      try {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
          value: `${PROMPT} active restart confirmation`,
        })
        await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
        await waitForWorkbenchDebugState(
          control,
          snapshot => requests === expected && snapshot.pane?.status?.isBusy === true,
          'The active Catalog confirmation fixture never entered a real model turn'
        )
        const before =
          (await readFile(logPath, 'utf8')).match(/codex shared app-server process starting /g)
            ?.length ?? 0
        const restart = JSON.parse(
          await control.command('restartLocalCodexAppServerIfIdle', 'body')
        )
        assert.equal(
          restart.restarted,
          false,
          'An active model task was restarted without confirmation'
        )
        assert.equal(restart.requiresConfirmation, true)
        assert.ok(restart.activeTaskCount > 0, JSON.stringify(restart))
        const after =
          (await readFile(logPath, 'utf8')).match(/codex shared app-server process starting /g)
            ?.length ?? 0
        assert.equal(after, before, 'The active Codex process was replaced before confirmation')
        await writeFile(
          join(resultDir, 'codex-active-restart-protection.json'),
          JSON.stringify(
            { restart, processStartsBefore: before, processStartsAfter: after },
            null,
            2
          )
        )
        await control.command('waitFor', '[data-testid="pause-response-button"]')
        releaseLogOffset = (await readFile(logPath, 'utf8')).length
      } finally {
        release()
        heldResponse = null
      }
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: `${PROMPT} complete ${expected}`,
        timeoutMs: modelResponseTimeoutMs,
      })
      await waitForWorkbenchDebugState(
        control,
        snapshot => snapshot.pane?.status?.isBusy === false,
        'The active Catalog task did not finish after declining an idle restart'
      )
      // The settled conversation starts a reply prediction on the same app-server.
      await waitForLogPattern(
        logPath,
        /app IPC request finished .* method=runtime\.text\.predict_reply .* ok=true/,
        { fromOffset: releaseLogOffset, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      )
      active = false
    },
  }
}
