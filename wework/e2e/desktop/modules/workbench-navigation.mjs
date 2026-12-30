import assert from 'node:assert/strict'
import { verifySplitFrame, waitForElementWidth } from './layout-metrics.mjs'

export const ACTIVE_WORKSPACE = '[data-workspace-tab-content][aria-hidden="false"]'

function singleControl(metrics, id) {
  const matches = metrics.filter(item => item.testId === id)
  assert.equal(matches.length, 1, `Expected one ${id} in the measured controls`)
  return matches[0]
}

// Returning from an auxiliary tab must preserve the main workspace's view and any open dialog.
export async function selectMainWorkspace(control, timeoutMs) {
  const options = { visible: true, timeoutMs }
  const main = '[data-testid="workspace-tab-select-main-workspace"]'
  const inactiveMain = `${main}[aria-selected="false"]`
  if (Number(await control.command('getElementCount', inactiveMain)) > 0) {
    await control.command('clickWhenEnabled', inactiveMain, options)
    await control.command('waitFor', `${main}[aria-selected="true"]`, options)
  }
}

// Each retained workspace owns a switcher. Wait for the current one to mount,
// then confirm the destination's switcher after the active workspace changes.
export async function selectDesktopView(control, view, timeoutMs) {
  await selectMainWorkspace(control, timeoutMs)
  const selector = `${ACTIVE_WORKSPACE} [data-testid="desktop-views"] [data-tab-kind="${view}"]`
  const options = { visible: true, timeoutMs }
  await control.command('clickWhenEnabled', selector, options)
  await control.command('waitFor', `${selector}[aria-selected="true"]`, options)
}

const centerY = item => item.top + item.height / 2

export function assertWorkbenchLauncher(launcher, before, after) {
  assert.ok(launcher.hitTestVisible, 'The workbench launcher must be unobstructed')
  assert.equal(launcher.height, 28, 'Use the desktop toolbar target height')
  assert.equal(centerY(launcher), centerY(before), 'Center the workbench on its row')
  assert.ok(
    before.right + 4 <= launcher.left && launcher.right + 4 <= after.left,
    'Keep the workbench clear of adjacent controls'
  )
  assert.ok(launcher.scrollWidth <= launcher.clientWidth, 'Show the full workbench control')
}

function assertSidebarHeader(brand, launcher, search, more, views) {
  assert.equal(brand.text, 'WeWork')
  assert.ok(brand.width > 0 && brand.left >= views.left && brand.right <= search.left)
  assertWorkbenchLauncher(launcher, brand, search)
  assert.match(launcher.text, /^(工作台|Workbenches)$/)
  for (const item of [search, more]) {
    assert.ok(item.hitTestVisible, `Sidebar action ${item.testId} must be unobstructed`)
    assert.equal(item.width, 28)
    assert.equal(item.height, 28)
    assert.equal(centerY(item), centerY(brand), `Align ${item.testId} with WeWork`)
  }
  assert.equal(more.left - search.right, 4, 'Keep More tools immediately after search')
  assert.equal(views.right - more.right, 2, 'Inset the toolbar from the view strip')
  assert.ok(Math.max(brand.bottom, more.bottom) <= views.top, 'Place the views below the toolbar')
}

export function assertSidebarNavigation(
  brand,
  launcher,
  search,
  more,
  views,
  create,
  label,
  lastAction = create
) {
  assertSidebarHeader(brand, launcher, search, more, views)
  assert.ok(create.hitTestVisible, `Sidebar action ${create.testId} must be unobstructed`)
  assert.equal(create.top - views.bottom, 8, 'Leave 8px between the tabs and the create action')
  assert.equal(create.height, 32, 'Keep the create action one directory row high')
  assert.equal(views.left - create.left, 4, 'Align the create action with the directory rows')
  assert.equal(label.left - create.left, 32, 'Use the directory inset, 16px icon and 8px gap')
  assert.equal(lastAction.right, more.right, 'Align the end of the action row with More tools')
}

