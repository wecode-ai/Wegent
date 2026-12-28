import { ACTIVE_WORKBENCH_SELECTOR, assert } from './shared.mjs'

async function assertConversationTitleAlignment(control) {
  const title = '[data-testid="workbench-pane-task-title"]:not([inert] *, [aria-hidden="true"] *)'
  const project = `${title} [data-testid="conversation-project-button"]`
  const rename = `${title} [data-testid="conversation-rename-button"]`
  const header = '[data-testid="workbench-main-header"]:not([inert] *, [aria-hidden="true"] *)'
  const targets = [header, project, `${project} svg`, rename]
  const metrics = JSON.parse(await control.command('getElementMetrics', targets.join(', ')))
  assert.equal(metrics.length, targets.length, 'Expected one active project conversation title')
  const [bar, button, icon, label] = metrics
  const padding = await control.command('getComputedStyleValue', rename, { value: 'padding-left' })
  const fontSize = await control.command('getComputedStyleValue', rename, { value: 'font-size' })
  assert.equal(fontSize, '14px', 'Use the default desktop conversation title size')
  assert.equal(button.width, 28, 'Retain the project button hit area')
  assert.ok(button.right <= label.left, 'Project and rename targets must not overlap')
  const hasLeadingControls =
    Number(
      await control.command('getElementCount', `${header} [data-testid="expand-sidebar-button"]`)
    ) > 0
  assert.equal(icon.left - bar.left, hasLeadingControls ? 44 : 12, 'Align the folder column')
  assert.equal(icon.width, 16, 'The folder must use the standard icon box')
  assert.equal(
    label.left + Number.parseFloat(padding) - icon.right,
    8,
    'Leave 8px before the title'
  )
}

// Exercise the pinned-summary branch that used to crush text while chat width animated.
export async function verifyConversationPanelLayout(control) {
  const selector = testId => `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="${testId}"]`
  const previousSize = JSON.parse(
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 1600, height: 1200 }),
    })
  )
  const headerControl = id => `[data-testid="workbench-main-header"] [data-testid="${id}"]`
  const toggle = headerControl('toggle-right-workspace-panel-button')
  const shell = selector('right-workspace-panel-shell')
  const spacer = selector('environment-info-panel-spacer')
  const frame = selector('desktop-workbench-scroll-frame')
  const environment = headerControl('environment-info-button')
  let wasPinned
  try {
    await control.command('waitFor', `${shell}[data-panel-present="false"]`)
    await control.command(
      'waitFor',
      `${selector('environment-info-panel-container')}[data-docked="true"]`
    )
    await assertConversationTitleAlignment(control)
    wasPinned = await control.command('getAttribute', environment, { value: 'aria-expanded' })
    if (wasPinned !== 'true') await control.command('click', environment)
    await control.command(
      'waitFor',
      `${selector('environment-info-panel-container')}[class~="w-[320px]"]`
    )
    assert.equal(await control.command('getStyle', spacer, { value: 'width' }), '320px')
    for (const target of [frame, spacer]) {
      assert.equal(
        await control.command('getStyle', target, { value: 'transition-property' }),
        'none',
        'Conversation geometry must commit without intermediate animated widths'
      )
    }
    await control.command('click', toggle)
    await control.command('waitFor', `${shell}[aria-hidden="false"]`)
    assert.equal(await control.command('getStyle', spacer, { value: 'width' }), '0px')
    assert.equal(await control.command('getStyle', frame, { value: 'transition-property' }), 'none')
    await control.command('click', toggle)
    await control.command('waitFor', `${shell}[data-panel-present="false"]`)
    assert.equal(await control.command('getStyle', spacer, { value: 'width' }), '320px')
    assert.equal(await control.command('getStyle', frame, { value: 'transition-property' }), 'none')
  } finally {
    if ((await control.command('getAttribute', shell, { value: 'aria-hidden' })) === 'false') {
      await control.command('click', toggle)
    }
    if (wasPinned === 'false') await control.command('click', environment)
    await control.command('setMainWindowSize', 'body', { value: JSON.stringify(previousSize) })
  }
}
