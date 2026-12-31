import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'
import { waitForValue } from './wait.mjs'

export async function waitForNavigationFocus(control, selector) {
  await control.command('waitFor', selector, { visible: true })
  const target = await control.command('getAttribute', selector, { value: 'data-testid' })
  if (!target) throw new Error(`Missing navigation target ID for ${selector}`)
  // Background Electron windows retain document.activeElement but do not match :focus.
  await waitForValue(
    () => control.command('getActiveElementTestId', 'body'),
    activeId => activeId === target,
    `Expected keyboard focus on ${target}`,
    DEFAULT_STEP_TIMEOUT_MS
  )
}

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

export async function returnFromProjectTeams(
  control,
  content,
  view,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  const picker = content + ' [data-testid="agent-market-project"]'
  const id = await control.command('getAttribute', picker, { value: 'data-value' })
  await control.command(
    'clickWhenEnabled',
    content + ' [data-testid="collaboration-workspace-project-' + id + '"]',
    { timeoutMs }
  )
  await control.command('waitFor', picker, { visible: false, timeoutMs })
  await selectCollaborationProjectView(control, content, view, timeoutMs)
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
  await click('collaboration-agents-scope-mine')
  await click('agent-market-project')
  await click('agent-market-project-' + id)
  await control.command(
    'waitFor',
    content + ' [data-testid="agent-market-project"][data-value="' + id + '"]',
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

// Desktop headers show #sequence and retain the full issue key in the tooltip.
export async function waitForIssueIdentity(
  control,
  detail,
  issueId,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS
) {
  await control.command(
    'waitFor',
    `${detail} header span[data-tooltip-label=${JSON.stringify(issueId)}]`,
    {
      visible: true,
      timeoutMs,
    }
  )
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
