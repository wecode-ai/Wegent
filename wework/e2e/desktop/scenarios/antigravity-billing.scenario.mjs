import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { writeCompletion } from '../modules/antigravity-model-fixture.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { testId, until } from '../modules/plugin-regression-fixture.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { readRequestBody, REPLY_PREDICTION_PROMPT } from '../modules/response-protocol.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import { ACTIVE_COMPOSER_SELECTOR } from '../modules/shared.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  reloadMainWindow,
  reopenRuntimeConversation,
} from '../modules/workspace-flows.mjs'

const upstreamModel = 'gemini-4-argon'
const modelId = upstreamModel + '-medium'
const fixtureKey = 'desktop-fixture'
const toggle = mode => testId('antigravity-billing-' + mode)

function billingModel() {
  let requestCount = 0
  let current
  const turns = []
  const unmatchedPredictions = []
  return {
    get requestCount() {
      return requestCount
    },
    get unmatchedPredictions() {
      return unmatchedPredictions
    },
    beginTurn() {
      current = {
        prompt: 'billing-' + randomUUID(),
        marker: randomUUID(),
        requests: [],
        predictions: [],
      }
      turns.push(current)
      return current
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST') return false
      const app = url.pathname === '/v1beta/models/' + upstreamModel + ':streamGenerateContent'
      if (!app && url.pathname !== '/billing/v1/chat/completions') return false
      const body = await readRequestBody(request)
      const entries = app ? (body.contents ?? []) : (body.messages ?? [])
      const assistantRole = app ? 'model' : 'assistant'
      const lastAssistantIndex = entries.findLastIndex(entry => entry?.role === assistantRole)
      const isPredictionPrompt = entries.slice(lastAssistantIndex + 1).some(entry => {
        if (entry?.role !== 'user') return false
        const text = app
          ? (entry.parts ?? []).map(part => part.text ?? '').join('\n')
          : typeof entry.content === 'string'
            ? entry.content
            : (entry.content ?? []).map(part => part.text ?? '').join('\n')
        return text.includes(REPLY_PREDICTION_PROMPT)
      })
      if (isPredictionPrompt) {
        const history = JSON.stringify(app ? body.contents : body.messages)
        const owner = turns.findLast(turn => history.includes(turn.prompt))
        ;(owner ? owner.predictions : unmatchedPredictions).push({
          mode: app ? 'app' : 'subscription',
        })
        const predictionJson = JSON.stringify({ suggestion: null })
        if (!app) {
          writeCompletion(response, body, { content: predictionJson }, 'stop')
          return true
        }
        assert.ok(request.headers['x-goog-api-key'] === fixtureKey)
        const data = {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: predictionJson }] },
              finishReason: 'STOP',
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end('data: ' + JSON.stringify(data) + '\n\n')
        return true
      }
      const history = JSON.stringify(app ? body.contents : body.messages)
      // One prompt can trigger several requests. Only the rendered reply continues the chat.
      const turn = current && history.includes(current.prompt) ? current : undefined
      requestCount += 1
      const reply = 'reply-' + requestCount + '-' + (turn?.marker ?? randomUUID())
      turn?.requests.push({ mode: app ? 'app' : 'subscription', history, reply })
      if (!app) {
        // The CLI sends the base model to the OpenAI gateway, not the ACP effort variant.
        assert.equal(body.model, upstreamModel)
        writeCompletion(response, body, { content: reply }, 'stop')
        return true
      }
      assert.ok(request.headers['x-goog-api-key'] === fixtureKey)
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM')
      const data = {
        candidates: [
          { content: { role: 'model', parts: [{ text: reply }] }, finishReason: 'STOP', index: 0 },
        ],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify(data) + '\n\n')
      return true
    },
  }
}

