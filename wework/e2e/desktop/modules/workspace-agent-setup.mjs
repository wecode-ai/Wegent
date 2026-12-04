import assert from 'node:assert/strict'

import {
  inCollaborationSidebar,
  expandCollaborationSpaces,
  revealCollaborationSidebarElement,
  openDirectProjectCreation,
  openProjectAgentCreator,
  selectCloudAgentModel,
  selectProjectRunnerModel,
  configureFirstProjectExecutionEnvironment,
} from './workspace-flows.mjs'
import {
  collaborationProjectViewSelector,
  selectCollaborationProjectView,
} from './collaboration-project-navigation.mjs'
import { verifyExecutionActivityOrder } from './issue-execution-activity-order.mjs'
import { waitForValue, withTimeout } from './wait.mjs'

export { waitForValue }

export async function prepareCollaborationProject(
  control,
  { contentSelector, createProject, beforeConfigure, environmentId, timeoutMs }
) {
  const project = await createProject()
  await beforeConfigure?.(project)
  await configureFirstProjectExecutionEnvironment(
    control,
    contentSelector,
    timeoutMs,
    environmentId
  )
  return project
}

export async function verifyAssignedAgentRunning(
  control,
  { scoped, modelStarted, startFailure, modelTimeoutMs, timeoutMs, waitForRunning, beforeActivity }
) {
  await withTimeout(modelStarted, modelTimeoutMs, startFailure)
  await waitForRunning()
  await beforeActivity?.()
  await verifyExecutionActivityOrder(control, scoped, 'running', timeoutMs)
}

export function localWorkspaceAgentEditor(control, timeoutMs) {
  return {
    displayName: '[data-testid="cloud-project-chat-agent-display-name"]',
    prompt: '[data-testid="cloud-project-chat-agent-system-prompt"]',
    save: '[data-testid="cloud-project-chat-agent-save"]',
    selectModel: () => selectProjectRunnerModel(control, timeoutMs),
    openPrompt: () =>
      control.command('click', '[data-testid="cloud-project-chat-agent-editor-advanced-toggle"]'),
  }
}

export function cloudWorkspaceAgentEditor(control, request, model, timeoutMs, environmentId) {
  return {
    displayName: '[data-testid="wework-agent-display-name"]',
    prompt: '[data-testid="wework-agent-system-prompt"]',
    save: '[data-testid="wework-agent-resource-create"]',
    selectModel: () => selectCloudAgentModel(control, request, model, timeoutMs, environmentId),
  }
}

export async function submitWorkspaceAgent(
  control,
  { name, systemPrompt, timeoutMs, displayName, prompt, save, selectModel, openPrompt, beforeSave }
) {
  await control.command('fill', displayName, { value: name })
  await selectModel()
  await openPrompt?.()
  await control.command('fill', prompt, { value: systemPrompt })
  await beforeSave?.()
  await control.command('clickWhenEnabled', save, { timeoutMs })
}

export async function submitCollaborationIssue(
  control,
  { scoped, title, description, timeoutMs, open, beforeSave }
) {
  await control.command(open, scoped('[data-testid="collaboration-issue-create"]'))
  await control.command('fill', scoped('[data-testid="cloud-todo-title"]'), { value: title })
  await control.command('fill', scoped('[data-testid="cloud-todo-detail-description"]'), {
    value: description,
  })
  await beforeSave?.()
  await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-confirm"]'), {
    timeoutMs,
  })
}

export async function createWorkspaceAndProject(
  control,
  request,
  { contentSelector, workspaceName, projectName, timeoutMs }
) {
  const scoped = selector => `${contentSelector} ${selector}`
  const workspace = await createCollaborationWorkspace(control, request, {
    scoped,
    workspaceName,
    timeoutMs,
  })
  await control.command(
    'waitFor',
    scoped('[data-testid="collaboration-workspace-project-create"]'),
    {
      visible: true,
      timeoutMs,
    }
  )
  const project = await createCloudCollaborationProject(control, request, {
    contentSelector,
    workspaceId: workspace.id,
    projectName,
    timeoutMs,
  })
  await control.command('waitFor', scoped('[data-testid="collaboration-project-create-confirm"]'), {
    visible: false,
    timeoutMs,
  })
  await control.command('waitFor', collaborationProjectViewSelector(contentSelector, 'board'), {
    timeoutMs,
  })
  return project
}

