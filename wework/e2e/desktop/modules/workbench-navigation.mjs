import assert from 'node:assert/strict'

export const ACTIVE_WORKSPACE = '[data-workspace-tab-content][aria-hidden="false"]'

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

export async function verifyTaskNavigation(control, timeoutMs) {
  const ids = [
    'workspace-tab-add',
    'titlebar-main-actions',
    'wework-notifications-button',
    'new-chat-button',
    'workspace-tab-select-fixed-task',
    'personal-stand-in-button',
    'workspace-tab-select-fixed-board',
    'workspace-tab-select-pending-interactions',
  ]
  const selector = ids.map(id => `[data-testid="${id}"]`).join(', ')
  await control.command('waitFor', '[data-testid="titlebar-main-actions"]', {
    visible: true,
    timeoutMs,
  })
  const controls = JSON.parse(
    await control.command('getElementMetrics', selector, {
      value: JSON.stringify({ includeText: true, attributeNames: ['aria-selected'] }),
    })
  ).filter(control => control.visible)
  const [launcher, tools, bell, create, ...views] = ids.map(id => {
    const matches = controls.filter(control => control.testId === id)
    assert.equal(matches.length, 1, `Expected one visible ${id} in the task view`)
    return matches[0]
  })
  const sameRow = items =>
    Math.max(...items.map(item => item.top)) < Math.min(...items.map(item => item.bottom))
  assert.ok(sameRow([launcher, tools, bell]), 'Conversation and window tools share one row')
  assert.ok(launcher.right <= tools.left && tools.right <= bell.left, 'Header actions must fit')
  assert.ok(sameRow(views), 'All four views must fit on one row')
  assert.ok(launcher.bottom <= create.top && create.bottom <= views[0].top)
  assert.equal(views[0].attributes['aria-selected'], 'true')
  for (const [index, view] of views.slice(1).entries()) {
    assert.ok(views[index].right <= view.left, `Sidebar buttons overlap at ${view.testId}`)
  }
}

export async function verifyPendingPreview(control, { question, context, draft, timeoutMs }) {
  const preview = `${ACTIVE_WORKSPACE} [data-testid="pending-preview"]`
  const card = '[data-testid="pending-preview-card"]'
  const input = `${card} [data-testid="interaction-reply-input"]:enabled`
  const page = `${ACTIVE_WORKSPACE} [data-testid="runtime-interactions-page"]`
  const selected = `${page} [data-testid="interaction-list-item"][aria-pressed="true"]`
  const visible = { visible: true, timeoutMs }
  await control.command('waitFor', preview, { ...visible, text: question })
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
  await control.command('click', `${page} [data-testid="interactions-return"]`, visible)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKSPACE} [data-testid="workspace-tab-select-fixed-board"][aria-selected="true"]`,
    visible
  )
  await control.command('waitFor', preview, { ...visible, text: question })
}
