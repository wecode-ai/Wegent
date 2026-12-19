import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  selectE2EModel,
  fetchJson,
  CLOUD_PUBLIC_MODEL_NAME,
  DEFAULT_STEP_TIMEOUT_MS,
  IMAGE_ARTIFACT_BASE64,
  MODEL_REQUEST_TIMEOUT_MS,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  handleModelMaintenanceRequest,
  readRequestBody,
  responseCompleted,
  responseCreated,
  functionCall,
  customToolCall,
} from '../modules/response-protocol.mjs'
import { programmaticExecTools } from '../modules/model-tool-catalog.mjs'
import {
  shellCommandResponse,
  shellCommandPollResponse,
} from '../modules/shell-command-response.mjs'
import { accountCommandResult } from '../modules/account-auth-command.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { readCloudProjectTask } from '../modules/cloud-attachment-flow.mjs'
import { findOwnedRuntimeTask } from '../modules/workspace-attachment-evidence.mjs'
import { waitForCompletedOwnerTaskThread } from '../modules/runtime-task-evidence.mjs'

const MODEL = 'custom-responses-model'
const MODEL_ID = 'responses-tool-compatibility'
const CLOUD_MODEL = 'responses-cloud-tool-compatibility'
const PROMPT = 'RESPONSES_TOOL_COMPATIBILITY'
const TOOL_OK = 'RESPONSES_SHELL_OK'
const DONE = 'RESPONSES_TOOL_COMPLETED'
const SAVED_MODEL_IMAGE = 'saved-model-context.png'
const API_KEY = 'responses-protocol-fixture-key'
const ERROR = "Unsupported custom tool: 'exec'. Only 'apply_patch' is supported."
const PROJECT_KEY = 'responses-compatibility'
const PROJECT_NAME = 'Responses compatibility'

