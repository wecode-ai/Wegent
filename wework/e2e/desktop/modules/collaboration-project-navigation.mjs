import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

function projectViewTabId(view) {
  return (
    {
      calendar: 'collaboration-calendar-tab',
      gantt: 'collaboration-gantt-tab',
      milestones: 'collaboration-milestones-tab',
    }[view] ?? `collaboration-tab-${view}`
  )
}

export function collaborationProjectViewSelector(contentSelector, view, selected = false) {
  const selection = selected ? `:has([data-value=${JSON.stringify(view)}])` : ''
  const available = `[data-available-views~=${JSON.stringify(view)}]`
  const compact = `${contentSelector} [data-testid="collaboration-project-view-select"]${available}${selection}`
  const tabId = projectViewTabId(view)
  const tab = `${contentSelector} [data-testid="${tabId}"]${selected ? '[aria-current="page"]' : ''}`
  return `${compact}, ${tab}`
}

export async function selectCollaborationProjectView(
  control,
  contentSelector,
  view,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  const compact = `${contentSelector} [data-testid="collaboration-project-view-select"]`
  const tab = `${contentSelector} [data-testid="${projectViewTabId(view)}"]`
  // Selecting a view can also cause ResizeObserver to replace the navigation.
  await control.command('chooseWhenEnabled', `${compact}, ${tab}`, {
    value: view,
    target: collaborationProjectViewSelector(contentSelector, view, true),
    visible: true,
    timeoutMs,
  })
}

/** Team roles open from the project roster and keep Members selected in the sidebar. */
export async function openProjectTeamRoles(
  control,
  contentSelector,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  const members = `${contentSelector} [data-testid="collaboration-project-settings-members"]`
  const roster = `${contentSelector} [data-testid="collaboration-project-members-page"]`
  await control.command('clickWhenEnabled', members, { timeoutMs })
  await control.command(
    'clickWhenEnabled',
    `${roster} [data-testid="collaboration-project-settings-groups"]`,
    { visible: true, timeoutMs }
  )
  await control.command(
    'waitFor',
    `${contentSelector} [data-testid="collaboration-project-groups-page"]`,
    { visible: true, timeoutMs }
  )
  await control.command('waitFor', `${members}[aria-current="page"]`, { visible: true, timeoutMs })
}

export async function waitForProjectIdentity(
  control,
  contentSelector,
  projectName,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  const title = `${contentSelector} [data-testid="cloud-project-header-title"]`
  await control.command('waitFor', title, { text: projectName, timeoutMs })
  // Keep identity and its visibility bound to the layout at each renderer observation.
  const compact = ':has([data-testid="collaboration-project-view-select"])'
  const wideTitle = `${contentSelector}:not(${compact}) [data-testid="cloud-project-header-title"]`
  const selectedProject = `${contentSelector}${compact} [data-testid="collaboration-platform-sidebar"] [data-testid^="collaboration-workspace-project-"][aria-current="page"]`
  await control.command('waitFor', `${wideTitle}, ${selectedProject}`, {
    text: projectName,
    visible: true,
    timeoutMs,
  })
}

export async function waitForLocalProjectNavigation(
  control,
  contentSelector,
  projectName,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  await waitForProjectIdentity(control, contentSelector, projectName, timeoutMs)
  await selectCollaborationProjectView(control, contentSelector, 'board', timeoutMs)
  await control.command('waitFor', `${contentSelector} [data-testid="collaboration-board"]`, {
    visible: true,
    timeoutMs,
  })
}