export function assertTaskViewSplit(create, primary, trigger) {
  assert.equal(primary.left - create.right, 4, 'Place task view controls beside New task')
  assert.equal(primary.right, trigger.left, 'Keep both task view targets contiguous')
  for (const button of [primary, trigger]) {
    assert.ok(button.hitTestVisible, 'Task view controls must be unobstructed')
    assert.equal(button.width, 24)
    assert.equal(button.height, 28)
    assert.equal(centerY(button), centerY(create), 'Center task view controls with New task')
  }
}

export async function verifyTaskNavigation(control, timeoutMs) {
  const ids = [
    'workspace-tab-add',
    'titlebar-main-actions',
    'wework-notifications-button',
    'workspace-rail-brand',
    'workbench-launcher',
    'runtime-search-button',
    'sidebar-more-tools',
    'desktop-views',
    'new-chat-button',
    'runtime-priority-filter-button',
    'runtime-task-view-menu-button',
    'workspace-tab-select-fixed-task',
    'personal-stand-in-button',
    'workspace-tab-select-fixed-board',
    'workspace-tab-select-pending-interactions',
  ]
  const selectors = [...ids, 'automation-button'].map(id => `[data-testid="${id}"]`)
  selectors.push('[data-testid="new-chat-button"] > span')
  await control.command('waitFor', '[data-testid="titlebar-main-actions"]', {
    visible: true,
    timeoutMs,
  })
  const controls = JSON.parse(
    await control.command('getElementMetrics', selectors.join(', '), {
      value: JSON.stringify({ includeText: true, attributeNames: ['aria-selected'] }),
    })
  ).filter(control => control.visible)
  assert.ok(
    !controls.some(item => item.testId === 'automation-button'),
    'Scheduled must not appear in the task view'
  )
  const [
    addTab,
    tools,
    bell,
    brand,
    launcher,
    search,
    more,
    strip,
    create,
    primary,
    trigger,
    ...views
  ] = ids.map(id => singleControl(controls, id))
  const sameRow = items =>
    Math.max(...items.map(item => item.top)) < Math.min(...items.map(item => item.bottom))
  assert.ok(sameRow([addTab, tools, bell]), 'Conversation and window tools share one row')
  assert.ok(addTab.right <= tools.left && tools.right <= bell.left, 'Header actions must fit')
  assert.ok(sameRow(views), 'All four views must fit on one row')
  const label = controls[controls.indexOf(create) + 1]
  assertSidebarNavigation(brand, launcher, search, more, strip, create, label, trigger)
  assertTaskViewSplit(create, primary, trigger)
  assert.ok(addTab.bottom <= brand.top, 'Keep the sidebar title below the window controls')
  assert.equal(views[0].left, strip.left)
  assert.ok(Math.abs(views.at(-1).right - strip.right) <= 0.5, 'Fill the entire view strip')
  assert.ok(views.every(view => launcher.bottom <= view.top && view.bottom <= create.top))
  assert.ok(
    [...views, addTab, bell].every(item => item.hitTestVisible),
    'Navigation must be unobstructed'
  )
  assert.equal(views[0].attributes['aria-selected'], 'true')
  for (const [index, view] of views.slice(1).entries()) {
    const gap = view.left - views[index].right
    assert.ok(gap >= 0 && gap <= 0.5, `No gap or overlap before ${view.testId}`)
  }
}

