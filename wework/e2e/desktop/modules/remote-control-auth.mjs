import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { mobileContinuation } from './mobile-continuation.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import {
  assistantMessage,
  codexRequestKind,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { waitForScenarioProgress } from './scenario-progress.mjs'
import {
  CLOUD_DEVICE_ID,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  REMOTE_DOCKER_DEVICE_ID,
} from './shared.mjs'

const CREATE = 'REMOTE_CONTROL_AUTH_LIST_DEVICES'
const CONTINUE = 'REMOTE_CONTROL_AUTH_LIST_CONVERSATIONS'
const CHILD = 'REMOTE_CONTROL_AUTH_CHILD'
const EXECUTION_OPTIONS = 'REMOTE_CONTROL_AUTH_LIST_EXECUTION_OPTIONS'
const EXECUTION_OPTION_KINDS = ['projects', 'models']
const modelSelection = {
  modelName: CLOUD_PUBLIC_MODEL_NAME,
  modelType: 'public',
  options: CLOUD_PUBLIC_MODEL_OPTIONS,
}

function requestTool(body, operation, targetConversation) {
  const args = {
    list_devices: { status: ['online', 'busy'] },
    list_conversations: { include_archived: true },
    read_conversation: { conversation_id: targetConversation },
    create_conversation: {
      message: CHILD,
      options: {
        deviceId: CLOUD_DEVICE_ID,
        standaloneChatWorkspace: true,
        runtime: 'codex',
        modelSelection,
      },
    },
  }
  const projectCatalog = operation === 'list_spaces'
  const toolCallId = `remote-control-${operation}`
  return mcpToolRequestEvents(body, {
    toolName: projectCatalog ? 'list_spaces' : 'invoke_capability',
    directToolName: projectCatalog
      ? 'mcp__wework_space__list_spaces'
      : 'mcp__wework_control__invoke_capability',
    argumentsValue: projectCatalog ? {} : { name: operation, arguments: args[operation] ?? {} },
    searchCallId: `${toolCallId}-search`,
    toolCallId,
  }).events
}

function assertToolResult(body, operation, projectId, transcriptMarker) {
  const output = readMcpToolOutput(body, `remote-control-${operation}`)
  const result = JSON.parse(output)
  if (operation === 'create_conversation') {
    assert.equal(result.accepted, true, `Remote ${operation} failed: ${output}`)
    assert.equal(result.device_id, CLOUD_DEVICE_ID)
    return
  }
  if (operation === 'read_conversation') {
    assert.ok(
      Array.isArray(result.messages) && JSON.stringify(result.messages).includes(transcriptMarker),
      `Remote ${operation} failed: ${output}`
    )
    return
  }

  assert.ok(Array.isArray(result.items), `Remote ${operation} failed: ${output}`)
  if (operation === 'list_devices') {
    assert.ok(
      result.items.some(item => item.device_id === REMOTE_DOCKER_DEVICE_ID && item.current),
      'The device catalog must identify the Executor running the remote conversation'
    )
  } else if (operation === 'list_conversations') {
    for (const sourceId of [CLOUD_DEVICE_ID, 'cloud_history']) {
      const source = result.coverage?.sources?.find(item => item.source_id === sourceId)
      assert.equal(
        source?.status === 'available' && source.coverage?.authorized_index_complete,
        true,
        `Remote conversation source ${sourceId} is unavailable: ${JSON.stringify(result.coverage)}`
      )
    }
  } else {
    assert.equal(
      result.coverage?.complete,
      true,
      `Remote project coverage is incomplete: ${output}`
    )
    assert.ok(
      result.items.some(item => item.space?.space_id === String(projectId)),
      'Project discovery must return the seeded cloud project'
    )
  }
}

