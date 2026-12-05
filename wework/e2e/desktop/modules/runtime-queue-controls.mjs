import assert from 'node:assert/strict'

export async function assertQueuePosition(control, selector, expected, visible, message, timeoutMs) {
  // Observe the expected position before a later sidebar render can replace it.
  const text = await control.command('waitFor', selector, {
    ...(visible ? { visible: true } : {}),
    text: expected,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
  const positions = text.split('\n').filter(Boolean)
  assert.ok(positions.length > 0, message ?? `No queue position found for ${selector}`)
  assert.ok(
    positions.includes(expected),
    message ?? `Expected a queue position of ${expected}, received ${text}`
  )
}

export async function verifyRuntimeQueuePriority({
  control,
  waiting,
  priority,
  selectorPrefix = '',
  visible,
  timeoutMs,
  positionTimeoutMs,
  queueAction = 'clickWhenEnabled',
  verifyInitialPositions,
  verifyReorderedPositions,
  observeForceStart,
}) {
  const button = (action, taskId) =>
    `${selectorPrefix}[data-testid="runtime-local-task-${action}-${taskId}"]`
  const position = (task, expected, message) =>
    assertQueuePosition(
      control,
      button('queue-position', task.taskId),
      expected,
      visible,
      message,
      positionTimeoutMs
    )
  await position(waiting, '1')
  await position(priority, '2')
  await verifyInitialPositions?.(position)

  await control.command('hover', `${selectorPrefix}[data-testid="${priority.rowTestId}"]`)
  await control.command(queueAction, button('queue-up', priority.taskId), { visible })
  await position(priority, '1')
  await position(waiting, '2')
  await verifyReorderedPositions?.(position)

  await control.command('hover', `${selectorPrefix}[data-testid="${priority.rowTestId}"]`)
  await control.command(queueAction, button('force-start', priority.taskId), { visible })
  await observeForceStart()
  await control.command('waitFor', button('running', priority.taskId), { timeoutMs })
}

export async function verifyCapacityBlockedQueueActions({
  control,
  submit,
  cancelPrompt,
  forcePrompt,
  timeoutMs,
  queueAction = 'clickWhenEnabled',
  beforeCancel,
  verifyCancelled,
  beforeForce,
  verifyStarted,
}) {
  const queue = '[data-testid="conversation-queue-panel"]'
  const enqueue = async prompt => {
    await submit(prompt)
    await control.command('waitFor', queue, { text: prompt, timeoutMs })
  }
  await enqueue(cancelPrompt)
  await beforeCancel?.()
  await control.command(queueAction, '[data-testid^="queue-cancel-button-"]')
  await verifyCancelled(queue)
  await enqueue(forcePrompt)
  await beforeForce?.()
  await control.command(queueAction, '[data-testid^="queue-force-start-button-"]')
  await verifyStarted(queue)
}