async function verifyScheduledShortcut(control, shortcut) {
  const navigation = `${ACTIVE_WORKSPACE} [data-testid="desktop-view-navigation"]`
  const heading = `${navigation} .sidebar-section-heading:has([data-testid="automation-button"])`
  const ids = [
    'workspace-rail-brand',
    'workbench-launcher',
    'runtime-search-button',
    'sidebar-more-tools',
    'desktop-views',
  ]
  const selectors = [
    ...ids.map(id => `${navigation} [data-testid="${id}"]`),
    `${heading} > h3`,
    shortcut,
    `${shortcut} > svg`,
    `${shortcut} > span`,
  ]
  const buttons = JSON.parse(
    await control.command('getElementMetrics', selectors.join(', '), { value: 'includeText' })
  )
  assert.equal(buttons.length, ids.length + 4, 'Expected a single heading and labeled clock')
  const [brand, launcher, search, more, views, directory, clock, icon, label] = buttons
  assert.deepEqual(
    buttons.slice(0, ids.length).map(button => button.testId),
    ids
  )
  assert.equal(clock.testId, 'automation-button')
  assertSidebarHeader(brand, launcher, search, more, views)
  assert.match(directory.text, /^(个人助理|Personal assistants)$/)
  assert.equal(directory.left - views.left, 4, 'Keep the section heading on the icon inset')
  assert.equal(centerY(directory) - views.bottom, 24, 'Align Personal assistants with New task')
  assert.match(label.text, /^(已安排|Scheduled)$/)
  assert.ok(label.width > 0 && label.scrollWidth <= label.clientWidth, 'Show the entire label')
  assert.equal(icon.width, 16)
  assert.equal(icon.height, 16)
  assert.equal(centerY(icon), centerY(clock))
  assert.equal(icon.left - clock.left, 6)
  assert.equal(label.left - icon.right, 4)
  assert.equal(clock.right - label.right, 6)
  assert.equal(clock.height, 28)
  assert.ok(clock.hitTestVisible, 'The Scheduled shortcut must be unobstructed')
  assert.ok(views.bottom <= clock.top && directory.right <= clock.left)
  assert.equal(centerY(clock), centerY(directory), 'Align Scheduled with Personal assistants')
}

export async function openAssistantSchedules(control, timeoutMs) {
  await selectDesktopView(control, 'assistant', timeoutMs)
  const shortcut = `${ACTIVE_WORKSPACE} [data-testid="automation-button"]`
  const visible = { visible: true, timeoutMs }
  await control.command('waitFor', shortcut, visible)
  await verifyScheduledShortcut(control, shortcut)
  const currentTab = () =>
    control.command('getAttribute', ACTIVE_WORKSPACE, { value: 'data-workspace-tab-content' })
  const tabCount = () =>
    control.command('getElementCount', '[data-testid="workspace-tab-strip"] [role="tab"]')
  const tab = await currentTab()
  const count = await tabCount()
  assert.ok(tab, 'The assistant must own the current workspace')
  await control.command('clickWhenEnabled', shortcut, visible)
  const schedules = `${ACTIVE_WORKSPACE} [data-testid="stand-in-schedules"][data-scope="personal"]`
  await control.command('waitFor', schedules, visible)
  assert.equal(await currentTab(), tab, 'Scheduled must keep the assistant workspace active')
  assert.equal(await tabCount(), count, 'Scheduled must not add another workspace tab')
  return schedules
}

