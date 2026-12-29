import assert from 'node:assert/strict'

export const ACTIVE_WORKSPACE = '[data-workspace-tab-content][aria-hidden="false"]'

function singleControl(metrics, id) {
  const matches = metrics.filter(item => item.testId === id)
  assert.equal(matches.length, 1, `Expected one ${id} in the measured controls`)
  return matches[0]
}

// Each retained workspace owns a switcher. Wait for the current one to mount,
// then confirm the destination's switcher after the active workspace changes.
export async function selectDesktopView(control, view, timeoutMs) {
  const selector = `${ACTIVE_WORKSPACE} [data-testid="desktop-views"] [data-tab-kind="${view}"]`
  const options = { visible: true, timeoutMs }
  const main = '[data-testid="workspace-tab-select-main-workspace"]'
  const inactiveMain = `${main}[aria-selected="false"]`
  if (Number(await control.command('getElementCount', inactiveMain)) > 0) {
    await control.command('clickWhenEnabled', inactiveMain, options)
    await control.command('waitFor', `${main}[aria-selected="true"]`, options)
  }
  await control.command('clickWhenEnabled', selector, options)
  await control.command('waitFor', `${selector}[aria-selected="true"]`, options)
}

export function assertSidebarActionRow(create, search, more) {
  const centerY = item => item.top + item.height / 2
  for (const item of [create, search, more]) {
    assert.ok(item.hitTestVisible, `Sidebar action ${item.testId} must be unobstructed`)
    assert.equal(centerY(item), centerY(create), `Align ${item.testId} with ${create.testId}`)
  }
  assert.equal(search.left - create.right, 4, 'Keep search immediately after the create action')
  assert.equal(more.left - search.right, 4, 'Keep more tools immediately after search')
}

export async function verifyTaskNavigation(control, timeoutMs) {
  const ids = [
    'workspace-tab-add',
    'titlebar-main-actions',
    'wework-notifications-button',
    'new-chat-button',
    'runtime-search-button',
    'sidebar-more-tools',
    'workspace-tab-select-fixed-task',
    'personal-stand-in-button',
    'workspace-tab-select-fixed-board',
    'workspace-tab-select-pending-interactions',
  ]
  const selector = [...ids, 'automation-button'].map(id => `[data-testid="${id}"]`).join(', ')
  await control.command('waitFor', '[data-testid="titlebar-main-actions"]', {
    visible: true,
    timeoutMs,
  })
  const controls = JSON.parse(
    await control.command('getElementMetrics', selector, {
      value: JSON.stringify({ includeText: true, attributeNames: ['aria-selected'] }),
    })
  ).filter(control => control.visible)
  assert.ok(
    !controls.some(item => item.testId === 'automation-button'),
    'Scheduled must not appear in the task view'
  )
  const [launcher, tools, bell, create, search, more, ...views] = ids.map(id =>
    singleControl(controls, id)
  )
  const sameRow = items =>
    Math.max(...items.map(item => item.top)) < Math.min(...items.map(item => item.bottom))
  assert.ok(sameRow([launcher, tools, bell]), 'Conversation and window tools share one row')
  assert.ok(tools.right <= launcher.left && launcher.right <= bell.left, 'Header actions must fit')
  assert.ok(sameRow(views), 'All four views must fit on one row')
  assertSidebarActionRow(create, search, more)
  assert.ok(views.every(view => launcher.bottom <= view.top && view.bottom <= create.top))
  assert.ok(
    [...views, launcher, bell].every(item => item.hitTestVisible),
    'Navigation must be unobstructed'
  )
  assert.equal(views[0].attributes['aria-selected'], 'true')
  for (const [index, view] of views.slice(1).entries()) {
    assert.ok(views[index].right <= view.left, `Sidebar buttons overlap at ${view.testId}`)
  }
}

export async function openAssistantSchedules(control, timeoutMs) {
  await selectDesktopView(control, 'assistant', timeoutMs)
  const shortcut = `${ACTIVE_WORKSPACE} [data-testid="automation-button"]`
  const menu = `${ACTIVE_WORKSPACE} [data-testid="sidebar-more-tools"]`
  const visible = { visible: true, timeoutMs }
  await control.command('waitFor', shortcut, visible)
  const buttons = JSON.parse(
    await control.command('getElementMetrics', `${shortcut}, ${menu}`, { value: 'includeText' })
  )
  const clock = singleControl(buttons, 'automation-button')
  const more = singleControl(buttons, 'sidebar-more-tools')
  for (const button of buttons) {
    assert.equal(button.width, 28, 'Assistant toolbar controls must be 28px wide')
    assert.equal(button.height, 28, 'Assistant toolbar controls must be 28px tall')
    assert.ok(button.hitTestVisible, 'Assistant toolbar controls must be unobstructed')
  }
  assert.equal(clock.top, more.top)
  assert.equal(more.left - clock.right, 4, 'Keep the clock immediately before More tools')
  await control.command('clickWhenEnabled', shortcut, visible)
}

export async function verifyPendingPreview(control, { question, context, draft, timeoutMs }) {
  const preview = '[data-testid="workspace-rail-header"] [data-testid="pending-preview"]'
  const card = '[data-testid="pending-preview-card"]'
  const input = `${card} [data-testid="interaction-reply-input"]:enabled`
  const page = `${ACTIVE_WORKSPACE} [data-testid="runtime-interactions-page"]`
  const selected = `${page} [data-testid="interaction-list-item"][aria-pressed="true"]`
  const visible = { visible: true, timeoutMs }
  await control.command('waitFor', preview, { ...visible, text: question })
  const tab = `${ACTIVE_WORKSPACE} [data-testid="workspace-tab-select-pending-interactions"]`
  const metrics = JSON.parse(
    await control.command(
      'getElementMetrics',
      `[data-testid="pending-preview"], [data-testid="pending-preview-pointer"], ${tab}`,
      { value: 'includeText' }
    )
  )
  const rail = singleControl(metrics, 'pending-preview')
  const pointer = singleControl(metrics, 'pending-preview-pointer')
  const pending = singleControl(metrics, 'workspace-tab-select-pending-interactions')
  assert.ok(rail.hitTestVisible, 'Pending preview must be clickable in the titlebar')
  assert.ok(pointer.width > 0 && pointer.height > 0 && pending.width > 0)
  assert.equal(pointer.top, rail.bottom, 'The pointer must start at the pending preview')
  const center = item => item.left + item.width / 2
  assert.ok(
    Math.abs(center(pointer) - center(pending)) <= 0.5,
    'Center the pointer on the full Pending tab'
  )
  const id = await control.command('getAttribute', preview, { value: 'data-interaction-id' })
  assert.ok(id, 'The preview must identify its pending request')
  await control.command('hover', preview, visible)
  await control.command('waitFor', input, visible)
  assert.equal(await control.command('getValue', input), draft, 'Quick reply must retain the draft')
  await control.command('click', preview, visible)
  await control.command('waitFor', selected, visible)
  assert.equal(
    await control.command('getAttribute', selected, { value: 'data-interaction-id' }),
    id
  )
  await control.command('waitFor', `${page} [data-testid="interaction-entity-container"]`, {
    ...visible,
    text: context,
  })
  await control.command('waitFor', card, { visible: false, timeoutMs })
  // Restore the collaboration surface for the independent notification entry.
  await selectDesktopView(control, 'board', timeoutMs)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKSPACE} [data-testid="workspace-tab-select-fixed-board"][aria-selected="true"]`,
    visible
  )
  await control.command('waitFor', preview, { ...visible, text: question })
}