export async function createCollaborationWorkspace(
  control,
  request,
  { scoped, workspaceName, timeoutMs, failure = 'Wework UI did not persist the workspace' }
) {
  await control.command('click', scoped('[data-testid="collaboration-workspace-create"]'))
  await control.command('fill', scoped('[data-testid="collaboration-workspace-name-input"]'), {
    value: workspaceName,
  })
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-workspace-create-confirm"]'),
    { timeoutMs }
  )
  return waitForValue(
    async () => (await request('/api/v1/workspaces')).items,
    items => items?.find(item => item.name === workspaceName),
    failure,
    timeoutMs
  )
}

export async function createCloudCollaborationProject(
  control,
  request,
  {
    contentSelector,
    workspaceId,
    projectName,
    timeoutMs,
    failure = 'Wework UI did not persist the project',
  }
) {
  const scoped = selector => `${contentSelector} ${selector}`
  await openDirectProjectCreation(control, contentSelector)
  await control.command('fill', scoped('[data-testid="collaboration-project-name-input"]'), {
    value: projectName,
  })
  await control.command('click', scoped('[data-testid="collaboration-project-create-advanced"]'))
  await control.command('click', scoped('[data-testid="cloud-project-task-provider-local"]'))
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-project-create-confirm"]'),
    { timeoutMs }
  )
  return waitForValue(
    async () => (await request(`/api/v1/workspaces/${workspaceId}/projects`)).items,
    items => items?.find(item => item.name === projectName),
    failure,
    timeoutMs
  )
}

export async function openWorkspaceAgentConfiguration(control, contentSelector, workspaceId) {
  const scoped = selector => `${contentSelector} ${selector}`
  const sidebar = selector => inCollaborationSidebar(selector, contentSelector)
  await expandCollaborationSpaces(control, contentSelector)
  const workspaceTree = sidebar(`[data-testid="collaboration-workspace-tree-${workspaceId}"]`)
  await revealCollaborationSidebarElement(
    control,
    `${workspaceTree} .collaboration-workspace-identity`
  )
  await control.command('hover', `${workspaceTree} .collaboration-workspace-identity`)
  // Only the active Workspace exposes the untagged trigger, so match both forms.
  await control.command(
    'clickWhenEnabled',
    `${workspaceTree} [data-testid^="collaboration-workspace-actions"]`
  )
  await control.command('clickWhenEnabled', '[data-testid="collaboration-workspace-nav-settings"]')
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-workspace-nav-participants"]')
  )
}

export async function createSharedWorkspaceAgent(
  control,
  request,
  { contentSelector, project, name, model, environmentId, systemPrompt, timeoutMs }
) {
  const scoped = selector => `${contentSelector} ${selector}`
  const sidebar = selector => inCollaborationSidebar(selector, contentSelector)
  await openWorkspaceAgentConfiguration(control, contentSelector, project.workspace_id)
  await openProjectAgentCreator(
    control,
    scoped('[data-testid="project-agent-add"]'),
    timeoutMs,
    'wework-agent-resource-creator'
  )
  await submitWorkspaceAgent(control, {
    name,
    systemPrompt,
    timeoutMs,
    ...cloudWorkspaceAgentEditor(control, request, model, timeoutMs, environmentId),
  })
  const source = await waitForValue(
    async () => (await request(`/api/v1/workspaces/${project.workspace_id}/agents`)).items,
    agents => agents.find(agent => agent.name === name),
    'The workspace catalog did not expose the Agent display name',
    timeoutMs
  )
  await control.command('waitFor', scoped(`[data-testid="project-agent-row-${source.team_id}"]`), {
    text: name,
    timeoutMs,
  })
  assert.equal(
    (await request(`/api/v1/cloud-projects/${project.id}/chat-agents`)).some(
      agent => agent.wegentTeamId === source.team_id
    ),
    false,
    'Creating a workspace Agent must not implicitly install it in a project'
  )
  await control.command(
    'clickWhenEnabled',
    sidebar(`[data-testid="collaboration-workspace-project-${project.id}"]`)
  )
  return source
}

