import assert from 'node:assert/strict'
import { WORKBENCH_READY_TIMEOUT_MS } from './shared.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { addTaskTopTab, detachTopTab } from './sidebar-page-tabs.mjs'
import { openInteractionInbox } from './pending-interactions-tab.mjs'

/** Two real, same-session windows must not submit the same decision twice. */
export async function verifyHumanInteractionAcrossWindows({
  control,
  page,
  question,
  answer,
  captureScreenshot,
}) {
  const tabId = await addTaskTopTab(control)
  await openInteractionInbox(control)
  const detached = await detachTopTab(control, tabId)
  const submit = `${page} [data-testid="request-user-input-submit-button"]`
  await control.command('waitFor', `${submit}:enabled`, { visible: true })
  await detached.command('waitFor', '[data-testid="wework-notifications-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await detached.command('click', '[data-testid="wework-notifications-button"]')
  await detached.command('waitFor', '[data-testid="wework-notifications-pending"]', {
    text: question,
  })
  await detached.command('click', '[data-testid="wework-notifications-pending"]')
  await detached.command('waitFor', page, { text: question })
  await detached.command('clickWhenEnabled', `${page} [data-testid="interaction-show-context"]`, {
    visible: true,
  })
  await detached.command(
    'waitFor',
    `${page} [data-testid="request-user-input-custom-question_1"]:not(:disabled)`,
    { visible: true }
  )
  await detached.command('fill', `${page} [data-testid="request-user-input-custom-question_1"]`, {
    value: answer,
  })
  const main = { command: (...args) => control.commandForWindow('main', ...args) }
  assert.equal(
    await detached.command('getLocationOrigin', 'body'),
    await main.command('getLocationOrigin', 'body')
  )
  await captureScreenshot(detached, '06a-second-window-pending.png')
  const gates = runtimeTransportGates(main)
  await gates.arm({
    id: 'human-window-revalidation',
    kind: 'response',
    name: 'runtime.tasks.transcript',
    hold: true,
    holdFollowing: true,
  })
  try {
    await main.command('click', submit)
    await gates.wait('human-window-revalidation')
    const first = JSON.parse(await main.command('getWebLocksSnapshot', 'body'))
    const requestLock = first.held.find(lock => lock.name.includes(':history:'))
    assert.ok(requestLock, 'The first renderer must hold the request lock during revalidation')
    await detached.command('click', submit)
    await detached.command('waitFor', `${submit}:disabled`)
    const second = JSON.parse(await detached.command('getWebLocksSnapshot', 'body'))
    assert.ok(
      second.pending.some(lock => lock.name === requestLock.name),
      'The second renderer must wait on the same real browser lock'
    )
    assert.equal(second.held.filter(lock => lock.name === requestLock.name).length, 1)
    await detached.command('waitFor', `${page} [data-testid="runtime-input-submitting"]`)
    await captureScreenshot(detached, '06b-second-window-waits-for-owner.png')
  } finally {
    await gates.reset()
  }
  await detached.command('waitFor', `${page} [data-testid="interactions-pending-count"]`, {
    text: '0',
  })
  await captureScreenshot(detached, '06c-second-window-observes-accepted-reply.png')
  control.activateWindow('main')
  await main.command('focusMainWindow', 'body')
}
