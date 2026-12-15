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
  const teamPicker = contentSelector + ' [data-testid="agent-team-project"]'
  if (Number(await control.command('getElementCount', teamPicker))) {
    const projectId = await control.command('getAttribute', teamPicker, { value: 'data-value' })
    await control.command(
      'clickWhenEnabled',
      contentSelector + ' [data-testid="collaboration-workspace-project-' + projectId + '"]',
      { timeoutMs }
    )
    await control.command('waitFor', teamPicker, { visible: false, timeoutMs })
  }
  // Settings replaces the view switcher with a title and a back button.
  const settingsTitle =
    contentSelector + ' span[data-testid="collaboration-tab-manage"][aria-current="page"]'
  if (Number(await control.command('getElementCount', settingsTitle))) {
    if (view === 'manage') return
    await control.command(
      'clickWhenEnabled',
      contentSelector + ' [data-testid="collaboration-tab-board"]',
      { timeoutMs }
    )
    await control.command(
      'waitFor',
      collaborationProjectViewSelector(contentSelector, 'board', true),
      { visible: true, timeoutMs }
    )
    if (view === 'board') return
  }
  const compact = contentSelector + ' [data-testid="collaboration-project-view-select"]'
  const tab = `${contentSelector} [data-testid="${projectViewTabId(view)}"]`
  // Selecting a view can also cause ResizeObserver to replace the navigation.
  await control.command('chooseWhenEnabled', `${compact}, ${tab}`, {
    value: view,
    target: collaborationProjectViewSelector(contentSelector, view, true),
    visible: true,
    timeoutMs,
  })
}

export async function openProjectTeamRoles(control, content, timeoutMs = DEFAULT_STEP_TIMEOUT_MS) {
  const selected =
    content + ' [data-testid^="collaboration-workspace-project-"][aria-current="page"]'
  const row = await control.command('getAttribute', selected, { value: 'data-testid' })
  const id = row.slice('collaboration-workspace-project-'.length)
  const click = testId =>
    control.command('clickWhenEnabled', '[data-testid="' + testId + '"]', {
      visible: true,
      timeoutMs,
    })
  await control.command(
    'clickWhenEnabled',
    content + ' [data-testid="collaboration-primary-agents"]',
    { timeoutMs }
  )
  await click('collaboration-agents-teams')
  await click('agent-team-project')
  await click('agent-team-project-' + id)
  await control.command(
    'waitFor',
    content + ' [data-testid="agent-team-project"][data-value="' + id + '"]',
    { visible: true, timeoutMs }
  )
}

export async function projectAgentAction(
  control,
  content,
  id,
  action,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  await control.command(
    'clickWhenEnabled',
    content + ' [data-testid="project-agent-actions-' + id + '"]',
    { timeoutMs }
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="project-agent-' + action + '-' + id + '"]',
    { visible: true, timeoutMs }
  )
  if (action === 'archive' || action === 'reactivate') {
    await control.command(
      'clickWhenEnabled',
      '[data-testid="project-agent-change-status-confirm"]',
      { timeoutMs }
    )
    await control.command('waitFor', '[data-testid="project-agent-change-status-dialog"]', {
      visible: false,
      timeoutMs,
    })
  }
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
