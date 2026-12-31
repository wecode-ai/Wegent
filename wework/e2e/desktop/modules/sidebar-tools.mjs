import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

const activeWorkspace = '[data-workspace-tab-content][aria-hidden="false"]'
const moreTools = `${activeWorkspace} [data-testid="sidebar-more-tools"]`

async function toggleSidebarTools(control, open) {
  const state = open ? '[data-open]' : ':not([data-open])'
  await control.command('clickWhenEnabled', moreTools, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', moreTools + state, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
}

export const openSidebarTools = control => toggleSidebarTools(control, true)
export const closeSidebarTools = control => toggleSidebarTools(control, false)

// An uninstalled plugin may have been the only item in the menu.
export async function withSidebarTools(control, check, required) {
  if (required)
    await control.command('waitFor', moreTools, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  const closed = moreTools + ':not([data-open])'
  const shouldOpen = Number(await control.command('getElementCount', closed)) > 0
  if (shouldOpen) await openSidebarTools(control)
  try {
    await check()
  } finally {
    if (shouldOpen) await closeSidebarTools(control)
  }
}

const taskView = `${activeWorkspace} [data-testid="runtime-task-view-control"]`
const taskViewTrigger = `${taskView} [data-testid="runtime-task-view-menu-button"]`
const taskViewPrimary = `${taskView} [data-testid="runtime-priority-filter-button"]`
const taskViewMenu = '[data-testid="runtime-task-view-menu"]'

export async function openTaskViewMenu(control) {
  await control.command('clickWhenEnabled', taskViewTrigger, { visible: true })
  await control.command('waitFor', taskViewMenu, { visible: true })
}

export async function clickTaskViewAction(control, selector) {
  await control.command('clickWhenEnabled', selector, { visible: true })
  await control.command('waitFor', taskViewMenu, { visible: false })
  await control.command('waitFor', moreTools + ':not([data-open])', { visible: true })
}

export async function selectTaskViewAction(control, action) {
  await openTaskViewMenu(control)
  await clickTaskViewAction(control, `[data-testid="runtime-task-view-${action}"]`)
}

export async function runPrimaryTaskViewAction(control, constraint = '') {
  await clickTaskViewAction(control, taskViewPrimary + constraint)
}
