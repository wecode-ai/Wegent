import { verifySubagentParentGuidance } from '../modules/subagent-parent-guidance.mjs'
import { withTimeout } from '../modules/wait.mjs'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MODEL_API_KEY,
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  codexRequestKind,
  customToolCall,
  functionCall,
  handleEmptyReplyPrediction,
  handleModelMaintenanceRequest,
  isReplyPredictionRequest,
  latestModelInputText,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import {
  assertCodeModeOutput,
  assertCodeModeRequest,
  wireDeclarations,
} from '../modules/model-wire-contract.mjs'
import { programmaticInput } from '../modules/model-tool-catalog.mjs'
import { writeSseRegressionResponse } from '../modules/sse-regression-response.mjs'
import { isCollaborationSubagentRequest } from '../modules/subagent-request.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'

const CASES = [
  { id: 'responses-bridge', protocol: 'responses', api: 'openai-responses' },
  { id: 'responses-native', protocol: 'responses', api: 'openai-responses', native: true },
  { id: 'chat', protocol: 'chat', api: 'openai-chat-completions' },
  { id: 'anthropic', protocol: 'anthropic', api: 'anthropic-messages' },
]

const SUBAGENT_PROMPT = 'Use a subagent for the Anthropic Messages regression.'
const SUBAGENT_TASK = 'ANTHROPIC_SUBAGENT_TASK'
const SUBAGENT_RESULT = 'ANTHROPIC_SUBAGENT_RESULT'
const SUBAGENT_DONE = 'ANTHROPIC_SUBAGENT_DONE'
const HISTORY_ERROR_PROMPT = 'WEWORK_E2E_HISTORY_ERROR'
const HISTORY_CONTINUE_PROMPT = 'WEWORK_E2E_HISTORY_CONTINUE'
const HISTORY_CONTINUED = 'WEWORK_E2E_HISTORY_CONTINUED'
const RECOVERY_SUGGESTION = '检查恢复后的会话'
const HISTORY_RECOVERY_BUTTON = '[data-testid="assistant-error-continue-in-new-conversation"]'

async function verifyHistoryRecovery(
  control,
  timeoutMs,
  { newChatSelector, responsesModel, verifyTask }
) {
  const send = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
  await control.command('clickWhenEnabled', newChatSelector)
  await selectE2EModel(control, responsesModel.optionIds, responsesModel.labels)
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: HISTORY_ERROR_PROMPT })
  await control.command('clickWhenEnabled', send)
  await control.command('waitFor', HISTORY_RECOVERY_BUTTON, { visible: true, timeoutMs })
  const failedTask = await verifyTask?.()
  await control.command('clickWhenEnabled', HISTORY_RECOVERY_BUTTON)
  await control.command(
    'waitFor',
    `${ACTIVE_COMPOSER_SELECTOR} [data-testid^="conversation-chip-"]`,
    { text: HISTORY_ERROR_PROMPT, visible: true, timeoutMs }
  )
  // Recovery opens a fresh draft, so choose the provider which owns this test response.
  await selectE2EModel(control, responsesModel.optionIds, responsesModel.labels)
  await control.command('pasteText', ACTIVE_COMPOSER_SELECTOR, {
    value: HISTORY_CONTINUE_PROMPT,
  })
  await control.command('clickWhenEnabled', send)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: HISTORY_CONTINUED,
      timeoutMs,
    }
  )
  if (failedTask) assert.notEqual((await verifyTask()).taskId, failedTask.taskId)
}

function writeAnthropicSubagentTool(control, response, body, callId, name, input) {
  const tools = wireDeclarations(body, 'anthropic')
  const tool = tools.find(tool => tool.name === name || tool.name.endsWith(`__${name}`))
  if (tool) {
    control.writeAnthropicToolCall(response, input, callId, tool.name)
    return
  }
  const exec = assertCodeModeRequest(body, { protocol: 'anthropic' })
  control.writeAnthropicToolCall(
    response,
    { input: programmaticInput(name, input) },
    callId,
    exec.name
  )
}

function toolCall(model) {
  const artifact = `sse-regression-${model.id}.txt`
  const marker = `SSE_中文_${model.id}`
  const patch = `*** Begin Patch\n*** Add File: ${artifact}\n+${marker}\n*** End Patch`
  const cmd = process.platform === 'win32' ? `Get-Content -Raw '${artifact}'` : `cat '${artifact}'`
  return {
    artifact,
    marker,
    callId: `sse-${model.id}-exec`,
    script:
      `await tools.apply_patch(${JSON.stringify(patch)});` +
      `const result = await tools.exec_command(${JSON.stringify({ cmd, login: false })});` +
      'if (result.exit_code !== 0) throw new Error(JSON.stringify(result)); text(result.output)',
  }
}

