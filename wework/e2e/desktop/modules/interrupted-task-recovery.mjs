import assert from 'node:assert/strict'
import { ACTIVE_WORKBENCH_SELECTOR, DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

export const RECOVERY_ASSISTANT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`

function waitForReceipt(story, state, reason) {
  return waitForValue(
    story.receipt,
    receipt => receipt.state === state,
    reason,
    DEFAULT_STEP_TIMEOUT_MS
  )
}

function waitForStartedTurn(story, modelRequests, reason) {
  return waitForValue(
    story.receipt,
    receipt =>
      receipt.state === 'started' && receipt.native?.[2] && story.plan.count === modelRequests,
    reason,
    DEFAULT_STEP_TIMEOUT_MS
  )
}

export async function verifyInterruptedTaskRecovery({
  control,
  completedText,
  finalText,
  start,
  cancel,
  restart,
  reopen,
  load,
  readTranscript,
  verifyCompletedOutput,
  verifyReopenedAddress,
  reportResume,
}) {
  const completed = await start('completed', [{ text: completedText }])
  await verifyCompletedOutput?.()
  await waitForReceipt(completed, 'settled', 'The completed command did not settle before restart')

  const cancelled = await start('cancelled', [{ hold: true }])
  await waitForStartedTurn(cancelled, 1, 'The command to cancel did not reach the model')
  await cancel(cancelled.address)
  await waitForReceipt(
    cancelled,
    'cancelled',
    'The cancelled command did not settle before restart'
  )

  const interrupted = await start('interrupted', [
    { hold: true },
    { hold: true },
    { hold: true, text: finalText },
  ])
  const before = await waitForStartedTurn(
    interrupted,
    1,
    'The interrupted task did not durably bind its first native turn'
  )
  const [, threadId] = before.native
  assert.ok(threadId, 'The interrupted command did not bind an original thread')
  assert.ok(before.commandFingerprint, 'The interrupted command did not record its fingerprint')
  let previousTurnId = before.native[2]
  for (const [index, shutdown] of ['graceful', 'forced'].entries()) {
    await restart(shutdown)
    const resumed = await waitForStartedTurn(
      interrupted,
      index + 2,
      `The ordinary task did not resume after a ${shutdown} Executor stop`
    )
    assert.equal(resumed.native[1], threadId)
    assert.notEqual(resumed.native[2], previousTurnId)
    assert.equal(resumed.commandFingerprint, before.commandFingerprint)
    previousTurnId = resumed.native[2]
    reportResume?.(shutdown, interrupted.address)
  }

  interrupted.plan.rounds[2].release()
  await waitForReceipt(
    interrupted,
    'settled',
    'The resumed command did not settle in its original conversation'
  )
  assert.equal((await load(interrupted.address)).threadId, threadId)
  await reopen(interrupted.address)
  await control.command('waitFor', RECOVERY_ASSISTANT, {
    text: finalText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyReopenedAddress?.(interrupted.address)

  const transcript = await readTranscript(interrupted.address)
  assert.deepEqual(
    transcript.messages.filter(message => message.role === 'user').map(message => message.content),
    [interrupted.prompt],
    'Recovery must retain exactly one copy of the original user message'
  )
  assert.equal(interrupted.plan.count, 3)
  assert.equal((await completed.receipt()).state, 'settled')
  assert.equal((await cancelled.receipt()).state, 'cancelled')
  assert.equal(completed.plan.count, 1, 'Restart replayed completed work')
  assert.equal(cancelled.plan.count, 1, 'Restart replayed cancelled work')
  return {
    completedTaskId: completed.address.taskId,
    cancelledTaskId: cancelled.address.taskId,
    resumedTaskId: interrupted.address.taskId,
  }
}
