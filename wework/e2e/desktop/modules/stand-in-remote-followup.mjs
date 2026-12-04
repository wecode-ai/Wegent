import assert from 'node:assert/strict'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
} from './response-protocol.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'

const first = '在云机器上执行 pwd，告诉我工作目录。'
const next = '再帮我执行下 ls。'
const firstWork = 'REMOTE_FOLLOWUP_WORK_PWD'
const nextWork = 'REMOTE_FOLLOWUP_WORK_LS'
const firstDone = 'REMOTE_FOLLOWUP_PWD_DONE'
const nextDone = 'REMOTE_FOLLOWUP_LS_DONE'

/** Drive two real turns and compare the execution address and native thread. */
export function standInRemoteFollowup(deviceId) {
  let taskId
  let workingDirectory
  let completed = 0

  function model(body, latest) {
    if (latest.includes('An assistant task on the selected device has finished.')) {
      if (!taskId || !latest.includes(taskId)) return null
      assert.match(latest, /REMOTE_FOLLOWUP_(PWD|LS)_DONE/)
      return [assistantMessage(latest.includes(nextDone) ? nextDone : firstDone)]
    }
    if (latest.includes(firstWork) || latest.includes(nextWork)) {
      const followup = latest.includes(nextWork)
      const id = followup ? 'remote-ls-shell' : 'remote-pwd-shell'
      if (!requestContainsToolOutput(body, id)) {
        const cmd = followup ? 'pwd && ls' : 'pwd'
        return selectedToolCall(id, selectTool(body, 'exec_command', { cmd }))
      }
      const output = readMcpToolOutput(body, id)
      const directory = output
        .split('\n')
        .find(line => line.startsWith('/'))
        ?.trim()
      assert.ok(directory, 'The native shell must return its current directory')
      if (followup) assert.equal(directory, workingDirectory, 'ls must run in the original cwd')
      else workingDirectory = directory
      completed++
      return [assistantMessage(followup ? nextDone : firstDone)]
    }
    if (!latest.includes(first) && !latest.includes(next)) return null
    const followup = latest.includes(next)
    const toolName = followup ? 'continue_task' : 'create_task'
    const requestId = followup ? 'remote-followup-ls' : 'remote-followup-pwd'
    if (requestContainsToolOutput(body, requestId)) {
      const receipt = JSON.parse(readMcpToolOutput(body, requestId))
      assert.equal(receipt.accepted, true, JSON.stringify(receipt))
      assert.equal(receipt.deviceId, deviceId)
      assert.ok(receipt.conversationId)
      if (followup) assert.equal(receipt.taskId, taskId)
      else taskId = receipt.taskId
      return [assistantMessage('已安排执行。')]
    }
    if (followup) {
      assert.ok(JSON.stringify(body).includes('continues the exact worker taskId'))
      assert.ok(taskId)
    }
    return mcpToolRequestEvents(body, {
      toolName,
      directToolName: `mcp__wework_stand_in__${toolName}`,
      argumentsValue: followup
        ? { requestId, taskId, message: nextWork }
        : {
            requestId,
            title: 'Cloud shell follow-up',
            message: firstWork,
            execution: { deviceId },
          },
      toolCallId: requestId,
      searchCallId: `${requestId}-search`,
    }).events
  }

  return {
    model,
    async verify({ send, waitForReply, remote }) {
      const read = async () => (await remote('runtime.tasks.get', { taskId })).task
      const catalog = await remote('runtime.runner.catalog', {})
      assert.ok(
        catalog.models.some(model => model.runtime === 'codex' && model.is_default),
        'The cloud executor must have a native default to exercise model priority'
      )
      await send(first)
      await waitForReply(firstDone)
      const original = await read()
      assert.equal(original.status, 'done')
      assert.ok(original.threadId, 'The first cloud shell turn must persist a thread')
      assert.ok(
        ['user', 'group', 'public'].includes(original.runtimeHandle.modelSelection?.modelType),
        'A cloud model must win when the cloud executor also has a native model'
      )
      await send(next)
      await waitForReply(nextDone)
      const resumed = await read()
      assert.equal(resumed.status, 'done')
      assert.ok(resumed.runtimeHandle.lastTurnId)
      assert.notEqual(
        resumed.runtimeHandle.lastTurnId,
        original.runtimeHandle.lastTurnId,
        'The second native turn must persist its own completed receipt'
      )
      assert.equal(resumed.threadId, original.threadId)
      assert.equal(resumed.workspacePath, original.workspacePath)
      assert.equal(completed, 2, 'Exactly one pwd and one ls turn must execute')
    },
  }
}
