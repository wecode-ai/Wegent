import assert from 'node:assert/strict'
import { ACTIVE_WORKSPACE } from './workbench-navigation.mjs'

export async function verifySidebarPageTab(control, { selector, menuItem, kind, verifyPage }) {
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
  const strip = '[data-testid="workspace-tab-strip"]'
  const selected = `${strip} [data-tab-kind="${kind}"][aria-selected="true"]:not([data-tab-id="${sourceId}"])`
  await control.command('waitFor', selected, visible)
  const tabId = await control.command('getAttribute', selected, { value: 'data-tab-id' })
  assert.ok(tabId, 'The destination must have its own workspace tab')
  await control.command(
    'waitFor',
    `[data-workspace-tab-content="${tabId}"][aria-hidden="false"]`,
    visible
  )
  await verifyPage()
  await control.command('clickWhenEnabled', `${strip} [data-tab-id="${sourceId}"]`, visible)
  await control.command('waitFor', target, visible)
  await control.command('click', `[data-testid="workspace-tab-close-${tabId}"]`)
  await control.command('waitFor', `${strip} [data-tab-id="${tabId}"]`, { visible: false })
}
