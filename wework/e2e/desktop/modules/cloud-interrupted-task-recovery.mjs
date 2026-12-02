import assert from 'node:assert/strict'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  selectE2EModel,
} from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

const ASSISTANT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`

export async function verifyCloudInterruptedTaskRecovery({
  cloud,
  control,
  model,
  modelId,
  project,
  userId,
}) {
  const startedAt = Date.now()
  const { open, readTask, request } = project
  const load = async address => (await request('runtime.tasks.get', { address })).task
  const readReceipt = (address, commandId) =>
    request('runtime.tasks.commands.get', { taskId: address.taskId, commandId, userId })

  async function start(name, rounds) {
    const prompt = `WEWORK_CLOUD_RESTART_${name.toUpperCase()}`
    const plan = model.plan(prompt, rounds, 'cloud')
    await open()
    await selectE2EModel(control, modelId, 'GPT-6.1 Sol', ACTIVE_WORKBENCH_SELECTOR, 'openai')
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
      { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
    await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
      text: prompt,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const address = await readTask()
    const commandId = await waitForValue(
      () => request('runtime.tasks.transcript', { address, refresh: true }),
      transcript =>
        transcript.messages?.find(message => message.role === 'user' && message.content === prompt)
          ?.clientUserMessageId,
      `The cloud ${name} story did not expose its accepted user message identity`,
      DEFAULT_STEP_TIMEOUT_MS
    )
    return { address, prompt, plan, receipt: () => readReceipt(address, commandId) }
  }

  const completedText = 'WEWORK_CLOUD_ORDINARY_DONE_BEFORE_RESTART'
  const completed = await start('completed', [{ text: completedText }])
  await control.command('waitFor', ASSISTANT, {
    text: completedText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForValue(
    completed.receipt,
    receipt => receipt.state === 'settled',
    'The completed cloud task did not settle before restart',
    DEFAULT_STEP_TIMEOUT_MS
  )

  const cancelled = await start('cancelled', [{ hold: true }])
  await waitForStartedTurn(cancelled, 1, 'The cancellable cloud task did not reach the model')
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await waitForValue(
    cancelled.receipt,
    receipt => receipt.state === 'cancelled',
    'The cloud task did not record cancellation before restart',
    DEFAULT_STEP_TIMEOUT_MS
  )

  const finalText = 'WEWORK_CLOUD_RESTART_CONTINUATION_COMPLETE'
  const interrupted = await start('interrupted', [
    { hold: true },
    { hold: true },
    { hold: true, text: finalText },
  ])
  const before = await waitForStartedTurn(
    interrupted,
    1,
    'The interrupted cloud task did not bind its first native turn'
  )
  const [, threadId] = before.native
  assert.ok(threadId, 'The cloud command did not bind an original thread')
  assert.ok(before.commandFingerprint, 'The cloud command did not record its fingerprint')
  let priorTurnId = before.native[2]
  for (const [index, shutdown] of ['graceful', 'forced'].entries()) {
    await cloud.restartCloudExecutor({ shutdown })
    const resumed = await waitForStartedTurn(
      interrupted,
      index + 2,
      `The cloud task did not resume after a ${shutdown} Executor stop`
    )
    assert.equal(resumed.native[1], threadId)
    assert.notEqual(resumed.native[2], priorTurnId)
    assert.equal(resumed.commandFingerprint, before.commandFingerprint)
    priorTurnId = resumed.native[2]
    console.info('[desktop-e2e] Cloud ordinary task resumed', {
      shutdown,
      deviceId: interrupted.address.deviceId,
      taskId: interrupted.address.taskId,
    })
  }

  interrupted.plan.rounds[2].release()
  await waitForValue(
    interrupted.receipt,
    receipt => receipt.state === 'settled',
    'The resumed cloud command did not settle in its original conversation',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal((await load(interrupted.address)).threadId, threadId)
  await control.command(
    'clickWhenEnabled',
    `[data-testid="runtime-local-task-row-${interrupted.address.taskId}"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', ASSISTANT, {
    text: finalText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.deepEqual(await readTask(), interrupted.address)

  const transcript = await request('runtime.tasks.transcript', {
    address: interrupted.address,
    refresh: true,
  })
  assert.deepEqual(
    transcript.messages.filter(message => message.role === 'user').map(message => message.content),
    [interrupted.prompt],
    'Cloud recovery must retain exactly one copy of the original user message'
  )
  assert.equal(interrupted.plan.count, 3)
  assert.equal((await completed.receipt()).state, 'settled')
  assert.equal((await cancelled.receipt()).state, 'cancelled')
  assert.equal(completed.plan.count, 1, 'Restart replayed completed cloud work')
  assert.equal(cancelled.plan.count, 1, 'Restart replayed cancelled cloud work')
  console.info('[desktop-e2e] Cloud ordinary task recovery verified', {
    durationMs: Date.now() - startedAt,
    completedTaskId: completed.address.taskId,
    cancelledTaskId: cancelled.address.taskId,
    resumedTaskId: interrupted.address.taskId,
  })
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