export function createDesktopScenario({
  executorHome,
  workspacePath,
  restartDesktopApp,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  assert.equal(process.platform, 'darwin')
  const executable = process.env.WEWORK_E2E_ANTIGRAVITY_BINARY
  assert.ok(executable && isAbsolute(executable))
  const root = join(executorHome, 'runtime-work')
  const keychain = join(root, 'billing.keychain-db')
  const security = (operation, ...args) => {
    try {
      execFileSync('/usr/bin/security', [operation, ...args, keychain], { timeout: uiTimeoutMs })
    } catch (error) {
      throw new Error(`Keychain ${operation} failed (${error.code ?? error.status})`)
    }
  }
  const item = ['-s', 'antigravity.byok', '-a', 'sample']
  const model = billingModel()
  let created = false
  return {
    handleHttp: model.handleHttp,
    async prepareApp({ control }) {
      const config = join(root, 'antigravity-profiles', 'default', 'config')
      await mkdir(config, { recursive: true })
      await writeFile(
        join(config, 'config.json'),
        JSON.stringify({
          gateway: {
            enabled: true,
            url: control.url + '/billing',
            apiKey: 'test-only',
            wireProtocol: 'openai',
          },
          models: {
            defaultModelId: modelId,
            list: [{ modelId, maxTokens: 262144, maxOutputTokens: 8192 }],
          },
        }),
        { flag: 'wx', mode: 0o600 }
      )
      const password = randomUUID()
      security('create-keychain', '-p', password)
      created = true
      security('unlock-keychain', '-p', password)
      security(
        'add-generic-password',
        ...item,
        '-w',
        'go-keyring-base64:' + Buffer.from(fixtureKey).toString('base64'),
        '-T',
        process.env.WEWORK_E2E_EXECUTOR_BIN
      )
    },
    cleanup() {
      if (created) security('delete-keychain')
    },
    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      const provider = await requestExecutor(
        control,
        'runtime.runner.acp_provider.save',
        {
          id: 'antigravity',
          kind: 'antigravity',
          executable,
        },
        25000
      )
      assert.equal(provider.available, true)
      const project = 'Billing continuity'
      await control.command('navigate', 'body', { value: '/' })
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({ name: project, path: workspacePath }),
      })
      await reloadMainWindow(control)
      const { projectId } = await waitForSingleProjectByTitle(
        control,
        project,
        'Missing billing project',
        uiTimeoutMs
      )
      const row = testId('project-row-' + projectId)
      await control.command('hover', row)
      await control.command(
        'clickWhenEnabled',
        row + ' ' + testId('project-new-conversation-button')
      )
      await control.command('clickWhenEnabled', testId('workbench-harness-selector'))
      await control.command(
        'clickWhenEnabled',
        testId('workbench-conversation-tool-acp:antigravity')
      )
      await control.command(
        'waitFor',
        testId('model-selector-button') + '[data-model-provider-id="antigravity"]'
      )
      const submit = async prompt => {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
        await control.command('clickWhenEnabled', testId('send-message-button'))
      }
      let previousReply
      const send = async mode => {
        const turn = model.beginTurn()
        await submit(turn.prompt)
        const text = await control.command('waitFor', testId('message-assistant'), {
          text: turn.marker,
          timeoutMs: modelResponseTimeoutMs,
        })
        const matches = turn.requests.filter(request => text.includes(request.reply))
        assert.equal(matches.length, 1, 'Expected one rendered billing reply for this prompt')
        const [request] = matches
        if (previousReply)
          assert.ok(request.history.includes(previousReply), 'Missing previous assistant reply')
        await control.command('waitFor', testId('pause-response-button'), { visible: false })
        await until(
          () => turn.predictions.length,
          count => count > 0,
          `Expected reply prediction for ${mode} billing turn`,
          modelResponseTimeoutMs
        )
        assert.ok(
          turn.predictions.length >= 1,
          `Expected at least one reply prediction for ${mode} billing turn`
        )
        assert.deepEqual(
          model.unmatchedPredictions,
          [],
          'Unexpected reply prediction without matching billing turn'
        )
        for (const entry of turn.requests) assert.equal(entry.mode, mode)
        for (const entry of turn.predictions) assert.equal(entry.mode, mode)
        previousReply = request.reply
      }
      await send('subscription')
      const { taskId } = currentRuntimeTaskFromDebugSnapshot(
        JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      )
      const readTask = () => readPersistedRuntimeWorkTask(executorHome, taskId)
      const readSession = () => {
        const handle = readTask().runtime_handle
        assert.equal(
          handle.modelSelection.modelName,
          'acp:' + JSON.stringify(['antigravity', modelId])
        )
        return handle.executorSession.sessionId
      }
      const session = readSession()
      assert.ok(session)
      const settings = async mode => {
        await control.command('navigate', 'body', { value: '/settings/harnesses' })
        await control.command(
          'waitFor',
          toggle(mode) + '[data-checked]:not([aria-disabled="true"])'
        )
      }
      const reopenWithBilling = async mode => {
        const billing = await requestExecutor(
          control,
          'runtime.runner.catalog',
          { inventoryOnly: true, billingOnly: true },
          uiTimeoutMs
        )
        assert.equal(billing.antigravity_app_key, mode === 'app')
        await control.command('navigate', 'body', { value: '/' })
        await reopenRuntimeConversation(control, {
          taskId,
          row: testId('runtime-local-task-open-' + taskId),
          timeoutMs: uiTimeoutMs,
        })
      }
      const switchTo = async (mode, restart) => {
        await settings(mode === 'app' ? 'subscription' : 'app')
        await control.command('clickWhenEnabled', toggle(mode))
        await control.command(
          'waitFor',
          toggle(mode) + '[data-checked]:not([aria-disabled="true"])',
          { timeoutMs: 25000 }
        )
        if (restart) {
          await restartDesktopApp()
          await settings(mode)
        }
        await reopenWithBilling(mode)
      }
      for (const mode of ['app', 'subscription']) {
        await switchTo(mode, true)
        await send(mode)
        assert.equal(readSession(), session)
      }
      await switchTo('app', false)
      security('delete-generic-password', ...item)
      const before = model.requestCount
      await submit('Unavailable key must not use the subscription')
      await control.command('setExpanded', testId('assistant-error-details-toggle'), {
        value: 'true',
        visible: true,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', testId('assistant-error-details'), {
        text: 'Antigravity App Key is unavailable',
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        readTask().local_execution?.status,
        'failed',
        'Missing Keychain item must fail the turn'
      )
      assert.equal(model.requestCount, before)

      await settings('app')
      await control.command(
        'clickWhenEnabled',
        testId('conversation-provider-edit-antigravity_app')
      )
      const remove = testId('conversation-provider-remove')
      await control.command('clickWhenEnabled', remove)
      await control.command('clickWhenEnabled', remove)
      await control.command(
        'waitFor',
        toggle('subscription') + '[data-checked]:not([aria-disabled="true"])'
      )
      await reopenWithBilling('subscription')
      await send('subscription')
      assert.equal(readSession(), session)
    },
  }
}
