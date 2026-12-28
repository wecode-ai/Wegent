import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

const moreTools =
  '[data-workspace-tab-content][aria-hidden="false"] [data-testid="sidebar-more-tools"]'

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
