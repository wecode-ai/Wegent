import assert from 'node:assert/strict'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

function controlResult(value) {
  if (typeof value === 'string') {
    try {
      return controlResult(JSON.parse(value))
    } catch {
      return undefined
    }
  }
  if (!value || typeof value !== 'object') return undefined
  if (value.operation) return value
  for (const child of Object.values(value)) {
    const result = controlResult(child)
    if (result) return result
  }
  return undefined
}

export async function queueControlRestart({ model, lane, start, rpc, timeoutMs }) {
  const marker = `WEWORK_CONTROL_RESTART_${lane.toUpperCase()}`
  const followup = `${marker}_CONTINUE_PENDING`
  const completedText = `${marker}_CONTINUATION_DONE`
  const readTask = async taskId => (await rpc('runtime.tasks.get', { taskId })).task

  async function runControl(phase, name, args) {
    const prompt = `${marker}_CALLER_${phase}`
    const callId = `${marker}-${phase}`
    let result
    let failure
    model.plan(
      prompt,
      body => {
        if (requestContainsToolOutput(body, callId)) {
          try {
            const output = readMcpToolOutput(body, callId)
            result = controlResult(output)
            assert.ok(result, `Control ${name} returned no operation: ${output}`)
          } catch (error) {
            failure = error
          }
          return [assistantMessage(`${prompt}_DONE`)]
        }
        return mcpToolRequestEvents(body, {
          toolName: 'invoke_capability',
          directToolName: 'mcp__wework_control__invoke_capability',
          argumentsValue: { name, arguments: args },
          toolCallId: callId,
          searchCallId: `${callId}-search`,
        }).events
      },
      lane
    )
    const caller = await start(prompt)
    return waitForValue(
      () => readTask(caller.taskId),
      task => {
        if (failure) throw failure
        return task?.status === 'done' && result
      },
      `${lane} native Control ${name} did not finish`,
      timeoutMs
    )
  }

  const targetPrompt = `${marker}_TARGET`
  const initial = model.plan(targetPrompt, [{ hold: true }, { text: `${targetPrompt}_DONE` }], lane)
  const target = await start(targetPrompt)
  const queuedTurn = model.plan(followup, [{ text: completedText }], lane)
  const before = await waitForValue(
    () => readTask(target.taskId),
    task => initial.count === 1 && task?.threadId && task,
    `${lane} target did not bind a native thread before Control admission`,
    timeoutMs
  )
  const conversationId = `conv_${Buffer.from(JSON.stringify([target.deviceId, target.taskId])).toString('base64url')}`
  const args = { conversation_id: conversationId, message: followup, request_key: marker }
  const { operation, duplicate } = await runControl('ADMIT', 'continue_conversation', args)
  assert.equal(duplicate, false)
  assert.equal(operation.delivery_status, 'accepted')
  assert.equal(operation.result.status, 'queued')
  const queuePositionBeforeRestart = operation.result.queuePosition
  assert.ok(
    Number.isInteger(queuePositionBeforeRestart) && queuePositionBeforeRestart > 0,
    `${lane} Control admission must return the queued continuation's position`
  )
  assert.equal(operation.task_id, target.taskId)
  assert.ok(operation.operation_id)
  const persisted = await runControl('BEFORE_RESTART', 'get_operation', {
    operation_id: operation.operation_id,
  })
  assert.deepEqual(persisted.operation, operation, `${lane} accepted operation must be persisted`)
  assert.equal(queuedTurn.count, 0, `${lane} queued Control input ran before restart`)
  assert.equal((await readTask(target.taskId)).threadId, before.threadId)
  return {
    async beforeRestart() {
      const task = await readTask(target.taskId)
      assert.equal(task.threadId, before.threadId)
      assert.equal(task.running, true, `${lane} original turn must still be running`)
      assert.equal(initial.count, 1, `${lane} original turn must still be held`)
      assert.equal(queuedTurn.count, 0, `${lane} Control input left the queue before restart`)
    },
    afterStop() {
      assert.equal(queuedTurn.count, 0, `${lane} Control input ran in the stopping Executor`)
    },
    async verify() {
      initial.rounds[0].release()
      const task = await waitForValue(
        () => readTask(target.taskId),
        current => queuedTurn.count === 1 && current?.status === 'done' && current,
        `${lane} queued Control input did not settle after restart`,
        timeoutMs
      )
      assert.equal(task.threadId, before.threadId)
      const receipt = await runControl('LOOKUP', 'get_operation', {
        operation_id: operation.operation_id,
      })
      assert.deepEqual(receipt.operation, operation)
      const replay = await runControl('REPLAY', 'continue_conversation', args)
      assert.equal(replay.duplicate, true)
      assert.deepEqual(replay.operation, operation)
      const transcript = await rpc('runtime.tasks.transcript', { address: target, refresh: true })
      const users = transcript.messages.filter(message => message.role === 'user')
      assert.equal(users.filter(message => message.content === followup).length, 1)
      assert.equal(
        users.find(message => message.content === followup).clientUserMessageId,
        operation.operation_id
      )
      assert.equal(
        transcript.messages.filter(message => message.content === completedText).length,
        1
      )
      assert.equal(queuedTurn.count, 1)
      return {
        operation: persisted.operation,
        taskId: target.taskId,
        threadId: task.threadId,
        queuePositionBeforeRestart,
        executions: queuedTurn.count,
      }
    },
  }
}
