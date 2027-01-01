import assert from 'node:assert/strict'
import { ACTIVE_WORKSPACE } from './workbench-navigation.mjs'
import { WORKBENCH_READY_TIMEOUT_MS } from './shared.mjs'

const strip = '[data-testid="workspace-tab-strip"]'

async function openSidebarPageTab(control, { selector, menuItem, kind }) {
  const visible = { visible: true }
  const sourceId = await control.command('getAttribute', ACTIVE_WORKSPACE, {
    value: 'data-workspace-tab-content',
  })
  const source = `[data-workspace-tab-content="${sourceId}"][aria-hidden="false"]`
  const target = `${source} ${selector}`
  await control.command('scrollIntoView', target, visible)
  if (menuItem) {
    await control.command('contextMenu', target)
    await control.command('clickWhenEnabled', `[data-testid="${menuItem}"]`, visible)
  } else {
    await control.command('click', target, {
      ...visible,
      clickModifier: process.platform === 'darwin' ? 'Meta' : 'Control',
    })
  }
  const selected = `${strip} [data-tab-kind="${kind}"][aria-selected="true"]:not([data-tab-id="${sourceId}"])`
  await control.command('waitFor', selected, visible)
  const tabId = await control.command('getAttribute', selected, { value: 'data-tab-id' })
  assert.ok(tabId, 'The destination must have its own workspace tab')
  await control.command(
    'waitFor',
    `[data-workspace-tab-content="${tabId}"][aria-hidden="false"]`,
    visible
  )
  const restore = async () => {
    await control.command('clickWhenEnabled', `${strip} [data-tab-id="${sourceId}"]`, visible)
    await control.command('waitFor', target, visible)
  }
  return { tabId, restore }
}

export async function verifySidebarPageTab(control, options) {
  const { tabId, restore } = await openSidebarPageTab(control, options)
  await options.verifyPage()
  await restore()
  await control.command('click', `[data-testid="workspace-tab-close-${tabId}"]`)
  await control.command('waitFor', `${strip} [data-tab-id="${tabId}"]`, { visible: false })
}

// Keep the original conversation selected while moving the independent queue to a window.
export async function openPendingTopTab(control) {
  const { tabId, restore } = await openSidebarPageTab(control, {
    selector: '[data-testid="workspace-tab-select-pending-interactions"]',
    kind: 'auxiliary',
  })
  await restore()
  return tabId
}

export async function addTaskTopTab(control) {
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-add"]')
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-add-task"]')
  const selected = `${strip} [data-testid^="workspace-tab-select-task-"][aria-selected="true"]`
  await control.command('waitFor', selected, { visible: true })
  return control.command('getAttribute', selected, { value: 'data-tab-id' })
}

export async function openWorkspaceWindow(control, trigger) {
  const [ready] = await Promise.all([
    control.awaitReadyAfter(control.readyCount, WORKBENCH_READY_TIMEOUT_MS),
    trigger(),
  ])
  const { windowLabel } = ready
  assert.ok(windowLabel.startsWith('workspace-'), 'Expected a separate workspace window')
  control.activateWindow('main')
  return { windowLabel, command: (...args) => control.commandForWindow(windowLabel, ...args) }
}

export async function detachTopTab(control, tabId) {
  const tab = `${strip} [data-tab-id="${tabId}"]`
  await control.command('waitFor', tab, { visible: true })
  await control.command('contextMenu', tab)
  const detached = await openWorkspaceWindow(control, () =>
    control.command('clickWhenEnabled', '[data-testid="workspace-tab-open-new-window"]', {
      visible: true,
    })
  )
  await control.command('waitFor', tab, { visible: false })
  return detached
}