export async function selectWorkspaceIssueAgent(
  control,
  triggerSelector,
  sourceId,
  timeoutMs,
  mode = 'edit'
) {
  await control.command('click', triggerSelector)
  const prefix = mode === 'create' ? 'cloud-todo-create-assignee' : 'cloud-todo-detail-assignee'
  const option = `[data-testid="${prefix}-option-resource:${sourceId}"]`
  await control.command('waitFor', option, { visible: true, timeoutMs })
  await control.command('click', option)
  await control.command('waitFor', `${triggerSelector}[data-value="resource:${sourceId}"]`, {
    visible: true,
    timeoutMs,
  })
}

export async function createAndAssignCloudIssue(
  control,
  request,
  {
    contentSelector,
    projectId,
    title,
    description,
    assigneeTarget,
    assignDuringCreate = false,
    beforeSave,
    timeoutMs,
  }
) {
  const scoped = selector => `${contentSelector} ${selector}`
  await selectCollaborationProjectView(control, contentSelector, 'board', timeoutMs)
  const selectAssignee = async () => {
    const prefix = assignDuringCreate ? 'cloud-todo-create-assignee' : 'cloud-todo-detail-assignee'
    await control.command('waitFor', scoped(`[data-testid="${prefix}"]`), { visible: true })
    await control.command('clickWhenEnabled', scoped(`[data-testid="${prefix}"]`))
    const option = `[data-testid="${prefix}-option-${assigneeTarget}"]`
    await control.command('waitFor', option, { visible: true, timeoutMs })
    await control.command('click', option)
  }
  await submitCollaborationIssue(control, {
    scoped,
    title,
    description,
    timeoutMs,
    open: 'click',
    beforeSave: assignDuringCreate
      ? async () => {
          await selectAssignee()
          await beforeSave?.()
        }
      : undefined,
  })
  const issue = await waitForValue(
    async () => (await request(`/api/v1/cloud-projects/${projectId}/loop-items`)).items,
    items => items.find(item => item.title === title),
    'Wework UI did not persist the Issue',
    timeoutMs
  )
  if (!assignDuringCreate) {
    await selectAssignee()
  }
  return issue
}

/** Revoke the real workspace grant after selection, then recover the same unsaved draft. */
export async function verifyRevokedWorkspaceIssueAgent(
  control,
  request,
  { contentSelector, project, source, title, timeoutMs }
) {
  const scoped = selector => `${contentSelector} ${selector}`
  const agentsPath = `/api/v1/cloud-projects/${project.id}/chat-agents`
  const issuesPath = `/api/v1/cloud-projects/${project.id}/loop-items`
  const runsPath = `/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`
  const grantPath = `/api/v1/workspaces/${project.workspace_id}/agents`
  const before = {
    agents: (await request(agentsPath)).map(item => item.id).sort(),
    issues: (await request(issuesPath)).items.map(item => item.id).sort(),
    runs: (await request(runsPath)).items.map(item => item.id).sort(),
  }
  await request(`${grantPath}/${source.team_id}`, { method: 'DELETE' })
  try {
    assert.equal(
      (await request(grantPath)).items.some(item => item.id === source.id),
      false,
      'The real backend did not revoke the selected workspace Agent'
    )
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-confirm"]'))
    await control.command('waitFor', scoped('[data-testid="cloud-todo-save-error"]'), {
      text: 'Workspace Agent is no longer available',
      timeoutMs,
    })
    assert.equal(
      await control.command('getValue', scoped('[data-testid="cloud-todo-title"]')),
      title
    )
    assert.equal(
      await control.command('getAttribute', scoped('[data-testid="cloud-todo-create-assignee"]'), {
        value: 'data-value',
      }),
      `resource:${source.id}`,
      'Failed binding lost the selected resource draft'
    )
    assert.deepEqual(
      (await request(agentsPath)).map(item => item.id).sort(),
      before.agents,
      'Revocation created a project binding'
    )
    assert.deepEqual(
      (await request(issuesPath)).items.map(item => item.id).sort(),
      before.issues,
      'Failed binding created an orphan Issue'
    )
    assert.deepEqual(
      (await request(runsPath)).items.map(item => item.id).sort(),
      before.runs,
      'Failed binding started an execution'
    )
  } finally {
    const restored = await request(grantPath, {
      method: 'POST',
      body: JSON.stringify({ team_id: source.team_id }),
    })
    assert.equal(restored.id, source.id, 'Restoring authorization changed the resource identity')
  }
}