export async function verifyPendingPreview(control, { question, context, draft, timeoutMs }) {
  const preview = '[data-testid="workspace-rail-header"] [data-testid="pending-preview"]'
  const card = '[data-testid="pending-preview-card"]'
  const input = `${card} [data-testid="interaction-reply-input"]:enabled`
  const page = `${ACTIVE_WORKSPACE} [data-testid="runtime-interactions-page"]`
  const selected = `${page} [data-testid="interaction-list-item"][aria-pressed="true"]`
  const visible = { visible: true, timeoutMs }
  await control.command('waitFor', preview, { ...visible, text: question })
  const selectors = [
    '[data-testid="workspace-rail-header"]',
    '[data-testid="pending-preview"]',
    '[data-testid="pending-preview-pointer"]',
    ...['workspace-rail-brand', 'desktop-views', 'workspace-tab-select-pending-interactions'].map(
      id => `${ACTIVE_WORKSPACE} [data-testid="${id}"]`
    ),
  ]
  const metrics = JSON.parse(
    await control.command('getElementMetrics', selectors.join(', '), { value: 'includeText' })
  )
  const header = singleControl(metrics, 'workspace-rail-header')
  const rail = singleControl(metrics, 'pending-preview')
  const brand = singleControl(metrics, 'workspace-rail-brand')
  const views = singleControl(metrics, 'desktop-views')
  const pending = singleControl(metrics, 'workspace-tab-select-pending-interactions')
  assert.ok(!metrics.some(item => item.testId === 'pending-preview-pointer'), 'No preview arrow')
  assert.ok(rail.hitTestVisible, 'Pending preview must be clickable in the titlebar')
  assert.ok(
    header.left <= rail.left &&
      rail.right <= header.right &&
      header.top <= rail.top &&
      rail.bottom <= header.bottom,
    'Keep the single pending preview in the upper-left window header'
  )
  assert.equal(brand.text, 'WeWork')
  assert.ok(header.bottom <= brand.top && brand.bottom <= views.top)
  assert.ok(pending.width > 0 && pending.hitTestVisible)
  assert.ok(views.top <= pending.top && pending.bottom <= views.bottom)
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
  await control.command('waitFor', preview, { visible: false, timeoutMs })
  // Restore the collaboration surface for the independent notification entry.
  await selectDesktopView(control, 'board', timeoutMs)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKSPACE} [data-testid="workspace-tab-select-fixed-board"][aria-selected="true"]`,
    visible
  )
  await control.command('waitFor', preview, { ...visible, text: question })
  await verifySettingsChrome(control, { question, timeoutMs })
  await control.command(
    'waitFor',
    `${ACTIVE_WORKSPACE} [data-testid="workspace-tab-select-fixed-board"][aria-selected="true"]`,
    visible
  )
}

async function verifySettingsChrome(control, { question, timeoutMs }) {
  const visible = { visible: true, timeoutMs }
  const rail = '[data-testid="workspace-rail-header"]'
  const preview = `${rail} [data-testid="pending-preview"]`
  const launcher = `${rail} [data-testid="workbench-launcher"]`
  const sidebar = '[data-testid="settings-sidebar"]'
  const frame = '[data-testid="settings-workbench-frame"]'
  const back = '[data-testid="settings-back-button"]'

  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKSPACE} [data-testid="sidebar-open-settings"]`,
    visible
  )
  await control.command('waitFor', '[data-testid="wework-settings-page"]', visible)
  await control.command('waitFor', preview, { ...visible, text: question })
  await verifySplitFrame(control, frame)

  const metrics = JSON.parse(
    await control.command(
      'getElementMetrics',
      [rail, launcher, preview, '[data-testid="workspace-title"]'].join(', '),
      { value: 'includeText' }
    )
  )
  const header = singleControl(metrics, 'workspace-rail-header')
  const launcherBox = singleControl(metrics, 'workbench-launcher')
  const previewBox = singleControl(metrics, 'pending-preview')
  const titleBox = singleControl(metrics, 'workspace-title')

  assert.equal(launcherBox.width, 28, 'Use the compact workbench launcher inside the fixed rail')
  assert.equal(launcherBox.height, 28, 'Use the desktop toolbar height for the compact launcher')
  assert.ok(launcherBox.hitTestVisible, 'Compact workbench launcher must be unobstructed')
  assert.ok(previewBox.hitTestVisible, 'Pending preview in Settings must be unobstructed')
  assert.ok(
    launcherBox.right + 4 <= previewBox.left && previewBox.right <= header.right,
    'Keep the pending preview inside the Settings rail header without overlapping the launcher'
  )
  assert.match(titleBox.text, /^(设置|Settings)$/, 'Show Settings in the single-tab titlebar')

  await control.command(
    'clickWhenEnabled',
    `${rail} [data-testid="collapse-sidebar-button"]`,
    visible
  )
  await waitForElementWidth(
    control,
    sidebar,
    width => width === 0,
    'Collapsed settings sidebar',
    timeoutMs
  )
  await control.command('waitFor', `${rail} [data-testid="expand-sidebar-button"]`, visible)
  await control.command('waitFor', back, visible)
  const [collapsedBack] = JSON.parse(await control.command('getElementMetrics', back))
  assert.ok(
    collapsedBack?.hitTestVisible,
    'Keep Back unobstructed when the settings sidebar collapses'
  )

  await control.command(
    'clickWhenEnabled',
    `${rail} [data-testid="expand-sidebar-button"]`,
    visible
  )
  await waitForElementWidth(
    control,
    sidebar,
    width => width >= 240,
    'Expanded settings sidebar',
    timeoutMs
  )
  await control.command('waitFor', `${rail} [data-testid="collapse-sidebar-button"]`, visible)

  await control.command('clickWhenEnabled', back, visible)
  await control.command('waitFor', '[data-testid="wework-settings-page"]', {
    visible: false,
    timeoutMs,
  })
}