/** Exercise the real desktop/runtime/Codex chain against a strict model protocol oracle. */
export function createDesktopScenario({
  electronUserDataDirectory,
  workspacePath,
  resultDir,
  uiTimeoutMs,
}) {
  const requests = []
  let probeRequests = 0
  let nativeProbeRequests = 0
  let round = 1
  let cloudEnvironment
  let cloudModelId
  const convertedWaitingContext = new Set()
  let inspectedCloudImage = false
  let inspectedCloudContext = false
  const cloudWorkspacePath = join(workspacePath, 'cloud-responses-compatibility')
  const artifactName = 'responses-tool-compatibility.txt'
  const artifact = join(workspacePath, artifactName)
  const cloudArtifact = join(cloudWorkspacePath, artifactName)
  async function sendRound(control) {
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: `${PROMPT} ${round}` })
    if (round === 4) {
      await control.command('pasteFile', ACTIVE_COMPOSER_SELECTOR, {
        filename: SAVED_MODEL_IMAGE,
        mimeType: 'image/png',
        value: IMAGE_ARTIFACT_BASE64,
      })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="attachment-image-preview-button"]`,
        { visible: true }
      )
    }
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
    )
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      { text: `${DONE} ${round}`, timeoutMs: MODEL_REQUEST_TIMEOUT_MS }
    )
  }
  return {
    requiresCloudEnvironment: true,
    // Prediction requests use this scenario's model key, too. The generic
    // prediction handler expects the default desktop key and would return 401.
    handlesReplyPredictions: true,
    setCloudEnvironment(cloud) {
      cloudEnvironment = cloud
    },
    async prepareCloud({ backendUrl, authToken }) {
      const cloudRequest = (path, options = {}) =>
        fetchJson(`${backendUrl}${path}`, {
          ...options,
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
        })
      await cloudRequest('/api/admin/setup-complete', { method: 'POST' })
      const catalog = await cloudRequest('/api/admin/public-models?limit=1000')
      const upstream = catalog.items.find(model => model.name === CLOUD_PUBLIC_MODEL_NAME)
      assert.ok(upstream, 'The real Backend must provide the upstream model fixture')
      const created = await cloudRequest('/api/admin/public-models', {
        method: 'POST',
        body: JSON.stringify({
          name: CLOUD_MODEL,
          namespace: 'default',
          json: {
            apiVersion: 'agent.wecode.io/v1',
            kind: 'Model',
            metadata: {
              name: CLOUD_MODEL,
              namespace: 'default',
              displayName: 'Portable Responses',
            },
            spec: {
              protocol: 'openai-responses',
              apiFormat: 'responses',
              modelType: 'llm',
              isVisible: true,
              isWeworkAvailable: true,
              modelCapabilities: { supportsImage: true },
              modelConfig: {
                env: { ...upstream.json.spec.modelConfig.env, model_id: MODEL, api_key: API_KEY },
              },
            },
          },
        }),
      })
      cloudModelId = created.id
    },
    async prepareApp() {
      const directory = join(electronUserDataDirectory, 'model-connections')
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, 'model.yml'),
        JSON.stringify({
          version: 1,
          providers: [
            {
              id: MODEL_ID,
              name: 'Responses protocol regression',
              base_url: `http://127.0.0.1:${process.env.WEWORK_E2E_MODEL_SERVER_PORT}`,
              api_format: 'openai-responses',
              request_path: '/compat/responses',
              api_key: API_KEY,
              models: [
                {
                  id: MODEL_ID,
                  model_id: MODEL,
                  codex_catalog_model_id: 'wework-gpt-6.1-sol',
                },
                {
                  id: `${MODEL_ID}-native`,
                  model_id: `${MODEL}-native`,
                  tool_profile: 'custom',
                  codex_tool_compatibility: 'native',
                  codex_catalog_model_id: 'wework-gpt-6.1-sol',
                },
              ],
            },
          ],
        }),
        { mode: 0o600 }
      )
    },
    async handleHttp(request, response, url) {
      if (!['/compat/responses', '/responses', '/v1/responses'].includes(url.pathname)) return false
      const body = await readRequestBody(request)
      if (![MODEL, `${MODEL}-native`].includes(body.model)) return false
      assert.equal(request.headers.authorization, `Bearer ${API_KEY}`)
      if (handleEmptyReplyPrediction(body, response)) return true
      if (handleModelMaintenanceRequest(body, response)) return true
      const native = body.model === `${MODEL}-native`
      if (body.tools?.some(tool => tool.name === 'wework_capability_probe')) {
        probeRequests += 1
        const id = `probe-${probeRequests}`
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            ...functionCall(
              id,
              'wework_capability_probe',
              probeRequests === 1 ? {} : { input: 'PING' }
            ),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (native && body.tools?.some(tool => tool.name === 'apply_patch')) {
        nativeProbeRequests += 1
        const id = `native-probe-${nativeProbeRequests}`
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            customToolCall(
              id,
              'apply_patch',
              '*** Begin Patch\n*** Add File: connection-probe.txt\n+PING\n*** End Patch\n'
            ),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (round === 2 || round === 5) {
        // The executor adds an empty waiting-subscription snapshot when continuing this task.
        const waitingContext = body.input.find(
          item =>
            item.type === 'message' &&
            item.role === 'user' &&
            item.content?.[0]?.text === '[tool_result without a matching tool_call]' &&
            item.content?.[1]?.text === '[]'
        )
        assert.ok(waitingContext, 'The cloud follow-up must carry the waiting snapshot as context')
        convertedWaitingContext.add(round)
      }
      const tools = programmaticExecTools(body)
      const rejected = !native && tools.some(tool => tool.type === 'custom')
      const invalidCallIndex = native
        ? body.input.findIndex(
            item =>
              item.type === 'custom_tool_call' &&
              typeof item.id === 'string' &&
              !item.id.startsWith('ctc_')
          )
        : -1
      requests.push({
        round,
        native,
        rejected,
        invalidCallIndex,
        tools: tools.map(({ type, name, namespace }) => ({ type, name, namespace })),
      })
      await writeFile(
        join(resultDir, 'responses-tool-compatibility-requests.json'),
        JSON.stringify(requests, null, 2)
      )
      if (invalidCallIndex >= 0) {
        const param = `input[${invalidCallIndex}].id`
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            error: {
              message: `Invalid '${param}': '${body.input[invalidCallIndex].id}'. Expected an ID that begins with 'ctc'.`,
              type: 'invalid_request_error',
              param,
              code: 'invalid_value',
            },
          })
        )
        return true
      }
      if (rejected) {
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            error: { message: ERROR, type: 'invalid_request_error', code: 'invalid_request_error' },
          })
        )
        return true
      }
      assert.equal(tools.length, 1, 'The model must receive the real Code Mode exec declaration')
      assert.equal(tools[0].type, native ? 'custom' : 'function')
      if (!native) assert.equal(tools[0].parameters.properties.input.type, 'string')
      const directory = round >= 4 ? cloudWorkspacePath : workspacePath
      const outputFile = round >= 4 ? cloudArtifact : artifact
      const callId = `responses-exec-${round}`
      const result = accountCommandResult(body.input, callId)
      if (!result && round === 4) {
        const turn = body.input.findLast(
          item => item.role === 'user' && item.content?.some(part => part.text?.includes(PROMPT))
        )
        const images = turn?.content.filter(part => part.type === 'input_image') ?? []
        assert.deepEqual(
          images.map(image => image.image_url),
          ['data:image/png;base64,' + IMAGE_ARTIFACT_BASE64],
          'The selected saved model must receive the cloud attachment exactly once'
        )
        inspectedCloudImage = true
      }
      if (!result && round === 5) {
        const userText = body.input
          .filter(item => item.role === 'user')
          .flatMap(item => item.content?.map(part => part.text ?? '') ?? [])
          .join('\n')
        assert.ok(
          userText.includes(PROMPT + ' 4') && userText.includes(PROMPT + ' 5'),
          'The saved cloud model must receive the original conversation and the follow-up'
        )
        inspectedCloudContext = true
      }
      let events
      if (result?.sessionId) {
        events = shellCommandPollResponse(body, result.pollId, result.sessionId)
      } else if (result) {
        assert.ok(result.output.includes(TOOL_OK), result.output)
        assert.equal(await readFile(outputFile, 'utf8'), TOOL_OK)
        const calls = body.input.filter(item => item.call_id === callId)
        assert.equal(calls[0].type, native ? 'custom_tool_call' : 'function_call')
        assert.equal(calls[0].namespace, tools[0].namespace)
        assert.equal(calls[0].name, tools[0].name)
        assert.equal(
          typeof (native ? calls[0].input : JSON.parse(calls[0].arguments).input),
          'string'
        )
        assert.equal(calls[1].type, native ? 'custom_tool_call_output' : 'function_call_output')
        events = [assistantMessage(`${DONE} ${round}`)]
      } else {
        const script =
          round === 1 || round === 4
            ? `require('node:fs').writeFileSync(${JSON.stringify(outputFile)}, ${JSON.stringify(TOOL_OK)}); console.log(${JSON.stringify(TOOL_OK)})`
            : `require('node:assert/strict').equal(require('node:fs').readFileSync(${JSON.stringify(outputFile)}, 'utf8'), ${JSON.stringify(TOOL_OK)}); console.log(${JSON.stringify(TOOL_OK)})`
        events = shellCommandResponse(
          body,
          callId,
          `node -e ${"'" + script.replaceAll("'", "'\\''") + "'"}`,
          directory
        )
        if (native) {
          // Simulate a provider whose completed custom call carries a function-call ID.
          const call = events.find(event => event.type === 'response.output_item.done').item
          assert.equal(call.type, 'custom_tool_call')
          assert.equal(call.id, `fc_${callId}`)
        }
      }
      const id = `responses-response-${requests.length}`
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const errors = []
      try {
        await control.command('navigate', 'body', { value: '/settings/personal/models' })
        await control.command('waitFor', `[data-testid="provider-row-${MODEL_ID}"]`)
        await control.command(
          'click',
          `[data-testid="provider-row-${MODEL_ID}"] [data-testid="provider-settings-section-toggle"]`
        )
        await control.command('click', `[data-testid="provider-model-edit-${MODEL_ID}"]`)
        const editor = `[data-testid="provider-model-editor-${MODEL_ID}"]`
        const compatibility = `[data-testid="provider-model-compatibility-${MODEL_ID}"]`
        await control.command('click', `${editor} [data-testid="provider-model-fields-toggle"]`)
        await control.command('waitFor', compatibility)
        assert.equal(await control.command('getValue', compatibility), 'standard')
        await control.command('click', '[data-testid="local-model-advanced-capabilities-toggle"]')
        await control.command('waitFor', '[data-testid="local-model-advanced-capabilities-dialog"]')
        assert.equal(
          await control.command(
            'getValue',
            '[data-testid="local-model-codex-tool-compatibility-select"]'
          ),
          'standard'
        )
        await control.command('click', '[data-testid="local-model-advanced-capabilities-close"]')
        const probe = '[data-testid="provider-editor-test"]'
        const probeResult = '[data-testid="provider-editor-test-result"]'
        await control.command('clickWhenEnabled', probe)
        await control.command('waitFor', `${probeResult}[role="alert"]`)
        await control.command('click', '[data-testid="provider-editor-test-error-details"]')
        await control.command('waitFor', `${probeResult}[role="alert"]`, {
          text: '连接失败',
        })
        assert.equal(probeRequests, 1, 'The invalid function arguments must be rejected')
        assert.equal(nativeProbeRequests, 1, 'Both configured tool protocols must be probed')
        await control.command('clickWhenEnabled', probe)
        await control.command('waitFor', `${probeResult}[role="status"]`)
        assert.equal(
          probeRequests,
          2,
          'Invalid arguments must fail before a valid probe can recover'
        )
        assert.equal(
          nativeProbeRequests,
          2,
          'Native probes must retain their selected tool protocol'
        )
        await control.command('click', '[data-testid="provider-editor-cancel"]')
        await control.command('navigate', 'body', { value: '/' })
        // Project creation is test setup. Seed it through the real executor so
        // native folder-picker focus cannot block the Responses check.
        await control.command('seedLocalProject', 'body', {
          value: JSON.stringify({
            projectKey: PROJECT_KEY,
            name: PROJECT_NAME,
            path: workspacePath,
          }),
        })
        await reloadMainWindow(control)
        const { projectId } = await waitForSingleProjectByTitle(
          control,
          PROJECT_NAME,
          'The Responses workspace was missing after seeding',
          uiTimeoutMs
        )
        const projectRow = `[data-testid="project-row-${projectId}"]`
        await control.command('hover', projectRow)
        await control.command(
          'clickWhenEnabled',
          `${projectRow} [data-testid="project-new-conversation-button"]`
        )
        await selectE2EModel(control, `local-model:${MODEL_ID}`, MODEL)
        for (round = 1; round <= 3; round += 1) {
          if (round === 2) {
            await reloadMainWindow(control)
            await selectE2EModel(control, CLOUD_MODEL, 'Portable Responses')
          }
          if (round === 3)
            await selectE2EModel(control, `local-model:${MODEL_ID}-native`, `${MODEL}-native`)
          await sendRound(control)
          assert.equal(await readFile(artifact, 'utf8'), TOOL_OK)
        }
        await mkdir(cloudWorkspacePath, { recursive: true })
        await createCloudProjectFixture(
          control,
          cloudWorkspacePath,
          CLOUD_MODEL,
          'Portable Responses'
        )
        let cloudAddress
        let cloudThreadId
        for (round = 4; round <= 5; round += 1) {
          await sendRound(control)
          const address = await readCloudProjectTask(control, cloudEnvironment, cloudWorkspacePath)
          // Read the native transcript through the authenticated owner route.
          const threadId = await waitForCompletedOwnerTaskThread(
            async () => {
              const work = await cloudEnvironment.runtimeWork()
              const evidence = findOwnedRuntimeTask(work, address.deviceId, address.taskId)
              if (evidence?.task.status !== 'done' || evidence.task.running !== false) return null
              assert.equal(evidence.task.workspacePath, address.workspacePath)
              const transcript = await fetchJson(
                `${cloudEnvironment.backendUrl}/api/runtime-work/transcript`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${cloudEnvironment.authToken}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify(address),
                }
              )
              assert.equal(transcript.taskId, address.taskId)
              assert.equal(transcript.workspacePath, address.workspacePath)
              assert.equal(transcript.runtime, 'codex')
              return transcript.messages.some(
                message =>
                  message.role === 'assistant' && message.content.includes(`${DONE} ${round}`)
              )
                ? transcript
                : null
            },
            address.taskId,
            DEFAULT_STEP_TIMEOUT_MS
          )
          if (cloudAddress) {
            assert.deepEqual(address, cloudAddress)
            assert.equal(threadId, cloudThreadId, 'The follow-up must reuse the cloud thread')
          }
          cloudAddress = address
          cloudThreadId = threadId
          assert.equal(await readFile(cloudArtifact, 'utf8'), TOOL_OK)
          assert.ok(
            requests.filter(request => request.round === round).length >= 2,
            'Each cloud turn must advertise the tool and return its execution result'
          )
        }
        assert.ok(inspectedCloudImage && inspectedCloudContext)
        assert.ok(requests.length >= 6, 'Local, cloud and native turns must execute real tools')
        assert.ok(requests.every(request => !request.rejected))
        assert.ok(
          requests.every(request => request.invalidCallIndex < 0),
          'The native model must accept the replayed custom tool history'
        )
        assert.deepEqual(
          [...convertedWaitingContext],
          [2, 5],
          'Both cloud-model follow-ups must convert the waiting snapshot'
        )
      } catch (error) {
        errors.push(error)
      } finally {
        if (cloudEnvironment && cloudModelId != null) {
          try {
            const deleted = await fetch(
              `${cloudEnvironment.backendUrl}/api/admin/public-models/${cloudModelId}`,
              {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${cloudEnvironment.authToken}` },
              }
            )
            assert.equal(deleted.status, 204)
          } catch (error) {
            errors.push(error)
          }
        }
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1)
        throw new AggregateError(errors, 'Responses verification and cleanup failed')
    },
    diagnostics() {
      return { requests, probeRequests, nativeProbeRequests }
    },
  }
}