export async function assertCreatedWorkspaceIssueAgent(request, { projectId, source, issue }) {
  const agents = await request(`/api/v1/cloud-projects/${projectId}/chat-agents`)
  const bindings = agents.filter(candidate => candidate.wegentTeamId === source.team_id)
  assert.equal(
    bindings.length,
    1,
    'Recovering the create draft duplicated the project Agent binding'
  )
  assert.equal(String(issue.assignee_agent_id), String(bindings[0].id))
  assert.notEqual(String(bindings[0].id), String(source.id), 'Assignment persisted a resource ID')
  const issues = (await request(`/api/v1/cloud-projects/${projectId}/loop-items`)).items
  assert.equal(
    issues.filter(candidate => candidate.title === issue.title).length,
    1,
    'Recovering the create draft duplicated the Issue'
  )
}

async function assertWorkspaceAgentLabel(
  control,
  scoped,
  agent,
  { displayName, internalName, timeoutMs }
) {
  const row = scoped(`[data-testid="project-agent-row-${agent.team_id}"]`)
  await control.command('waitFor', row, { text: displayName, timeoutMs })
  const snapshot = JSON.parse(await control.command('snapshot', row))
  assert.ok(
    !snapshot.text.includes(internalName),
    `The Workspace Agent row rendered the internal Team name ${internalName}`
  )
}

async function waitForWorkspaceAgent(request, workspaceId, predicate, message, timeoutMs) {
  return waitForValue(
    async () => (await request(`/api/v1/workspaces/${workspaceId}/agents`)).items ?? [],
    agents => agents.find(predicate),
    message,
    timeoutMs
  )
}

/**
 * Creating an Agent only names the Team; the Workspace catalog must resolve the
 * user-facing label from the Team display name without touching its identity.
 */