function requestExecutionOption(body, kind, projectName) {
  const toolCallId = `remote-stand-in-options-${kind}`
  return mcpToolRequestEvents(body, {
    toolName: 'list_task_execution_options',
    directToolName: 'mcp__wework_stand_in__list_task_execution_options',
    argumentsValue:
      kind === 'projects'
        ? { kind: 'projects', deviceId: REMOTE_DOCKER_DEVICE_ID, query: projectName }
        : { kind: 'models', deviceId: REMOTE_DOCKER_DEVICE_ID },
    searchCallId: `${toolCallId}-search`,
    toolCallId,
  }).events
}

function assertExecutionOptionResult(body, kind, expected) {
  const output = readMcpToolOutput(body, `remote-stand-in-options-${kind}`)
  assert.match(output, /^\s*\{/, `Remote execution ${kind} option failed: ${output}`)
  const result = JSON.parse(output)
  if (kind === 'projects') {
    assert.ok(
      Array.isArray(result.items) &&
        result.items.some(
          item => item.key === expected.projectKey && item.name === expected.projectName
        ),
      `Remote execution projects option did not return seeded project: ${output}`
    )
    return
  }
  assert.equal(
    result.cloud_models_error,
    undefined,
    `Remote execution cloud models failed: ${output}`
  )
  assert.ok(
    Array.isArray(result.models) &&
      result.models.some(
        model =>
          model.runtime === 'codex' && model.is_default && model.model_id === expected.remoteModelId
      ),
    `Remote execution native models did not include remote default model: ${output}`
  )
  assert.ok(
    Array.isArray(result.cloud_models) &&
      result.cloud_models.some(
        model => model.source === 'cloud' && model.model_id === CLOUD_PUBLIC_MODEL_NAME
      ),
    `Remote execution cloud models did not include public cloud model: ${output}`
  )
}

async function verifyGoalContinuation({ request, rpc, until, address }) {
  const { taskId } = address
  await until(
    () => rpc('runtime.tasks.get', { taskId }),
    result => result.task?.status === 'done',
    10_000,
    'The remote conversation must be idle before starting its Goal'
  )
  const objective = 'REMOTE_CONTROL_AUTH_CONTINUATION_GOAL'
  const sent = await request('/runtime-work/send', {
    address,
    message: objective,
    clientUserMessageId: crypto.randomUUID(),
    modelSelection,
    initialGoal: { objective, status: 'active', tokenBudget: null },
  })
  assert.equal(sent.accepted, true, 'The remote Goal continuation must be accepted')
  try {
    await until(
      () => rpc('runtime.tasks.goal.get', { taskId }),
      result => result.goal?.objective === objective && result.goal.status === 'active',
      10_000,
      'The remote executor did not activate the Goal sent with the message'
    )
  } finally {
    const completed = await rpc('runtime.tasks.goal.set', { taskId, status: 'complete' })
    assert.equal(completed.goal?.status, 'complete', 'The probe must release the remote Goal')
  }
}

export function createRemoteControlAuthProbe() {
  const mobile = mobileContinuation()
  const progress = new EventEmitter()
  const optionsProgress = new EventEmitter()
  const operations = [
    'list_devices',
    'list_conversations',
    'list_spaces',
    'read_conversation',
    'create_conversation',
  ]
  let step = 0
  let error
  let expectedProject
  let targetConversation
  let transcriptMarker
  let optionsStep = 0
  let optionsError
  let expectedOptions

  return {
    handleMobileModel: mobile.handleModel,
    respond(body) {
      if (
        isReplyPredictionRequest(body) ||
        ['compaction', 'prewarm'].includes(codexRequestKind(body))
      ) {
        return null
      }
      const message = modelRequestTexts(body, 'user')
      if (message.includes(EXECUTION_OPTIONS)) {
        const kind = EXECUTION_OPTION_KINDS[optionsStep]
        if (!kind || !expectedOptions) return null
        if (!requestContainsToolOutput(body, `remote-stand-in-options-${kind}`)) {
          return requestExecutionOption(body, kind, expectedOptions.projectName)
        }
        try {
          assertExecutionOptionResult(body, kind, expectedOptions)
          optionsStep += 1
          if (optionsStep < EXECUTION_OPTION_KINDS.length) {
            return requestExecutionOption(
              body,
              EXECUTION_OPTION_KINDS[optionsStep],
              expectedOptions.projectName
            )
          }
        } catch (failure) {
          optionsError = failure
        }
        optionsProgress.emit('change')
        return [assistantMessage('Remote execution options probe completed.')]
      }
      const continued = message.includes(CONTINUE)
      if (!continued && !message.includes(CREATE)) return null
      const operation = operations[continued ? step : 0]
      if (!operation) return null

      if (!requestContainsToolOutput(body, `remote-control-${operation}`)) {
        return requestTool(body, operation, targetConversation)
      }
      try {
        assertToolResult(body, operation, expectedProject, transcriptMarker)
        step += 1
        if (continued && step < operations.length) {
          return requestTool(body, operations[step], targetConversation)
        }
      } catch (failure) {
        error = failure
      }
      progress.emit('change')
      return [assistantMessage('Remote control probe completed.')]
    },

    async verify({
      request,
      rpc,
      cloudRpc,
      until,
      timeoutMs,
      userId,
      projectId,
      workspacePath,
      expectedRemoteModelId,
      transcriptTask,
      expectedReply,
    }) {
      expectedProject = projectId
      targetConversation = `conv_${Buffer.from(JSON.stringify([transcriptTask.deviceId, transcriptTask.taskId])).toString('base64url')}`
      transcriptMarker = expectedReply
      const task = await request('/runtime-work/create', {
        schemaVersion: 2,
        deviceId: REMOTE_DOCKER_DEVICE_ID,
        standaloneChatWorkspace: true,
        runtime: 'codex',
        message: CREATE,
        modelSelection,
      })
      assert.equal(task.accepted, true, 'The remote personal conversation must start')
      assert.equal(task.deviceId, REMOTE_DOCKER_DEVICE_ID)
      const read = () => ({ step, error })
      await waitForScenarioProgress(progress, read, 1, timeoutMs)
      const address = {
        deviceId: task.deviceId,
        taskId: task.taskId,
        workspacePath: task.workspacePath,
      }
      await until(
        () => rpc('runtime.tasks.get', { taskId: task.taskId }),
        result => result.task?.status === 'done',
        timeoutMs,
        'The remote personal conversation did not finish its device catalog turn'
      )
      const continuation = await request('/runtime-work/send', {
        address,
        message: CONTINUE,
        clientUserMessageId: crypto.randomUUID(),
        modelSelection,
      })
      assert.equal(continuation.accepted, true, 'The remote personal conversation must continue')
      await waitForScenarioProgress(progress, read, operations.length, timeoutMs)

      const projectKey = `remote-exec-options-${process.pid}`
      const projectName = `Remote Exec Options ${process.pid}`
      const seeded = await rpc('runtime.projects.upsert_local', {
        projectKey,
        name: projectName,
        roots: [workspacePath],
        runtime: 'codex',
      })
      assert.equal(seeded.success, true, `Failed to seed remote project: ${JSON.stringify(seeded)}`)
      expectedOptions = { projectKey, projectName, remoteModelId: expectedRemoteModelId }
      const optionsTurn = await cloudRpc('runtime.stand_in.conversation', {
        userId,
        message: EXECUTION_OPTIONS,
      })
      assert.ok(
        optionsTurn.taskId,
        `Cloud primary stand-in conversation did not start: ${JSON.stringify(optionsTurn)}`
      )
      await waitForScenarioProgress(
        optionsProgress,
        () => ({ step: optionsStep, error: optionsError }),
        EXECUTION_OPTION_KINDS.length,
        timeoutMs
      )
      await until(
        () => cloudRpc('runtime.tasks.get', { taskId: optionsTurn.taskId }),
        result => result.task?.status === 'done',
        timeoutMs,
        'The cloud assistant did not finish listing remote execution options'
      )
      await mobile.verify({ request, rpc, until, address, modelSelection })
      await verifyGoalContinuation({ request, rpc, until, address })
    },
  }
}
