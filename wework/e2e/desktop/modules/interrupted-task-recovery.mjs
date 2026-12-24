import assert from 'node:assert/strict'
import { ACTIVE_WORKBENCH_SELECTOR, DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

export const RECOVERY_ASSISTANT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`

// RPC-created tasks do not select a conversation. A collapsed project
// keeps its tasks in the inventory but mounts the rows only on expansion.
export async function openSingleProjectRecoveryTask(control, taskId) {
  const options = { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  await control.command('setExpanded', '[data-testid="project-item-button"]', {
    ...options,
    value: 'true',
  })
  await control.command(
    'clickWhenEnabled',
    `[data-testid="runtime-local-task-open-${taskId}"]`,
    options
  )
}

export async function verifyRestoredQueuedTask({ readQueuedTask, originalThreadId, plan }) {
  const restored = await readQueuedTask()
  assert.equal(restored.threadId, originalThreadId, 'Restart replaced the queued task thread')
  assert.equal(plan.count, 1, 'The queued task ran before its restored wait was observed')
}

function waitForReceipt(story, state, reason) {
  return waitForValue(
    story.receipt,
    receipt => receipt.state === state,
    reason,
    DEFAULT_STEP_TIMEOUT_MS
  )
}

function waitForStartedTurn(story, modelRequests, reason, requireNativeReceiptEvidence) {
  return waitForValue(
    story.receipt,
    receipt =>
      receipt.state === 'started' &&
      story.plan.count === modelRequests &&
      (!requireNativeReceiptEvidence || Boolean(receipt.native?.[2])),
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
  requireNativeReceiptEvidence = true,
}) {
  const completed = await start('completed', [{ text: completedText }])
  await verifyCompletedOutput?.()
  await waitForReceipt(completed, 'settled', 'The completed command did not settle before restart')

  const cancelled = await start('cancelled', [{ hold: true }])
  await waitForStartedTurn(
    cancelled,
    1,
    'The command to cancel did not reach the model',
    requireNativeReceiptEvidence
  )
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
    'The interrupted task did not durably bind its first native turn',
    requireNativeReceiptEvidence
  )
  const [, threadId] = before.native
  if (requireNativeReceiptEvidence) {
    assert.ok(threadId, 'The interrupted command did not bind an original thread')
    assert.ok(before.commandFingerprint, 'The interrupted command did not record its fingerprint')
  }
  const observedTurnIds = new Set([before.native[2]])
  for (const [index, shutdown] of ['graceful', 'forced'].entries()) {
    await restart(shutdown)
    const resumed = await waitForStartedTurn(
      interrupted,
      index + 2,
      `The ordinary task did not resume after a ${shutdown} Executor stop`,
      requireNativeReceiptEvidence
    )
    assert.equal(resumed.native[1], threadId)
    assert.ok(
      !observedTurnIds.has(resumed.native[2]),
      `The resumed command reused native turn ${resumed.native[2]}`
    )
    assert.equal(resumed.commandFingerprint, before.commandFingerprint)
    observedTurnIds.add(resumed.native[2])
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
  if (requireNativeReceiptEvidence) {
    assert.equal((await completed.receipt()).state, 'settled')
    assert.equal((await cancelled.receipt()).state, 'cancelled')
  }
  assert.equal(completed.plan.count, 1, 'Restart replayed completed work')
  assert.equal(cancelled.plan.count, 1, 'Restart replayed cancelled work')
  return {
    completedTaskId: completed.address.taskId,
    cancelledTaskId: cancelled.address.taskId,
    resumedTaskId: interrupted.address.taskId,
  }
}
