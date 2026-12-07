import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { waitForSnapshot } from './conversation-layout.mjs'
import { sendPrompt } from './conversation-navigation.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import {
  CANCELLATION_COMPLETION_TEXT,
  CANCELLATION_PROMPT,
  DEFAULT_STEP_TIMEOUT_MS,
  waitForLogPattern,
  withTimeout,
} from './shared.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'

function verifyCancelledSendReceipt(ack, taskId) {
  assert.equal(ack.value.result.taskId, taskId)
  assert.equal(ack.value.result.accepted, false)
  assert.equal(ack.value.result.code, 'cancelled')
  assert.equal(ack.deliveries, 1)
  return {
    deviceId: ack.value.deviceId,
    taskId,
    clientUserMessageId: ack.value.params.clientUserMessageId,
    sendCode: ack.value.result.code,
  }
}

export function localCancellationTransport(control, executorLogPath) {
  const gates = runtimeTransportGates(control)
  const cancelId = 'pre-dispatch-local-cancel-ack'
  const sendId = 'pre-dispatch-local-send-ack'
  const release = () => control.command('releaseLocalExecutorRequestHold', 'body')
  return {
    armSend: () =>
      control.command('holdLocalExecutorRequests', 'body', {
        value: JSON.stringify({ method: 'runtime.tasks.send', phase: 'before-dispatch' }),
      }),
    async waitForHeldSend() {
      const held = JSON.parse(
        await withTimeout(
          control.command('awaitLocalExecutorRequestHold', 'body'),
          DEFAULT_STEP_TIMEOUT_MS,
          'The cancellation fixture did not reach the pre-dispatch send gate'
        )
      )
      assert.equal(held?.method, 'runtime.tasks.send', 'The fixture held an unexpected IPC request')
    },
    async observeCancel(taskId) {
      const fromOffset = (await readFile(executorLogPath, 'utf8').catch(() => '')).length
      const where = [{ path: 'params.taskId', equals: taskId }]
      await gates.arm({
        id: cancelId,
        kind: 'response',
        name: 'runtime.tasks.cancel',
        hold: false,
        where,
      })
      await gates.arm({
        id: sendId,
        kind: 'response',
        name: 'runtime.tasks.send',
        hold: false,
        where: [...where, { path: 'params.message', equals: CANCELLATION_PROMPT }],
      })
      return async () => {
        await waitForLogPattern(
          executorLogPath,
          /app IPC request finished .* method=runtime\.tasks\.cancel .* ok=true/,
          { fromOffset }
        )
        const ack = await gates.wait(cancelId)
        assert.equal(ack.value.result.taskId, taskId)
        assert.equal(ack.value.result.accepted, true, 'The local executor rejected cancellation')
        assert.equal(ack.deliveries, 1)
      }
    },
    async releaseAndWaitForSend(taskId) {
      assert.equal(
        await release(),
        'true',
        'The held send was not released after the cancellation acknowledgement'
      )
      const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
      let last
      let completed = false
      while (Date.now() < deadline) {
        last = JSON.parse(await control.command('getLocalExecutorRequestHoldSnapshot', 'body'))
        if ((last?.completedCount ?? 0) >= 1) {
          completed = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.ok(
        completed,
        `The cancelled pre-dispatch send did not settle: ${JSON.stringify(last)}`
      )
      const ack = await gates.wait(sendId)
      const cancel = await gates.read(cancelId)
      const clientUserMessageId = ack.value.params.clientUserMessageId
      assert.ok(clientUserMessageId, 'The held local send omitted its client message ID')
      assert.equal(cancel.value.params.clientUserMessageId, clientUserMessageId)
      return verifyCancelledSendReceipt(ack, taskId)
    },
    cleanup: release,
  }
}

export function cloudCancellationTransport(control, deviceId) {
  const gates = runtimeTransportGates(control)
  const holdId = 'pre-dispatch-cancel-hold'
  const cancelId = 'pre-dispatch-cancel-ack'
  const sendId = 'pre-dispatch-cancel-send-ack'
  const device = [{ path: 'deviceId', equals: deviceId }]
  return {
    armSend: () =>
      gates.arm({
        id: holdId,
        kind: 'request',
        name: 'runtime.tasks.send',
        where: [...device, { path: 'params.message', equals: CANCELLATION_PROMPT }],
      }),
    async waitForHeldSend() {
      const held = await gates.wait(holdId)
      assert.equal(held.deliveries, 0, 'The send reached the remote executor before cancellation')
      return held.value.params
    },
    async observeCancel(taskId, send) {
      assert.equal(send.taskId, taskId, 'The held remote send targeted a different task')
      const clientUserMessageId = send.clientUserMessageId
      assert.ok(clientUserMessageId, 'The held remote send omitted its client message ID')
      const where = [
        ...device,
        { path: 'params.taskId', equals: taskId },
        { path: 'params.clientUserMessageId', equals: clientUserMessageId },
      ]
      await gates.arm({
        id: cancelId,
        kind: 'response',
        name: 'runtime.tasks.cancel',
        hold: false,
        where,
      })
      await gates.arm({
        id: sendId,
        kind: 'response',
        name: 'runtime.tasks.send',
        hold: false,
        where,
      })
      return async () => {
        const ack = await gates.wait(cancelId)
        assert.equal(ack.value.result.taskId, taskId)
        assert.equal(ack.value.result.accepted, true, 'The remote executor rejected cancellation')
        assert.equal(
          ack.deliveries,
          1,
          'The renderer did not receive the cancellation acknowledgement'
        )
      }
    },
    async releaseAndWaitForSend(taskId) {
      assert.equal((await gates.read(holdId))?.deliveries, 0)
      await gates.release(holdId)
      const ack = await gates.wait(sendId)
      assert.equal((await gates.read(holdId))?.deliveries, 1)
      return verifyCancelledSendReceipt(ack, taskId)
    },
    async cleanup() {
      if ((await gates.read(holdId))?.deliveries === 0) await gates.release(holdId)
    },
  }
}

export async function verifyPreDispatchCancellation({ composerSelector, control, transport }) {
  control.setScenario('cancellation')
  await transport.armSend()
  let cancelledTaskId
  let cancellationRequestCountBeforeStop
  let earlyPromptVisibleBeforeCancel
  let unboundCancellationTurn
  let transportEvidence
  try {
    await sendPrompt(control, composerSelector, CANCELLATION_PROMPT)
    const heldSend = await transport.waitForHeldSend()
    await control.command('waitFor', '[data-testid="pause-response-button"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const snapshot = await waitForWorkbenchDebugState(
      control,
      value =>
        Boolean(value.workbench?.currentRuntimeTask?.taskId) &&
        value.workbench?.activeLifecycle?.turn?.active === true &&
        value.workbench.activeLifecycle.turn.id === null,
      'The early cancellation did not run against an unbound turn'
    )
    cancelledTaskId = snapshot.workbench.currentRuntimeTask.taskId
    unboundCancellationTurn = snapshot.workbench.activeLifecycle.turn
    assert.equal(
      snapshot.pane?.messageSummary?.activeAssistantMessage,
      null,
      'Cancellation was delayed until an assistant turn was already streaming'
    )
    cancellationRequestCountBeforeStop = control.scenarioRequests.get('cancellation')?.length ?? 0
    assert.equal(
      cancellationRequestCountBeforeStop,
      0,
      'The pre-bind cancellation fixture reached the model before stopping'
    )
    earlyPromptVisibleBeforeCancel = (await control.command('getText', 'body')).includes(
      CANCELLATION_PROMPT
    )
    assert.equal(
      earlyPromptVisibleBeforeCancel,
      true,
      'The unbound cancellation fixture did not render its optimistic prompt'
    )
    const waitForCancel = await transport.observeCancel(cancelledTaskId, heldSend)
    await control.command('click', '[data-testid="pause-response-button"]')
    await waitForCancel()
    transportEvidence = await transport.releaseAndWaitForSend(cancelledTaskId)
    await waitForWorkbenchDebugState(
      control,
      value =>
        value.workbench?.currentRuntimeTask?.taskId === cancelledTaskId &&
        value.workbench?.lifecycleCurrentTaskRunning === false &&
        value.pane?.status?.taskExecution?.status === 'cancelled',
      'The current cancellation did not settle after releasing the held send'
    )
  } finally {
    await transport.cleanup().catch(() => undefined)
  }
  const unread = `runtime-local-task-unread-dot-${cancelledTaskId}`
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(unread),
    'Stopping the task being viewed incorrectly marked it unread'
  )
  const cancellationText = await control.command('getText', 'body')
  assert.equal(
    cancellationText.includes(CANCELLATION_COMPLETION_TEXT),
    false,
    'The cancelled task unexpectedly rendered a completion response'
  )
  assert.equal(
    cancellationText.includes(CANCELLATION_PROMPT),
    false,
    'The unbound cancelled prompt remained visible after cancellation'
  )
  assert.equal(
    control.scenarioRequests.get('cancellation')?.length ?? 0,
    0,
    'The cancelled pre-dispatch send reached the model after release'
  )
  return {
    cancelledTaskId,
    cancellationRequestCountBeforeStop,
    earlyPromptVisibleBeforeCancel,
    unboundCancellationTurn,
    cancellationText,
    transportEvidence,
  }
}
