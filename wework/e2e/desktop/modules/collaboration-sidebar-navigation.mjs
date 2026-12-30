import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

export const COLLABORATION_SIDEBAR_SELECTOR = '[data-testid="collaboration-platform-sidebar"]'
const activeTab = '[data-workspace-tab-content][aria-hidden="false"]'

// The active home renders each header either inline or in its own titlebar slot.
function homeHeader(pane) {
  return `:is(${activeTab} [data-testid="personal-home"], [data-testid="workbench-${pane}-header"])`
}

export function homeAction(name) {
  return `${homeHeader('main')} [data-testid="personal-home-${name}"]:not([hidden] *)`
}

export const homeTabs = `${homeHeader('side')} [data-testid="personal-home-tabs"]:not([hidden] *)`
export const standInTab = `${homeTabs} [data-testid="personal-home-tab-stand-in"]`

export function inCollaborationSidebar(selector, contentSelector = '') {
  const sidebarSelector = `${COLLABORATION_SIDEBAR_SELECTOR} ${selector}`
  return contentSelector ? `${contentSelector} ${sidebarSelector}` : sidebarSelector
}

/** Reveal the exact target after it mounts, regardless of sidebar list length. */
export async function revealCollaborationSidebarElement(
  control,
  selector,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  await control.command('waitFor', selector, { timeoutMs })
  await control.command('scrollIntoView', selector, { visible: true })
  await control.command('waitFor', selector, { visible: true, timeoutMs })
}

const catalogPages = {
  devices: {
    parent: 'agents',
    view: 'collaboration-agents-page',
    page: 'collaboration-devices-page',
  },
  templates: {
    parent: 'projects',
    view: 'collaboration-projects-view',
    page: 'collaboration-template-page',
  },
}

/** Leave the final click to callers that inspect the first paint of a cached catalog. */
export async function revealCollaborationCatalogLink(control, catalog) {
  const { parent, view } = catalogPages[catalog]
  const sidebar = inCollaborationSidebar(
    `[data-testid="collaboration-primary-${parent}"]`,
    activeTab
  )
  await revealCollaborationSidebarElement(control, sidebar)
  await control.command('clickWhenEnabled', sidebar)
  const link = `${activeTab} [data-testid="${view}"] [data-testid="collaboration-primary-${catalog}"]`
  await control.command('waitFor', link, { visible: true })
  return link
}

export async function openCollaborationCatalog(control, catalog) {
  const link = await revealCollaborationCatalogLink(control, catalog)
  await control.command('clickWhenEnabled', link)
  await control.command('waitFor', `${activeTab} [data-testid="${catalogPages[catalog].page}"]`, {
    visible: true,
  })
}

/** Wait for the project groups that now display their spaces directly. */
export async function expandCollaborationSpaces(
  control,
  contentSelector = activeTab,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  await control.command(
    'waitFor',
    inCollaborationSidebar('[data-testid="collaboration-project-tree"]', contentSelector),
    { timeoutMs }
  )
}