export async function verifyWorkspaceAgentDisplayNames(
  control,
  request,
  { contentSelector, workspaceId, displayName, renamedDisplayName, modelName, timeoutMs }
) {
  const scoped = selector => `${contentSelector} ${selector}`
  await openWorkspaceAgentConfiguration(control, contentSelector, workspaceId)
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-workspace-participants-tab-agents"]')
  )
  await openProjectAgentCreator(
    control,
    scoped('[data-testid="project-agent-add"]'),
    timeoutMs,
    'wework-agent-resource-creator'
  )
  await control.command('fill', '[data-testid="wework-agent-display-name"]', {
    value: displayName,
  })
  await selectCloudAgentModel(control, request, modelName, timeoutMs)
  await control.command('clickWhenEnabled', '[data-testid="wework-agent-resource-create"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="wework-agent-resource-creator"]', {
    visible: false,
    timeoutMs,
  })

  const agent = await waitForWorkspaceAgent(
    request,
    workspaceId,
    candidate => candidate.name === displayName,
    'The Workspace Agent lost its display name after creation',
    timeoutMs
  )
  const team = await request(`/api/teams/${agent.team_id}`)
  assert.notEqual(
    team.name,
    displayName,
    'The Agent display name replaced the Team resource identity'
  )
  await assertWorkspaceAgentLabel(control, scoped, agent, {
    displayName,
    internalName: team.name,
    timeoutMs,
  })

  const workspaceCatalog = await request(
    `/api/v1/workspaces/${workspaceId}/agents?include_readiness=false`
  )
  const discovered = workspaceCatalog.items.find(candidate => candidate.team_id === agent.team_id)
  assert.ok(discovered, 'The lightweight Workspace catalog omitted its authorized Agent')
  assert.equal(discovered.status, 'unchecked', 'Workspace discovery performed execution preflight')
  assert.equal(discovered.name, displayName, 'Workspace discovery lost the Agent display name')

  const personal = (await request('/api/v1/resources?include_readiness=false')).agents?.find(
    candidate => candidate.team_id === agent.team_id
  )
  assert.ok(personal, 'The personal resource catalog is missing the Workspace Agent')
  assert.equal(personal.status, 'unchecked', 'Catalog discovery performed an execution preflight')
  assert.equal(
    personal.name,
    displayName,
    'The personal resource catalog exposed the internal Agent name'
  )

  // The picker merges personal resources with Workspace Agents, so it is the
  // user-facing proof that both catalogs resolve the same display name.
  await control.command('clickWhenEnabled', scoped('[data-testid="project-agent-add"]'), {
    timeoutMs,
  })
  // The picker renders in a portal outside the workbench tab content.
  const option = `[data-testid="project-agent-option-${agent.team_id}"]`
  const candidatesSelector = '[data-testid="project-agent-wegent-team"]'
  await control.command('waitFor', candidatesSelector, { timeoutMs })
  await control.command('scrollIntoView', option)
  assert.equal(
    await control.command('getAttribute', option, { value: 'aria-label' }),
    displayName,
    'The Agent picker exposed the internal Agent name'
  )
  const candidates = JSON.parse(await control.command('snapshot', candidatesSelector))
  assert.ok(!candidates.text.includes(team.name), 'The Agent picker listed the internal Team name')
  await control.command('click', '[data-testid="project-agent-dialog-close"]')
  await control.command('waitFor', '[data-testid="project-agent-dialog"]', {
    visible: false,
    timeoutMs,
  })

  // Leaving and re-entering the settings page re-reads the persisted Team.
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-workspace-nav-projects"]'),
    { timeoutMs }
  )
  await control.command(
    'waitFor',
    scoped('[data-testid="collaboration-workspace-project-create"]'),
    {
      timeoutMs,
    }
  )
  await openWorkspaceAgentConfiguration(control, contentSelector, workspaceId)
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-workspace-participants-tab-agents"]')
  )
  await assertWorkspaceAgentLabel(control, scoped, agent, {
    displayName,
    internalName: team.name,
    timeoutMs,
  })

  // Renaming through the real editor must follow the same read path.
  await control.command(
    'clickWhenEnabled',
    scoped(`[data-testid="project-agent-edit-${agent.team_id}"]`),
    { timeoutMs }
  )
  await control.command('waitFor', '[data-testid="wework-agent-resource-creator"]', {
    visible: true,
    timeoutMs,
  })
  // The editor resolves its saved routing before a rename can be submitted.
  await control.command(
    'waitFor',
    '[data-testid="wework-agent-model"][data-value]:not([data-value=""])',
    { timeoutMs }
  )
  await control.command('fill', '[data-testid="wework-agent-display-name"]', {
    value: renamedDisplayName,
  })
  await control.command('clickWhenEnabled', '[data-testid="wework-agent-resource-create"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="wework-agent-resource-creator"]', {
    visible: false,
    timeoutMs,
  })
  const renamed = await waitForWorkspaceAgent(
    request,
    workspaceId,
    candidate => candidate.team_id === agent.team_id && candidate.name === renamedDisplayName,
    'The Workspace Agent did not reload the renamed display name',
    timeoutMs
  )
  await assertWorkspaceAgentLabel(control, scoped, renamed, {
    displayName: renamedDisplayName,
    internalName: team.name,
    timeoutMs,
  })
  return { agent: renamed, team }
}
