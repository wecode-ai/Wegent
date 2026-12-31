import assert from 'node:assert/strict'
import { openMessageSequence } from './message-sequence.mjs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { waitForSettledRuntimeSequence } from './runtime-task-evidence.mjs'
import { ACTIVE_COMPOSER_SELECTOR } from './shared.mjs'
import { stopRuntimeResponse, waitForWorkbenchDebugState } from './workspace-flows.mjs'

export function readStoredConversation(executorHome, taskId) {
  const database = new DatabaseSync(join(executorHome, 'data', 'tasks.sqlite'), { readOnly: true })
  try {
    return database
      .prepare(
        'SELECT turn_id AS turnId, CAST(payload AS TEXT) AS payload FROM runtime_work_messages WHERE task_id = ? ORDER BY ordinal'
      )
      .all(taskId)
      .map(({ turnId, payload }) => ({ ...JSON.parse(payload), turnId }))
  } finally {
    database.close()
  }
}

export function storedConversationContains(messages, prompt, reply) {
  const user = messages.find(message => message.role === 'user' && message.content === prompt)
  return Boolean(
    user?.turnId &&
    messages.some(
      message =>
        message.role === 'assistant' && message.turnId === user.turnId && message.content === reply
    )
  )
}

export async function submitAcpMessageSequence(
  control,
  first,
  second,
  { verifyModes = false, handoffProviderId } = {}
) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: first })
  await openMessageSequence(control)
  if (verifyModes) {
    const mode = testId('sequence-mode-1')
    const disabled = ':is([aria-disabled="true"],[data-disabled],:disabled)'
    await control.command('clickWhenEnabled', mode)
    for (const option of ['plan', 'goal']) {
      await control.command('waitFor', testId(`sequence-mode-1-option-${option}`) + disabled)
    }
    await control.command('clickWhenEnabled', testId('sequence-mode-1-option-normal'))
    await control.command('waitFor', mode + '[data-value="normal"]')
  }
  await control.command('clickWhenEnabled', testId('sequence-add'))
  await control.command('fill', testId('sequence-content-2'), { value: second })
  if (handoffProviderId) {
    const trigger = testId('model-selector-button')
    const submit = testId('sequence-submit')
    const candidate = testId(`workbench-conversation-tool-acp:${handoffProviderId}`)
    const banner = testId('pending-handoff-banner')
    await control.command('waitFor', `${submit}:enabled`)
    for (let cycle = 0; cycle < 2; cycle++) {
      await control.command('clickWhenEnabled', trigger)
      await control.command('clickWhenEnabled', candidate)
      await control.command('waitFor', `${candidate}[aria-pressed="true"]`)
      await control.command('setExpanded', trigger, { value: 'false', visible: true })
      await control.command('waitFor', testId('model-selector-menu'), { visible: false })
      await control.command('waitFor', banner, { visible: true })
      await control.command('waitFor', `${submit}:disabled`, { visible: true })
      await control.command('clickWhenEnabled', testId('pending-handoff-restore-button'))
      await control.command('waitFor', banner, { visible: false })
      await control.command('waitFor', `${submit}:enabled`)
    }
    assert.equal(await control.command('getValueWhenReady', testId('sequence-content-1')), first)
    assert.equal(await control.command('getValueWhenReady', testId('sequence-content-2')), second)
  }
  await control.command('clickWhenEnabled', testId('sequence-submit'))
}

export function readAcpMessageQueue(control, taskId, timeoutMs) {
  return requestExecutor(control, 'runtime.tasks.sequence.get', { taskId }, timeoutMs)
}

export async function verifyPausedAcpSequence(
  control,
  taskId,
  prompt,
  reply,
  { uiTimeoutMs, modelResponseTimeoutMs }
) {
  const readQueue = () => readAcpMessageQueue(control, taskId, uiTimeoutMs)
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
  await openMessageSequence(control)
  await control.command('clickWhenEnabled', testId('sequence-submit'))
  await control.command('waitFor', testId('message-assistant'), {
    text: reply,
    timeoutMs: modelResponseTimeoutMs,
  })
  await stopRuntimeResponse(control)
  const paused = await until(
    readQueue,
    queue => queue.stopReason === 'cancelled',
    'Stopping the ACP turn did not pause the message group'
  )
  assert.deepEqual(
    paused.steps.map(step => step.content),
    [prompt]
  )
  await waitForWorkbenchDebugState(
    control,
    snapshot => snapshot.pane?.status?.isBusy === false,
    'The stopped turn must settle before testing the paused group'
  )
  const trigger = testId('model-selector-button')
  const menu = testId('model-selector-menu')
  const tools = `${menu} ${testId('workbench-harness-selector')}`
  await control.command('waitFor', testId('resume-queue-button'))
  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', menu, { visible: true })
  assert.equal(await control.command('getElementCount', testId('workbench-agent-models')), '0')
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
  await control.command('clickWhenEnabled', testId(`queue-cancel-button-${paused.steps[0].id}`))
  await waitForSettledRuntimeSequence(readQueue, taskId, uiTimeoutMs)
  await control.command('waitFor', testId('composer-message-sequence-queue'), { visible: false })
  await control.command('clickWhenEnabled', trigger)
  await control.command(
    'waitFor',
    `${tools} [data-testid^="workbench-conversation-tool-acp:"][aria-pressed="true"]`,
    { visible: true }
  )
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
}

export async function verifyAcpMessageSequence(control, executorHome, taskId, turns, timeoutMs) {
  await waitForSettledRuntimeSequence(
    () => readAcpMessageQueue(control, taskId, timeoutMs),
    taskId,
    timeoutMs
  )
  const messages = readStoredConversation(executorHome, taskId)
  const prompts = turns.map(([prompt]) => prompt)
  const users = messages.filter(
    message => message.role === 'user' && prompts.includes(message.content)
  )
  assert.deepEqual(
    users.map(message => message.content),
    prompts,
    'ACP must submit each message once in queue order'
  )
  assert.ok(
    users.every(message => message.turnId),
    'Each ACP message needs a native turn receipt'
  )
  assert.equal(new Set(users.map(message => message.turnId)).size, turns.length)
  for (const [index, user] of users.entries()) {
    const reply = turns[index][1]
    const recorded = messages.filter(
      message =>
        message.role === 'assistant' &&
        message.turnId === user.turnId &&
        typeof message.content === 'string' &&
        message.content.includes(reply)
    )
    assert.equal(recorded.length, 1, 'Each queued ACP turn must record exactly one expected reply')
    assert.ok(messages.indexOf(recorded[0]) > messages.indexOf(user))
    if (users[index + 1]) {
      assert.ok(
        messages.indexOf(recorded[0]) < messages.indexOf(users[index + 1]),
        'The next ACP turn began before the previous reply'
      )
    }
  }
}
