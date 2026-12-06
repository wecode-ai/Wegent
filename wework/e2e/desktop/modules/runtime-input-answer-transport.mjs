import assert from 'node:assert/strict'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'

function runtimeCommand(control, command, args) {
  return control.command(command, 'body', {
    value: args === undefined ? undefined : JSON.stringify(args),
  })
}

export function localInputAnswerTransport(control) {
  const invoke = (command, args) => runtimeCommand(control, command, args)
  const snapshot = async () => JSON.parse(await invoke('getLocalExecutorRequestHoldSnapshot'))
  return {
    arm: (method, phase) => invoke('holdLocalExecutorRequests', { method, phase }),
    async wait() {
      const held = JSON.parse(await invoke('awaitLocalExecutorRequestHold'))
      assert.ok(held?.heldCount > 0, `The request hold was never entered: ${JSON.stringify(held)}`)
    },
    async released() {
      return (await snapshot())?.released
    },
    async release(timeoutMs) {
      assert.equal(
        await invoke('releaseLocalExecutorRequestHold'),
        'true',
        'The work-list refresh gate was not held'
      )
      const deadline = Date.now() + timeoutMs
      let latest
      while (Date.now() < deadline) {
        latest = await snapshot()
        if (latest?.released && latest.completedCount === latest.heldCount) return
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.fail(`The held executor request never completed: ${JSON.stringify(latest)}`)
    },
    rejectNextSend: message =>
      invoke('failNextLocalExecutorRequest', { method: 'runtime.tasks.send', message }),
    cancel: async address => JSON.parse(await invoke('cancelRuntimeTaskDirectly', address)),
    transcript: async ({ taskId }) =>
      JSON.parse(await invoke('getLocalRuntimeTranscript', { taskId, limit: 100 })),
  }
}

export function remoteInputAnswerTransport(control, { deviceId, rpc, answerLabel }) {
  const gates = runtimeTransportGates(control)
  let active
  let activeTaskId
  let rejected
  let sequence = 0
  const where = [{ path: 'deviceId', equals: deviceId }]
  const answerWhere = taskId => {
    assert.ok(taskId, 'The remote answer gate requires its task ID')
    // The Executor maps the displayed label to the MCP enum value after dispatch.
    return [
      ...where,
      { path: 'params.taskId', equals: taskId },
      {
        path: 'params.requestUserInputResponse.answers.audience.answers.*',
        equals: answerLabel,
      },
    ]
  }

  return {
    async observeTemporaryTask(prompt, sourceTaskId) {
      assert.ok(sourceTaskId, 'The temporary chat requires its source task ID')
      const id = `input-answer-temporary-task-${++sequence}`
      await gates.arm({
        id,
        kind: 'response',
        name: 'runtime.tasks.create',
        hold: false,
        where: [
          ...where,
          { path: 'params.ephemeral', equals: true },
          { path: 'params.sideSource.taskId', equals: sourceTaskId },
          { path: 'params.message', equals: prompt },
        ],
      })
      return async timeoutMs => {
        const { value } = await gates.wait(id, undefined, timeoutMs)
        const { taskId } = value.result
        assert.equal(value.deviceId, deviceId)
        assert.ok(taskId, 'The remote Executor did not create the temporary task')
        assert.notEqual(taskId, sourceTaskId)
        assert.equal(taskId, value.params.taskId)
        return taskId
      }
    },
    async observeAnswer(taskId) {
      const id = `input-answer-send-${++sequence}`
      await gates.arm({
        id,
        kind: 'request',
        name: 'runtime.tasks.send',
        hold: false,
        where: answerWhere(taskId),
      })
      return async timeoutMs => {
        const capture = await gates.wait(id, undefined, timeoutMs)
        assert.equal(capture.value.deviceId, deviceId)
        assert.equal(capture.value.params.taskId, taskId, 'The remote answer targeted another task')
      }
    },
    async arm(method, phase, taskId) {
      assert.equal(active, undefined, 'The previous Socket gate was never released')
      active = `input-answer-hold-${++sequence}`
      activeTaskId = taskId
      await gates.arm({
        id: active,
        name: method,
        kind: phase === 'before-dispatch' ? 'request' : 'response',
        holdFollowing: true,
        where: method === 'runtime.tasks.send' ? answerWhere(taskId) : where,
      })
    },
    async wait(timeoutMs) {
      const { value } = await gates.wait(active, undefined, timeoutMs)
      assert.equal(value.deviceId, deviceId)
      if (activeTaskId) assert.equal(value.params.taskId, activeTaskId)
    },
    async released() {
      return (await gates.read(active))?.deliveries !== 0
    },
    async release() {
      assert.equal((await gates.read(active))?.deliveries, 0, 'The Socket gate was not held')
      await gates.release(active)
      assert.equal((await gates.read(active))?.deliveries, 1, 'The Socket gate did not release')
      active = undefined
      activeTaskId = undefined
      await gates.reset()
    },
    async rejectNextSend(message, taskId) {
      rejected = `input-answer-reject-${++sequence}`
      await gates.arm({
        id: rejected,
        kind: 'request',
        name: 'runtime.tasks.send',
        where: answerWhere(taskId),
        rejectRequest: message,
      })
    },
    async waitForRejectedSend(taskId, timeoutMs) {
      const capture = await gates.wait(rejected, undefined, timeoutMs)
      assert.equal(capture.value.deviceId, deviceId)
      assert.equal(capture.value.params.taskId, taskId)
      assert.equal(capture.dropped, true)
      assert.equal(capture.deliveries, 0)
    },
    cancel(address) {
      assert.equal(address.deviceId, deviceId)
      return rpc('runtime.tasks.cancel', { ...address })
    },
    transcript({ taskId }) {
      return rpc('runtime.tasks.transcript', { taskId, limit: 100 })
    },
  }
}
