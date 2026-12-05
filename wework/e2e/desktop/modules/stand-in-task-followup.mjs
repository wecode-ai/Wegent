import assert from 'node:assert/strict'
import { accountCommandResult } from './account-auth-command.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
} from './response-protocol.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { shellCommandPollResponse } from './shell-command-response.mjs'
import { waitForValue } from './wait.mjs'

export function standInTaskFollowup({
  name,
  deviceId,
  first,
  next,
  matchDelivery,
  verifyReceipt,
  verifyDelivery,
  reportDelivery,
  verifySourceContext,
  verifyInitialTask,
}) {
  const firstWork = 'TASK_FOLLOWUP_' + name + '_WORK_PWD'
  const nextWork = 'TASK_FOLLOWUP_' + name + '_WORK_LS'
  const firstDone = 'TASK_FOLLOWUP_' + name + '_PWD_DONE'
  const nextDone = 'TASK_FOLLOWUP_' + name + '_LS_DONE'
  const initialCall = name + '-followup-pwd'
  const nextCall = name + '-followup-ls'
  let taskId
  let workingDirectory
  let completed = 0

  function model(body, latest) {
    if (taskId && matchDelivery(latest, taskId)) {
      assert.ok(completed === 1 || completed === 2, 'A reported task must have executed')
      if (reportDelivery) return reportDelivery(body)
      const result = completed === 2 ? nextDone : firstDone
      verifyDelivery?.(latest, result)
      return [assistantMessage(result)]
    }
    if (latest.includes(firstWork) || latest.includes(nextWork)) {
      const followup = latest.includes(nextWork)
      const id = (followup ? nextCall : initialCall) + '-shell'
      const result = accountCommandResult(body.input, id)
      if (!result) {
        const cmd = followup ? 'pwd && ls' : 'pwd'
        return selectedToolCall(id, selectTool(body, 'exec_command', { cmd }))
      }
      if (result.sessionId) {
        return shellCommandPollResponse(body, result.pollId, result.sessionId)
      }
      assert.match(result.output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
      const directory = result.output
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
    const requestId = followup ? nextCall : initialCall
    if (requestContainsToolOutput(body, requestId)) {
      const receipt = JSON.parse(readMcpToolOutput(body, requestId))
      assert.equal(receipt.accepted, true, JSON.stringify(receipt))
      assert.equal(receipt.deviceId, deviceId())
      assert.ok(receipt.taskId)
      verifyReceipt(receipt)
      if (followup) assert.equal(receipt.taskId, taskId)
      else taskId = receipt.taskId
      return [assistantMessage('已安排执行。')]
    }
    if (followup) {
      verifySourceContext?.(body)
      assert.ok(taskId)
    }
    return mcpToolRequestEvents(body, {
      toolName,
      directToolName: `mcp__wework_stand_in__${toolName}`,
      argumentsValue: followup
        ? { requestId, taskId, message: nextWork }
        : {
            requestId,
            title: name + ' shell follow-up',
            message: firstWork,
            execution: { deviceId: deviceId() },
          },
      toolCallId: requestId,
      searchCallId: `${requestId}-search`,
    }).events
  }

  return {
    model,
    async verify({ send, waitForReply, rpc, modelResponseTimeoutMs }) {
      const read = async () => (await rpc('runtime.tasks.get', { taskId })).task
      async function verifyPersistedReply(task, marker) {
        const turnId = task.runtimeHandle.lastTurnId
        const matchingReplies = history =>
          history.messages?.filter(
            message =>
              message.role === 'assistant' &&
              message.status === 'done' &&
              message.turnId === turnId &&
              message.content?.trim() === marker
          ) ?? []
        const history = await waitForValue(
          () => rpc('runtime.tasks.transcript', { taskId, refresh: true, limit: 20 }),
          value => matchingReplies(value).length > 0,
          `The native turn ${turnId} did not persist its assistant reply ${marker}`,
          modelResponseTimeoutMs
        )
        assert.equal(history.taskId, taskId)
        assert.equal(history.sessionThreadId ?? history.threadId, task.threadId)
        assert.equal(matchingReplies(history).length, 1)
        assert.ok(history.turns.some(turn => turn.id === turnId))
      }
      const catalog = await rpc('runtime.runner.catalog', {})
      assert.ok(
        catalog.models.some(model => model.runtime === 'codex' && model.is_default),
        'The selected Executor must expose a native default Codex model'
      )
      await send(first)
      await waitForReply(firstDone)
      const original = await read()
      assert.equal(original.status, 'done')
      assert.equal(original.taskId, taskId)
      assert.ok(original.threadId, 'The first shell turn must persist a thread')
      assert.ok(original.runtimeHandle.lastTurnId)
      assert.ok(original.workspacePath, 'The first turn must persist its workspace')
      verifyInitialTask?.(original)
      await verifyPersistedReply(original, firstDone)
      await send(next)
      await waitForReply(nextDone)
      const resumed = await read()
      assert.equal(resumed.status, 'done')
      assert.equal(resumed.taskId, taskId)
      assert.ok(resumed.runtimeHandle.lastTurnId)
      assert.notEqual(
        resumed.runtimeHandle.lastTurnId,
        original.runtimeHandle.lastTurnId,
        'The second native turn must persist its own completed receipt'
      )
      assert.equal(resumed.threadId, original.threadId)
      assert.equal(resumed.workspacePath, original.workspacePath)
      await verifyPersistedReply(resumed, nextDone)
      assert.equal(completed, 2, 'Exactly one pwd and one ls turn must execute')
      return {
        deviceId: deviceId(),
        taskId,
        threadId: original.threadId,
        workspacePath: original.workspacePath,
        workingDirectory,
        turnIds: [original.runtimeHandle.lastTurnId, resumed.runtimeHandle.lastTurnId],
        executions: completed,
        modelType: original.runtimeHandle.modelSelection?.modelType,
      }
    },
  }
}
