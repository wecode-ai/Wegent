import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { ACTIVE_COMPOSER_SELECTOR } from './shared.mjs'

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
  { verifyModes = false } = {}
) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: first })
  await control.command('clickWhenEnabled', testId('composer-message-sequence'))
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
  await control.command('clickWhenEnabled', testId('sequence-submit'))
}

export function readAcpMessageQueue(control, taskId, timeoutMs) {
  return requestExecutor(control, 'runtime.tasks.sequence.get', { taskId }, timeoutMs)
}

export async function verifyAcpMessageSequence(control, executorHome, taskId, turns, timeoutMs) {
  await until(
    () => readAcpMessageQueue(control, taskId, timeoutMs),
    snapshot => snapshot.steps.length === 0 && snapshot.stopReason === null,
    'The ACP message sequence did not settle',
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
