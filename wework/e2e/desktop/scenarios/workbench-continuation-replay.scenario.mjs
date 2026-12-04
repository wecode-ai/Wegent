import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  handleModelMaintenanceRequest,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { waitForCompletedOwnerTaskThread } from '../modules/runtime-task-evidence.mjs'
import { waitForScenarioProgress } from '../modules/scenario-progress.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  createSingleRootLocalProject,
  openProjectConversation,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'

const controllerPrompt = 'WEWORK_REPLAY_CONTROLLER'
const controllerDone = 'Both native continuation operations were replayed'
const marker = (route, phase) => `WEWORK_REPLAY_${route.toUpperCase()}_${phase}`

function continuationReceipt(value) {
  if (typeof value === 'string') {
    try {
      return continuationReceipt(JSON.parse(value))
    } catch {
      return undefined
    }
  }
  if (!value || typeof value !== 'object') return undefined
  if (value.operation?.operation_id && typeof value.duplicate === 'boolean') return value
  return Object.values(value).map(continuationReceipt).find(Boolean)
}

async function sendPrompt(control, text, timeoutMs) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: text })
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
    {
      timeoutMs,
    }
  )
}

export function createDesktopScenario({ workspacePath, uiTimeoutMs, modelResponseTimeoutMs }) {
  let cloud
  let localProjectId
  let enabled = false
  let stage = 0
  let responseNumber = 0
  let failure
  let diagnostics
  const operations = []
  const progress = new EventEmitter()
  const strategies = {
    local: {
      async prepare(control) {
        const root = await mkdtemp(join(workspacePath, 'replay-local-'))
        await createSingleRootLocalProject(control, root, 'Continuation replay local')
        await selectE2EModel(control)
        const state = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        localProjectId = state.workbench.currentProject?.id
        assert.ok(localProjectId)
      },
      request: (control, method, params) => requestExecutor(control, method, params, uiTimeoutMs),
    },
    cloud: {
      async prepare(control) {
        const root = await mkdtemp(join(workspacePath, 'replay-cloud-'))
        await createCloudProjectFixture(control, root)
      },
      request: (_control, method, params) =>
        withCloudRuntimeRequest(cloud, rpc => rpc(method, params, CLOUD_DEVICE_ID)),
    },
  }
  const targets = Object.entries(strategies).map(([route, strategy]) => ({
    route,
    strategy,
    followUpRequests: 0,
    arguments: null,
    address: null,
    firstThread: null,
    receipt: null,
    replayOperationId: null,
  }))
  const steps = targets.flatMap(target => [
    { target, duplicate: false },
    { target, duplicate: true },
  ])

  function controllerEvents(body) {
    const callId = `replay-continue-${stage}`
    if (stage < steps.length && requestContainsToolOutput(body, callId)) {
      const { target, duplicate } = steps[stage]
      const text = readMcpToolOutput(body, callId)
      const receipt = continuationReceipt(text)
      assert.ok(receipt, `No native operation receipt for ${target.route}: ${text}`)
      assert.equal(receipt.duplicate, duplicate)
      assert.equal(receipt.operation.delivery_status, 'accepted')
      assert.equal(receipt.operation.device_id, target.address.deviceId)
      assert.equal(receipt.operation.task_id, target.address.taskId)
      assert.equal(receipt.operation.conversation_id, target.arguments.conversation_id)
      if (duplicate) {
        assert.deepEqual(receipt.operation, target.receipt)
        target.replayOperationId = receipt.operation.operation_id
      } else {
        target.receipt = receipt.operation
      }
      operations.push(receipt.operation.operation_id)
      stage += 1
      progress.emit('change')
    }
    if (stage === steps.length) return [assistantMessage(controllerDone)]
    return mcpToolRequestEvents(body, {
      toolName: 'invoke_capability',
      directToolName: 'mcp__wework_control__invoke_capability',
      argumentsValue: { name: 'continue_conversation', arguments: steps[stage].target.arguments },
      searchCallId: `replay-discovery-${stage}`,
      toolCallId: `replay-continue-${stage}`,
    }).events
  }

  return {
    requiresCloudEnvironment: true,
    setCloudEnvironment(environment) {
      cloud = environment
    },
    async handleHttp(request, response, url) {
      if (
        !enabled ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      try {
        const body = await readRequestBody(request)
        if (
          handleEmptyReplyPrediction(body, response) ||
          handleModelMaintenanceRequest(body, response)
        )
          return true
        const userText = modelRequestTexts(body, 'user')
        const target = targets.find(
          ({ route }) =>
            userText.includes(marker(route, 'INITIAL')) ||
            userText.includes(marker(route, 'FOLLOW_UP'))
        )
        let events
        if (userText.includes(controllerPrompt)) events = controllerEvents(body)
        else if (target) {
          const followUp = userText.includes(marker(target.route, 'FOLLOW_UP'))
          if (followUp) target.followUpRequests += 1
          events = [assistantMessage(marker(target.route, followUp ? 'RESUMED' : 'READY'))]
        } else throw new Error('Unexpected model request in the continuation replay checkpoint')
        const id = `workbench-replay-${++responseNumber}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      } catch (error) {
        failure = error
        progress.emit('change')
        response.writeHead(500)
        response.end(error.message)
      }
      return true
    },

    async verify(control) {
      enabled = true
      for (const target of targets) {
        await target.strategy.prepare(control)
        await sendPrompt(control, marker(target.route, 'INITIAL'), uiTimeoutMs)
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: marker(target.route, 'READY'),
          timeoutMs: modelResponseTimeoutMs,
        })
        const snapshot = await waitForWorkbenchDebugState(
          control,
          state => Boolean(state.workbench?.currentRuntimeTask?.taskId),
          'The desktop did not display the owning task address',
          uiTimeoutMs
        )
        target.address = snapshot.workbench.currentRuntimeTask
        target.firstThread = await waitForCompletedOwnerTaskThread(
          async taskId =>
            (await target.strategy.request(control, 'runtime.tasks.get', { taskId })).task,
          target.address.taskId,
          modelResponseTimeoutMs
        )
        const { deviceId, taskId } = target.address
        const conversationId = `conv_${Buffer.from(JSON.stringify([deviceId, taskId])).toString('base64url')}`
        target.arguments = {
          conversation_id: conversationId,
          message: marker(target.route, 'FOLLOW_UP'),
          request_key: `workbench-continuation-replay-${target.route}`,
        }
      }
      assert.equal(targets[1].address.deviceId, CLOUD_DEVICE_ID)
      assert.notEqual(targets[0].address.deviceId, targets[1].address.deviceId)

      await openProjectConversation(control, `[data-testid="project-row-${localProjectId}"]`)
      await selectE2EModel(control)
      await sendPrompt(control, controllerPrompt, uiTimeoutMs)
      await waitForScenarioProgress(
        progress,
        () => ({ step: stage, error: failure }),
        steps.length,
        modelResponseTimeoutMs
      )
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: controllerDone,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(stage, steps.length)
      assert.equal(new Set(operations).size, targets.length)

      for (const target of targets) {
        await control.command(
          'clickWhenEnabled',
          `[data-testid="runtime-local-task-row-${target.address.taskId}"]`,
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: marker(target.route, 'RESUMED'),
          timeoutMs: modelResponseTimeoutMs,
        })
        const threadId = await waitForCompletedOwnerTaskThread(
          async taskId =>
            (await target.strategy.request(control, 'runtime.tasks.get', { taskId })).task,
          target.address.taskId,
          modelResponseTimeoutMs
        )
        assert.equal(threadId, target.firstThread)
        const transcript = await target.strategy.request(control, 'runtime.tasks.transcript', {
          address: target.address,
        })
        const committedMessages = transcript.messages.filter(
          message =>
            message.role === 'user' && JSON.stringify(message).includes(target.arguments.message)
        ).length
        assert.equal(
          committedMessages,
          1,
          'The owning transcript must contain the replayed input exactly once'
        )
        const snapshot = await waitForWorkbenchDebugState(
          control,
          state =>
            state.workbench?.currentRuntimeTask?.taskId === target.address.taskId &&
            state.pane?.currentRuntimeTask?.taskId === target.address.taskId &&
            Array.isArray(state.pane?.queuedMessages),
          'The reopened target did not expose its queue',
          uiTimeoutMs
        )
        const queuedMessages = snapshot.pane.queuedMessages.filter(
          message => message.content === target.arguments.message
        ).length
        assert.equal(
          queuedMessages,
          0,
          'No duplicate continuation may remain queued in the reopened conversation'
        )
        assert.equal(target.followUpRequests, 1, 'A replay must not start another native turn')
        diagnostics ??= {}
        diagnostics[target.route] = {
          ...target.address,
          firstThreadId: target.firstThread,
          threadId,
          operationId: target.receipt.operation_id,
          replayOperationId: target.replayOperationId,
          requests: target.followUpRequests,
          committedMessages,
          queuedMessages,
        }
      }
    },
    passDiagnostics: () => ({ continuationReplay: diagnostics }),
  }
}