export function createDesktopScenario({
  electronUserDataDirectory,
  workspacePath,
  resultDir,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  cloudModels,
  newChatSelector = '[data-testid="new-chat-button"]',
  verifyTask,
  readPredictionTask,
}) {
  let modelControl
  const observed = []
  const completed = new Set()
  const pendingStreams = new Map()
  const cloudChildStarted = Promise.withResolvers()
  const cloudChildRelease = Promise.withResolvers()
  const subagents = { active: false, spawned: false, child: false, done: false, waits: 0 }
  async function verifyConversationStories(control) {
    modelControl = control
    const responsesModel = cloudModels?.find(model => model.protocol === 'responses') ?? {
      optionIds: 'local-model:sse-responses-bridge',
      labels: 'sse-responses-bridge',
    }
    if (cloudModels) {
      await control.command('clickWhenEnabled', newChatSelector)
      const anthropic = cloudModels.find(model => model.protocol === 'anthropic')
      await selectE2EModel(control, anthropic.optionIds, anthropic.labels)
    }
    let guidedTask
    subagents.active = true
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: SUBAGENT_PROMPT })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
    )
    if (cloudModels) {
      try {
        await withTimeout(
          cloudChildStarted.promise,
          modelResponseTimeoutMs,
          'The cloud subagent did not reach the model'
        )
        await control.command('waitFor', '[data-testid="subagent-activity-chip"]', {
          timeoutMs: uiTimeoutMs,
        })
        guidedTask = await verifyTask()
        await verifySubagentParentGuidance(control)
      } finally {
        cloudChildRelease.resolve()
      }
    }
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      {
        text: SUBAGENT_DONE,
        timeoutMs: modelResponseTimeoutMs,
      }
    )
    assert.ok(subagents.done)
    const assistant = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
    const anchorId = 'anthropic-subagent-parent-reply'
    await control.command('markElementWithText', assistant, {
      text: SUBAGENT_DONE,
      value: anchorId,
      visible: true,
    })
    const parent = `${assistant}[data-e2e-anchor-id="${anchorId}"]`
    if (cloudModels) {
      // Guidance splits the turn. The completed reply follows the guidance,
      // while the subagent activity belongs to the preceding message.
      const environment = '[data-testid="environment-info-button"]'
      await control.command('waitFor', environment, { visible: true, timeoutMs: uiTimeoutMs })
      if (
        (await control.command('getAttribute', environment, { value: 'aria-expanded' })) === 'false'
      ) {
        await control.command('clickWhenEnabled', environment)
      }
      await control.command('clickWhenEnabled', '[data-testid="open-subagents-panel-button"]')
      await control.command('clickWhenEnabled', '[data-testid="subagent-overview-item"]')
    } else {
      const timeline = `${parent} [data-testid="final-processing-toggle"]`
      await control.command('waitFor', timeline, { timeoutMs: uiTimeoutMs })
      if (
        (await control.command('getAttribute', timeline, { value: 'aria-expanded' })) === 'false'
      ) {
        await control.command('clickWhenEnabled', timeline)
      }
      await control.command('clickWhenEnabled', `${parent} [data-testid="subagent-activity-chip"]`)
    }
    const childPanel = '[data-testid="subagent-conversation-scroll"]'
    await control.command('waitFor', childPanel, {
      text: SUBAGENT_RESULT,
      timeoutMs: uiTimeoutMs,
    })
    assert.ok(!(await control.command('getText', childPanel)).includes(SUBAGENT_DONE))
    const parentReply = await control.command(
      'getText',
      `${parent} [data-testid="assistant-message-content"]`
    )
    assert.ok(!parentReply.includes(SUBAGENT_RESULT))
    await control.command('click', '[data-testid="subagent-conversation-back"]')
    await control.command('waitFor', '[data-testid="subagent-overview-item"]', {
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      Number(await control.command('getElementCount', '[data-testid="subagent-overview-item"]')),
      1
    )
    await control.command('click', '[data-testid="right-workspace-subagents-tab-close-button"]')
    subagents.active = false
    const completedTask = await verifyTask?.()
    if (guidedTask) assert.deepEqual(completedTask, guidedTask)
    if (cloudModels) {
      await control.command('setAppPreferences', 'body', {
        value: JSON.stringify({ replyPredictionsEnabled: true }),
      })
    }
    await verifyHistoryRecovery(control, uiTimeoutMs, {
      newChatSelector,
      responsesModel,
      verifyTask,
    })
    if (cloudModels) {
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input-prediction"]`,
        { text: RECOVERY_SUGGESTION, timeoutMs: modelResponseTimeoutMs }
      )
      const address = await verifyTask()
      const task = await readPredictionTask(address)
      assert.equal(task.taskId, address.taskId)
      assert.ok(task.threadId, 'Prediction lost the native cloud thread')
      assert.ok(
        !JSON.stringify(task).includes(MODEL_API_KEY),
        'Task metadata exposed the prediction credential'
      )
    }
  }
  return {
    handlesReplyPredictions: Boolean(cloudModels),
    verifyConversationStories,
    codexConfigToml: '\n[features.multi_agent_v2]\nenabled = true\n',
    close() {
      for (const response of pendingStreams.values()) if (!response.destroyed) response.end()
      pendingStreams.clear()
    },
    async prepareApp() {
      const directory = join(electronUserDataDirectory, 'model-connections')
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, 'model.yml'),
        JSON.stringify({
          version: 1,
          providers: CASES.map(model => ({
            id: `sse-${model.id}`,
            name: `SSE ${model.id}`,
            base_url: `http://127.0.0.1:${process.env.WEWORK_E2E_MODEL_SERVER_PORT}`,
            api_format: model.api,
            request_path: `/sse-regression/${model.id}`,
            api_key: 'sse-model-fixture-key',
            models: [
              {
                id: `sse-${model.id}`,
                model_id: `sse-${model.id}`,
                codex_catalog_model_id: 'wework-gpt-6.1-sol',
                ...(model.native
                  ? { tool_profile: 'custom', codex_tool_compatibility: 'native' }
                  : {}),
              },
            ],
          })),
        }),
        { mode: 0o600 }
      )
    },
    async handleHttp(request, response, url) {
      const model = cloudModels
        ? CASES.find(
            model =>
              (model.id === 'responses-bridge' &&
                ['/v1/responses', '/responses'].includes(url.pathname)) ||
              (model.id === 'anthropic' && ['/v1/messages', '/messages'].includes(url.pathname))
          )
        : CASES.find(model => url.pathname === `/sse-regression/${model.id}`)
      if (!model || request.method !== 'POST') return false
      const body = await readRequestBody(request)
      if (
        cloudModels &&
        !cloudModels.some(row => row.protocol === model.protocol && row.modelId === body.model)
      )
        return false
      if (await modelControl?.writeNativeApprovalReview(response, body, model.protocol)) return true
      if (
        model.protocol !== 'responses' &&
        (isReplyPredictionRequest(body) ||
          ['compaction', 'prewarm'].includes(codexRequestKind(body)))
      ) {
        assert.ok(modelControl)
        modelControl.writeLocalAssistantMessage(
          response,
          model,
          JSON.stringify({ suggestion: null })
        )
        return true
      }
      if (
        cloudModels &&
        model.protocol === 'responses' &&
        isReplyPredictionRequest(body) &&
        JSON.stringify(body.input).includes(HISTORY_CONTINUED)
      ) {
        assert.equal(request.headers.authorization, 'Bearer ' + MODEL_API_KEY)
        const id = 'history-prediction'
        modelControl.writeSse(response, [
          responseCreated(id),
          assistantMessage(JSON.stringify({ suggestion: RECOVERY_SUGGESTION })),
          responseCompleted(id),
        ])
        return true
      }
      if (handleEmptyReplyPrediction(body, response)) return true
      if (handleModelMaintenanceRequest(body, response)) return true
      assert.ok(modelControl, 'Only user-submitted regression turns may reach this oracle')
      if (model.id === 'responses-bridge') {
        const latestInput = latestModelInputText(body)
        if (latestInput.includes(HISTORY_CONTINUE_PROMPT)) {
          const inputs = JSON.stringify(body.input)
          assert.ok(inputs.includes('The user explicitly referenced these Wework conversations'))
          assert.ok(
            !(body.input ?? [])
              .slice(0, -1)
              .some(
                item =>
                  item.role === 'user' &&
                  JSON.stringify(item.content).includes(HISTORY_ERROR_PROMPT)
              ),
            'A new conversation must not replay the failed conversation'
          )
          modelControl.writeSse(response, [
            responseCreated('history-recovered'),
            assistantMessage(HISTORY_CONTINUED),
            responseCompleted('history-recovered'),
          ])
          return true
        }
        if (latestInput.includes(HISTORY_ERROR_PROMPT)) {
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(
            JSON.stringify({
              error: {
                type: 'invalid_request_error',
                message: 'No tool output found for tool call call_history_e2e.',
              },
            })
          )
          return true
        }
      }
      if (subagents.active && model.protocol === 'anthropic') {
        if (isCollaborationSubagentRequest(request.headers)) {
          assert.ok(
            body.system?.includes(
              `Message Type: NEW_TASK\nTask name: /root/sse_worker\nSender: /root\nPayload:\n${SUBAGENT_TASK}`
            ),
            'The child task must reach the Anthropic system field'
          )
          if (cloudModels) {
            cloudChildStarted.resolve()
            await cloudChildRelease.promise
          }
          subagents.child = true
          modelControl.writeAnthropicMessage(response, SUBAGENT_RESULT)
        } else if (!subagents.spawned) {
          assert.ok(JSON.stringify(body.messages).includes(SUBAGENT_PROMPT))
          subagents.spawned = true
          writeAnthropicSubagentTool(
            modelControl,
            response,
            body,
            'anthropic-spawn',
            'spawn_agent',
            {
              task_name: 'sse_worker',
              message: SUBAGENT_TASK,
              fork_turns: 'none',
            }
          )
        } else if (
          body.system?.includes(
            `Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/sse_worker\nPayload:\n${SUBAGENT_RESULT}`
          )
        ) {
          assert.ok(subagents.child)
          subagents.done = true
          modelControl.writeAnthropicMessage(response, SUBAGENT_DONE)
        } else {
          assert.ok(
            ++subagents.waits <= 2,
            'The worker completion must reach the Anthropic system field'
          )
          writeAnthropicSubagentTool(
            modelControl,
            response,
            body,
            `anthropic-wait-${subagents.waits}`,
            'wait_agent',
            {
              timeout_ms: 60000,
            }
          )
        }
        return true
      }
      if (cloudModels) return false
      const call = toolCall(model)
      const declarations = wireDeclarations(body, model.protocol)
      const exec = declarations.filter(tool => ['exec', 'functions__exec'].includes(tool.name))
      assert.equal(exec.length, 1, 'The real Codex Code Mode entrypoint must remain available')
      if (model.protocol === 'responses')
        assert.equal(exec[0].type, model.native ? 'custom' : 'function')
      let succeeded = false
      if (observed.some(row => row.id === model.id)) {
        assertCodeModeOutput(body, model.protocol, call)
        assert.equal(
          (await readFile(join(workspacePath, call.artifact), 'utf8')).trim(),
          call.marker
        )
        succeeded = true
        const previous = pendingStreams.get(model.id)
        if (previous && !previous.destroyed) previous.end()
        pendingStreams.delete(model.id)
      }
      observed.push({ id: model.id, succeeded })
      await writeFile(join(resultDir, 'model-sse-parsing.json'), JSON.stringify(observed, null, 2))
      const endStream = model.protocol !== 'responses' || succeeded
      if (!endStream) pendingStreams.set(model.id, response)
      await writeSseRegressionResponse(
        response,
        sink => {
          if (model.protocol === 'responses') {
            const events = succeeded
              ? [assistantMessage(`SSE_COMPLETED_${model.id}`)]
              : exec[0].type === 'custom'
                ? [customToolCall(call.callId, exec[0].name, call.script)]
                : functionCall(call.callId, exec[0].name, { input: call.script })
            if (exec[0].namespace)
              for (const event of events) if (event.item) event.item.namespace = exec[0].namespace
            modelControl.writeSse(sink, [
              responseCreated(`${call.callId}-${succeeded ? 'done' : 'call'}`),
              ...events,
              responseCompleted(`${call.callId}-${succeeded ? 'done' : 'call'}`),
            ])
          } else if (model.protocol === 'chat') {
            if (succeeded) modelControl.writeChatMessage(sink, `SSE_COMPLETED_${model.id}`)
            else
              modelControl.writeChatToolCall(
                sink,
                { input: call.script },
                call.callId,
                exec[0].name
              )
          } else if (succeeded)
            modelControl.writeAnthropicMessage(sink, `SSE_COMPLETED_${model.id}`)
          else
            modelControl.writeAnthropicToolCall(
              sink,
              { input: call.script },
              call.callId,
              exec[0].name
            )
        },
        model.protocol,
        { endStream }
      )
      if (succeeded) completed.add(model.id)
      return true
    },
    async verify(control) {
      modelControl = control
      await createSingleRootLocalProject(control, workspacePath, 'SSE parsing regression')
      for (const model of CASES) {
        await selectE2EModel(control, `local-model:sse-${model.id}`, `sse-${model.id}`)
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
          value: `SSE_REGRESSION_${model.id}`,
        })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
        )
        await waitForValue(
          () => completed.has(model.id),
          Boolean,
          `The ${model.id} tool round trip did not finish its SSE response`,
          30_000
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          { text: `SSE_COMPLETED_${model.id}`, timeoutMs: modelResponseTimeoutMs }
        )
        assert.ok(
          completed.has(model.id),
          'Completion requires a real tool result and the on-disk artifact'
        )
      }
      assert.equal(
        observed.length,
        CASES.length * 2,
        'Each case must execute exactly one successful tool call'
      )
      assert.equal(
        pendingStreams.size,
        0,
        'Tool results must arrive before the model closes its stream'
      )
      await verifyConversationStories(control)
    },
    diagnostics() {
      return { observed, completed: [...completed], subagents }
    },
  }
}
