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
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  REMOTE_DOCKER_DEVICE_ID,
} from './shared.mjs'

const CREATE = 'REMOTE_CONTROL_AUTH_LIST_DEVICES'
const CONTINUE = 'REMOTE_CONTROL_AUTH_LIST_CONVERSATIONS'
const modelSelection = {
  modelName: CLOUD_PUBLIC_MODEL_NAME,
  modelType: 'public',
  options: CLOUD_PUBLIC_MODEL_OPTIONS,
}

export function createRemoteControlAuthProbe() {
  const progress = new EventEmitter()
  let step = 0
  let error

  return {
    respond(body) {
      const message = modelRequestTexts(body, 'user')
      const operation = message.includes(CONTINUE)
        ? 'list_conversations'
        : message.includes(CREATE)
          ? 'list_devices'
          : null
      if (!operation) return null

      const toolCallId = `remote-control-${operation}`
      if (!requestContainsToolOutput(body, toolCallId)) {
        return mcpToolRequestEvents(body, {
          toolName: 'invoke_capability',
          directToolName: 'mcp__wework_control__invoke_capability',
          argumentsValue: { name: operation, arguments: {} },
          searchCallId: `${toolCallId}-search`,
          toolCallId,
        }).events
      }

      try {
        const output = readMcpToolOutput(body, toolCallId)
        const result = JSON.parse(output)
        assert.ok(Array.isArray(result.items), `Remote ${operation} failed: ${output}`)
        if (operation === 'list_devices') {
          assert.ok(
            result.items.some(item => item.device_id === REMOTE_DOCKER_DEVICE_ID && item.current),
            'The device catalog must identify the Executor running the remote conversation'
          )
          step = 1
        } else {
          assert.equal(
            result.coverage?.authorized_index_complete,
            true,
            `Remote conversation coverage is incomplete: ${JSON.stringify(result.coverage)}`
          )
          step = 2
        }
      } catch (failure) {
        error = failure
      }
      progress.emit('change')
      return [assistantMessage('Remote control probe completed.')]
    },

    async verify({ request, rpc, until, timeoutMs }) {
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
      await waitForScenarioProgress(progress, read, 2, timeoutMs)
    },
  }
}
