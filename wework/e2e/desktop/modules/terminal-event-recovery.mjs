import assert from 'node:assert/strict'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'

const completionGateId = 'reconnect-terminal-event'

function isBusy(snapshot) {
  return (
    snapshot.testIds.includes('pause-response-button') ||
    snapshot.testIds.includes('thinking-indicator')
  )
}

async function waitForSettled(readSnapshot, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isBusy(await readSnapshot())) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The recovered Executor stream remained in a running state')
}

export function createCloudTerminalSettlementGate(control, deviceId, taskId, resultDir) {
  const gates = runtimeTransportGates(control)
  const lookupId = 'reconnect-terminal-task'
  const updateId = 'reconnect-terminal-task-update'
  const listId = 'reconnect-terminal-task-list'
  const eventAddress = [
    { path: 'payload.deviceId', equals: deviceId },
    { path: 'payload.taskId', equals: taskId },
  ]
  return {
    async hold() {
      // Neither the companion turn update nor a refreshed sidebar may settle the pane.
      await gates.arm({
        id: updateId,
        kind: 'event',
        name: 'runtime.turn.updated',
        where: [...eventAddress, { path: 'payload.data.status', equals: 'settled' }],
        holdFollowing: true,
      })
      await gates.arm({
        id: listId,
        kind: 'response',
        name: 'runtime.tasks.list',
        where: [
          { path: 'deviceId', equals: deviceId },
          { path: 'result.**.taskId', equals: taskId },
        ],
        holdFollowing: true,
      })
      await gates.arm({
        id: lookupId,
        kind: 'response',
        name: 'runtime.tasks.get',
        where: [
          { path: 'deviceId', equals: deviceId },
          { path: 'params.taskId', equals: taskId },
          { path: 'result.task.running', equals: false },
          { path: 'result.task.executionState.phase', equals: 'idle' },
          { path: 'result.task.executionState.outcome', equals: 'succeeded' },
        ],
        holdFollowing: true,
      })
    },
    async assertHeld(completion, readSnapshot) {
      const update = await gates.wait(updateId)
      const lookup = await gates.wait(lookupId)
      const nativeTurnId = completion.value.payload.data.turnId
      assert.ok(nativeTurnId, 'The discarded completion had no native turn ID')
      assert.equal(update.value.payload.data.turnId, nativeTurnId)
      assert.equal(update.deliveries, 0, 'The companion turn update was delivered early')
      assert.equal(lookup.value.result.task.taskId, taskId)
      assert.equal(lookup.value.result.task.executionState.latestTurnId, nativeTurnId)
      assert.equal(lookup.value.result.task.running, false)
      assert.equal(lookup.deliveries, 0, 'The terminal task lookup was delivered early')
      assert.ok(isBusy(await readSnapshot()), 'Cloud settled before receiving the terminal lookup')
    },
    release: () => gates.release(lookupId),
    async verifyReleased() {
      const evidence = await gates.save(resultDir, 'cloud-reconnect-settlement-evidence.json', [
        completionGateId,
        updateId,
        lookupId,
      ])
      assert.equal(evidence[lookupId]?.deliveries, 1, 'Cloud must consume one terminal lookup')
      assert.equal(evidence[updateId]?.deliveries, 0, 'Cloud settled with the turn update still held')
      const lifecycle = JSON.parse(
        await control.command('getRuntimeLifecycleState', 'body', {
          value: JSON.stringify({ deviceId, taskId }),
        })
      )
      const nativeTurnId = evidence[lookupId].value.result.task.executionState.latestTurnId
      assert.equal(lifecycle?.turn.latestId, nativeTurnId, 'Cloud settled a different turn')
      assert.equal(lifecycle.turn.active, false, 'The recovered Cloud turn stayed active')
      assert.equal(lifecycle.turn.outcome, 'succeeded', 'The recovered Cloud turn did not succeed')
    },
  }
}

export async function verifyLostTerminalRecovery({
  control,
  workbenchSelector,
  taskId,
  deviceId,
  completionText,
  timeoutMs,
  releaseCompletion,
  settlementGate,
}) {
  const assistantSelector = `${workbenchSelector} [data-testid="message-assistant"]`
  const gates = runtimeTransportGates(control)
  const readSnapshot = async () => JSON.parse(await control.command('snapshot', workbenchSelector))
  let completionReleased = false
  try {
    await settlementGate.hold()
    await gates.arm({
      id: completionGateId,
      kind: 'event',
      name: 'response.completed',
      drop: true,
      where: [
        { path: 'payload.deviceId', equals: deviceId },
        { path: 'payload.taskId', equals: taskId },
      ],
    })
    releaseCompletion()
    completionReleased = true

    await control.command('waitFor', assistantSelector, { text: completionText, timeoutMs })
    const dropped = await gates.wait(completionGateId, undefined, timeoutMs)
    assert.equal(dropped.dropped, true, 'The terminal event did not reach the drop gate')
    assert.equal(dropped.deliveries, 0, 'The discarded terminal event reached the renderer')
    await settlementGate.assertHeld(dropped, readSnapshot)
    await settlementGate.release()

    await waitForSettled(readSnapshot, timeoutMs)
    await settlementGate.verifyReleased?.()
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    assert.equal(
      snapshot.workbench?.currentRuntimeTask?.taskId,
      taskId,
      'The settled response did not stay on the restored runtime task'
    )
    const assistantText = await control.command('getText', assistantSelector)
    assert.ok(
      assistantText.includes(completionText),
      'The restored Executor response disappeared after settlement'
    )
  } finally {
    if (!completionReleased) releaseCompletion()
    try {
      await settlementGate.reset?.()
    } finally {
      await gates.reset()
    }
  }
}
