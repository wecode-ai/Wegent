import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import {
  assistantMessage,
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

export function createRemoteControlAuthProbe() {
  const progress = new EventEmitter()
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

  return {
    respond(body) {
      const message = modelRequestTexts(body, 'user')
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

    async verify({ request, rpc, until, timeoutMs, projectId, transcriptTask, expectedReply }) {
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
    },
  }
}
