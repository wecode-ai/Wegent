import { choosePersonalModel, verifyPersonalModel } from './agent-recipient-ui.mjs'
import { openIssueLinkedTasks } from './issue-linked-tasks.mjs'
import assert from 'node:assert/strict'
import { verifyProjectGrant } from './agent-project-grant.mjs'
import { verifyEveryone, verifyGroupCreation, verifyMarketAccess } from './agent-sharing-story.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { waitForAttribute } from './workspace-flows.mjs'

const testId = id => `[data-testid="${id}"]`
const addCollaborator = testId('independent-issue-add-collaborator')
const collaboratorMenu = testId('independent-issue-add-collaborator-menu')
const participantSearch = testId('independent-issue-search-people')

export async function openIssueCollaborators(control) {
  await control.command('scrollIntoView', addCollaborator, { visible: true })
  await control.command('clickWhenEnabled', addCollaborator, { visible: true })
  await control.command('waitFor', `${collaboratorMenu} ${participantSearch}`, { visible: true })
}

export async function closeIssueCollaborators(control) {
  await pressFocusedIssueKey(control, participantSearch, 'Escape')
  await control.command('waitFor', collaboratorMenu, { visible: false })
  await control.command('waitFor', `${addCollaborator}[aria-expanded="false"]`, { visible: true })
}

export async function verifyDelegationSettings(control, { fixed = false } = {}) {
  const runtime = testId('independent-issue-delegation-runtime')
  const device = testId(fixed ? 'issue-run-device-readonly' : 'issue-run-device')
  const model = testId('issue-run-model') + (fixed ? '[disabled]' : '')
  await control.command('waitFor', `${testId('independent-issue-options')}[aria-expanded="false"]`)
  await control.command('waitFor', `${runtime} ${device}`, { visible: true })
  await control.command('waitFor', `${runtime} ${model}`, { visible: true })
  const [title] = JSON.parse(
    await control.command('getElementMetrics', `input${testId('independent-issue-title')}`)
  )
  const [assignee] = JSON.parse(
    await control.command('getElementMetrics', testId('independent-issue-assignee'))
  )
  assert.ok(title.bottom < assignee.top, 'The Issue title must appear above the assignee')
}

async function verifyMaintainerAccess(control, agent, { click, wait, sharing }) {
  const {
    participant,
    participantToken,
    outsiderToken,
    request,
    capture,
    select,
    group,
    personal,
    device,
    shared,
  } = sharing
  const endpoint = `/api/v1/collaboration-agents/${agent.id}`
  const save = async () => {
    await click(control, 'agent-access-save')
    await wait(control, `${testId('agent-access-panel')} [role="status"]`, { visible: true })
    await capture('saved-grants')
  }
  await click(control, 'agent-studio-tab-access')
  await wait(control, testId('agent-access-owner'), { visible: true })
  await capture('permissions')
  await click(control, 'agent-access-add-maintainer')
  await wait(control, testId('agent-access-search'), { visible: true })
  await capture('add-maintainer')
  await control.command('fill', testId('agent-access-search'), { value: participant.user_name })
  const add = `agent-access-add-user-${participant.id}`
  const remove = `agent-access-remove-user-${participant.id}`
  await wait(control, testId(add), { visible: true })
  await capture('search-maintainer')
  await click(control, add)
  await wait(control, testId(remove), { visible: true })
  await capture('new-maintainer')
  await save()
  await verifyMarketAccess(agent, sharing, false, false)
  const user = 'user-' + participant.id
  const field = 'agent-access-device_id-' + user
  await select(field, device, 'assign-device')
  await click(control, 'agent-access-cancel')
  await wait(control, testId(field) + '[data-value=""]', { visible: true })
  await capture('cancel-offer')
  await verifyMarketAccess(agent, sharing, false, false)
  await select(field, device, 'save-device')
  await save()
  await verifyMarketAccess(agent, sharing, true, false)
  const model = 'agent-access-model_id-' + user
  await select(model, personal, 'save-model')
  await save()
  await verifyMarketAccess(agent, sharing, true, true)
  await click(control, 'wework-agent-resource-creator-close')
  await wait(control, testId('collaboration-agent-profile'), { visible: true })
  await capture('after-close')
  await click(control, 'collaboration-agent-profile-manage-' + agent.id)
  await wait(control, testId('wework-agent-display-name'), { visible: true })
  await capture('reopen-agent')
  await click(control, 'agent-studio-tab-access')
  await wait(control, testId(field) + `[data-value="${device}"]`, { visible: true })
  await wait(control, testId(model) + `[data-value="${personal}"]`, { visible: true })
  await capture('persisted-offers')
  const previousSize = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 500, height: 700 }),
  })
  try {
    await control.command('scrollIntoView', testId(model))
    await capture('offers-narrow')
    const [panel] = JSON.parse(
      await control.command('getElementMetrics', testId('agent-access-panel'))
    )
    assert.ok(panel.scrollWidth <= panel.clientWidth + 1, 'Grant controls must fit a narrow editor')
    for (const id of [field, model]) {
      const [rect] = JSON.parse(await control.command('getElementMetrics', testId(id)))
      assert.ok(
        rect.left >= panel.left - 1 && rect.right <= panel.right + 1,
        'Offer must fit the grant row: ' + id
      )
    }
  } finally {
    await control.command('setMainWindowSize', 'body', { value: previousSize })
  }
  await capture('offers-restored')
  const direct = { entity_type: 'user', entity_id: String(participant.id), role: 'Maintainer' }
  const invalid = {
    changes: [
      { ...direct, device_id: null },
      {
        entity_type: 'namespace',
        entity_id: String(group.id),
        role: 'Developer',
        model_id: shared,
      },
    ],
  }
  await request(endpoint + '/access', 'PATCH', invalid, undefined, 404)
  await verifyMarketAccess(agent, sharing, true, true)
  assert.equal(
    (await request(endpoint + '/access')).items.length,
    1,
    'A rejected batch must not add its other recipient'
  )
  await request(endpoint + '/resource-options', 'GET', undefined, participantToken, 404)
  await request(
    endpoint + '/access',
    'PATCH',
    { changes: [{ ...direct, model_id: personal }] },
    participantToken,
    404
  )
  await select(field, '', 'revoke-device')
  await save()
  await verifyMarketAccess(agent, sharing, false, true)
  const profile = await request(`${endpoint}/profile`, 'GET', undefined, participantToken)
  assert.equal(profile.display_name, agent.name)
  assert.deepEqual(Object.keys(profile).sort(), [
    'category',
    'description',
    'display_name',
    'instructions',
    'version',
  ])
  await request(`${endpoint}/access`, 'GET', undefined, participantToken, 404)
  await request(`${endpoint}/profile`, 'GET', undefined, outsiderToken, 404)
  await click(control, remove)
  await capture('revoke-user')
  await save()
  await request(`${endpoint}/profile`, 'GET', undefined, participantToken, 404)

  await verifyEveryone(control, agent, sharing, { click, wait, save })

  // A real Wegent group must confer the role independently of the removed personal grant.
  await click(control, 'agent-access-add-maintainer')
  await wait(control, testId('agent-access-search'), { visible: true })
  await capture('open-group-picker')
  await click(control, 'agent-access-kind-namespace')
  await capture('groups')
  await control.command('fill', testId('agent-access-search'), { value: group.name })
  const key = `namespace-${group.id}`
  await wait(control, testId(`agent-access-add-${key}`), { text: group.name, visible: true })
  await capture('find-group')
  await click(control, `agent-access-add-${key}`)
  await wait(control, testId('agent-access-device_id-' + key), { visible: true })
  await capture('add-group')
  await select('agent-access-device_id-' + key, device, 'group-device')
  await save()
  await verifyMarketAccess(agent, sharing, true, false)
  assert.deepEqual(
    await request(`${endpoint}/profile`, 'GET', undefined, participantToken),
    profile
  )
  await request(`${endpoint}/profile`, 'GET', undefined, outsiderToken, 404)
  await click(control, 'agent-access-add-maintainer')
  await wait(control, testId('agent-access-search'), { visible: true })
  await capture('add-direct-alongside-group')
  await control.command('fill', testId('agent-access-search'), { value: participant.user_name })
  await wait(control, testId(add), { visible: true })
  await capture('find-direct-alongside-group')
  await click(control, add)
  await wait(control, testId(model), { visible: true })
  await capture('two-recipients')
  await select(model, personal, 'direct-model')
  await save()
  await verifyMarketAccess(agent, sharing, true, true)
  await request(
    '/api/groups/' + group.name + '/members/' + participant.id,
    'DELETE',
    undefined,
    undefined,
    204
  )
  await verifyMarketAccess(agent, sharing, false, true)
  await click(control, remove)
  await capture('remove-direct')
  await save()
  await request(endpoint + '/profile', 'GET', undefined, participantToken, 404)
  await request(
    '/api/groups/' + group.name + '/members',
    'POST',
    { user_id: participant.id, role: 'Developer' },
    undefined,
    201
  )
  await verifyMarketAccess(agent, sharing, true, false)
  await click(control, `agent-access-remove-${key}`)
  await capture('remove-group')
  await save()
  await request(`${endpoint}/profile`, 'GET', undefined, participantToken, 404)
}

async function verifyAgentManagementPages(control, agent, { click, wait, sharing }) {
  const search = testId('collaboration-agents-search')
  const page = `main section${testId('wework-agent-resource-creator')}`
  const { capture } = sharing
  const openEditor = async trigger => {
    await wait(control, testId(trigger), { visible: true })
    await click(control, trigger)
    await wait(control, `${page} ${testId('agent-studio-tab-basics')}[aria-selected="true"]`, {
      visible: true,
    })
    await wait(control, `${page} ${testId('wework-agent-display-name')}`, { visible: true })
    await wait(control, `${page} ${testId('wework-agent-resource-create')}`, { visible: true })
    assert.equal(
      Number(
        await control.command('getElementCount', testId('wework-agent-resource-creator-backdrop'))
      ),
      0
    )
  }
  const discovery = testId('collaboration-agents-panel-all')
  const section = discovery + ' [data-testid^="collaboration-agents-section-"]'
  await wait(control, section + ' h2', { visible: true })
  await wait(control, section + ' [data-testid^="collaboration-agents-row-"]', { visible: true })
  const cards = async (scope = discovery) =>
    JSON.parse(await control.command('getTestIdOrder', scope)).filter(id =>
      id.startsWith('collaboration-agents-row-')
    )
  const allCards = await cards()
  const supplied = 'collaboration-agents-row-' + sharing.modelOnlyAgent
  await capture('market')
  // A visitor can expand a category, find a lower-ranked cloud Agent, then return.
  const other = testId('collaboration-agents-section-other')
  const preview = await cards(other)
  assert.equal(preview.length, 4)
  assert.ok(!preview.includes(supplied))
  await click(control, 'collaboration-agents-more-other')
  await wait(control, other + ' ' + testId(supplied), { visible: true, timeoutMs: 5000 })
  const expanded = await cards(other)
  assert.ok(expanded.includes(supplied))
  assert.deepEqual(expanded.slice(0, 4), preview)
  const catalog = await sharing.request('/api/v1/resources?catalog=agents&include_activity=true')
  const cloud = new Map(catalog.agents.map(row => ['collaboration-agents-row-' + row.team_id, row]))
  const activity = expanded.map(id => cloud.get(id)?.completed_tasks_30d)
  assert.ok(activity.every(Number.isInteger), 'Only authorized cloud Agents have market counts')
  assert.deepEqual(
    activity,
    [...activity].sort((a, b) => b - a)
  )
  await click(control, 'collaboration-agents-category-all')
  await wait(control, testId('collaboration-agents-more-other'), { visible: true, timeoutMs: 5000 })
  assert.deepEqual(await cards(), allCards)
  for (const [key, pressed] of [
    ['device', true],
    ['model', true],
    ['device', false],
    ['model', false],
  ]) {
    const id = 'collaboration-agents-filter-' + key
    await click(control, id)
    await wait(control, testId(id) + `[aria-pressed="${pressed}"]`, { visible: true })
    const filtered = await cards()
    if (key === 'device' && pressed) {
      assert.ok(filtered.includes('collaboration-agents-row-' + sharing.deviceOnlyAgent))
      assert.ok(!filtered.includes(supplied))
      assert.deepEqual(
        filtered,
        expanded.filter(id => cloud.get(id).has_fixed_device)
      )
    } else if (key === 'model' && pressed) assert.deepEqual(filtered, [])
    else if (key === 'device') assert.deepEqual(filtered, [supplied])
    else assert.deepEqual(filtered, allCards)
    await capture('toggle-' + key)
  }
  await openEditor('collaboration-agents-create')
  await capture('new-agent')
  await click(control, 'agent-studio-tab-team')
  await wait(control, `${page} ${testId('agent-team-panel')}`, { visible: true })
  await capture('collaborators')
  await click(control, 'agent-studio-tab-basics')
  await wait(control, testId('wework-agent-display-name'), { visible: true })
  await capture('basics')
  await verifyGroupCreation(control, { click, wait, sharing })
  await click(control, 'wework-agent-resource-creator-close')
  await wait(control, search, { visible: true })
  await capture('back-to-market')
  await control.command('fill', search, { value: agent.name })
  await wait(control, testId(`collaboration-agents-profile-${agent.id}`), { visible: true })
  const card = testId(`collaboration-agents-row-${agent.id}`)
  assert.equal(
    Number(await control.command('getElementCount', `${card} button`)),
    1,
    'A discovery card must offer a single action to open its profile'
  )
  await capture('search-agent')
  await click(control, `collaboration-agents-profile-${agent.id}`)
  await wait(control, testId('collaboration-agent-profile'), { visible: true })
  await capture('profile')
  await openEditor(`collaboration-agent-profile-manage-${agent.id}`)
  await capture('manage-agent')
  await verifyMaintainerAccess(control, agent, { click, wait, sharing })
  await click(control, 'wework-agent-resource-creator-close')
  await wait(control, testId('collaboration-agent-profile'), { visible: true, text: agent.name })
  await capture('after-edit')
  await click(control, 'collaboration-agent-profile-back')
  await wait(control, search, { visible: true })
  assert.equal(await control.command('getValue', search), agent.name)
  await capture('return-to-results')
}

/** Return from both Agent pages and delegate from the original search result. */
export async function verifyCatalogDelegation(
  control,
  { agent, project, click, navigate, sidebar, wait, sharing }
) {
  await navigate(control, 'collaboration-primary-projects')
  await wait(control, testId(`collaboration-projects-board-${project.id}`))
  assert.equal(
    Number(await control.command('getElementCount', sidebar('collaboration-management-toggle'))),
    0
  )
  await wait(
    control,
    `${sidebar('collaboration-primary-home')}:not([aria-current]):not([aria-expanded])`
  )
  await wait(control, testId('personal-home-scope-assigned'), { visible: false })
  await sharing.capture('projects')
  // Catalog creation always uses the cloud editor, even after visiting a project.
  await click(control, `collaboration-projects-board-${project.id}`)
  await wait(control, testId('cloud-project-header-title'), { text: project.name })
  await sharing.capture('project')
  await navigate(control, 'collaboration-primary-agents')
  await verifyAgentManagementPages(control, agent, { click, wait, sharing })
  await wait(control, testId(`collaboration-agents-profile-${agent.id}`), { visible: true })
  await click(control, `collaboration-agents-profile-${agent.id}`)
  await wait(control, testId(`collaboration-agent-profile-invite-${agent.id}`), { visible: true })
  await sharing.capture('invite-actions')
  await click(control, `collaboration-agent-profile-invite-${agent.id}`)
  await wait(control, testId('agent-invite-project'))
  await sharing.capture('invite-project')
  await click(control, 'agent-invite-cancel')
  await wait(control, testId('agent-invite-dialog'), { visible: false })
  await sharing.capture('cancel-project-invitation')
  await verifyProjectGrant(control, { agent, project, sharing, click, wait })
  await click(control, `collaboration-agent-profile-delegate-${agent.id}`)
  await verifyDelegationSettings(control)
  await sharing.capture('delegate-issue')
  await click(control, 'independent-issue-close')
  await wait(control, testId('independent-issue-dialog'), { visible: false })
  await sharing.capture('close-delegation')
}

async function verifyPersonalOverride(
  control,
  agent,
  { navigate, wait, click, owner, capture, request }
) {
  // The same Agent is configurable when delegated directly, before it leads the group.
  await navigate(control, 'collaboration-primary-agents')
  const search = testId('collaboration-agents-search')
  await wait(control, search, { visible: true })
  await control.command('fill', search, { value: agent.name })
  await wait(control, testId(`collaboration-agents-profile-${agent.id}`), { visible: true })
  await click(control, `collaboration-agents-profile-${agent.id}`)
  await wait(control, testId(`collaboration-agent-profile-delegate-${agent.id}`), { visible: true })
  await click(control, `collaboration-agent-profile-delegate-${agent.id}`)
  await verifyDelegationSettings(control)
  const device = testId('issue-run-device')
  const cloud = 'Wework E2E Cloud Device'
  await wait(control, device + ':enabled', { visible: true })
  await click(control, 'issue-run-device')
  await control.command('clickElementWithText', '[role="listbox"] [role="option"]', {
    text: cloud,
    visible: true,
    timeoutMs: 5000,
  })
  await wait(control, device, { visible: true, text: cloud })
  const personalModel = await choosePersonalModel(control, { click, wait, capture }, owner, 'owner')
  await control.command('fill', testId('independent-issue-title'), {
    value: 'Override online Agent defaults',
  })
  await click(control, 'independent-issue-save')
  await wait(control, testId('independent-issue-actions'), { visible: true })
  // Read from the server before the composer can reuse the dialog draft.
  const { items } = await request('/api/v1/personal-issues?scope=created')
  const saved = items.find(item => item.title === 'Override online Agent defaults')
  assert.ok(saved?.id)
  const { binding } = await request(
    '/api/v1/personal-issues/' + saved.id + '/agents/' + agent.id + '/binding'
  )
  assert.ok(binding.executionDeviceId)
  assert.equal(binding.model.cloud_model.name, personalModel.name)
  assert.equal(binding.personalModel, true)
  await openIssueLinkedTasks(control, target => testId('independent-issue-dialog') + ' ' + target)
  await click(control, 'cloud-todo-create-task')
  await verifyPersonalModel(control, { click, wait }, personalModel)
  await click(control, 'ai-chat-modal-close')
  await wait(control, testId('ai-chat-modal'), { visible: false })
  await click(control, 'independent-issue-close')
  await wait(control, testId('independent-issue-dialog'), { visible: false })
}

/** Delegate to a group after its leader has changed from selectable to fixed routing. */
export async function verifyAgentLedIssue(control, agent, project, device, actions) {
  const { request, navigate, click, wait } = actions
  const catalog = await request(`/api/v1/resources/execution-environments?project_id=${project.id}`)
  const runner = catalog.find(item => item.id === String(device.id))
  const model = runner?.models.find(entry => entry.runtime === 'codex')
  assert.ok(model, 'The connected device must advertise a Codex model for the group leader')
  await request(`/api/bots/${agent.bots[0].bot_id}`, 'PUT', {
    execution_policy: { mode: 'fixed', environment_id: runner.id },
    model_policy: {
      mode: 'fixed',
      model: { runtime: model.runtime, provider: model.provider, model_id: model.model_id },
    },
  })

  await verifyPersonalOverride(control, agent, actions)
  const workspace = `/api/v1/workspaces/${project.workspace_id}`
  await request(`${workspace}/agents`, 'POST', { team_id: agent.id }, undefined, 201)
  const leader = { kind: 'agent', id: String(agent.id), name: agent.name }
  const group = await request(
    `${workspace}/collaboration-groups`,
    'POST',
    {
      name: 'Issue group with fixed routing',
      leader,
      members: [leader],
    },
    undefined,
    201
  )

  await navigate(control, 'collaboration-primary-create-issue')
  await control.command('fill', testId('independent-issue-title'), { value: group.name })
  await openIssueCollaborators(control)
  await click(control, 'issue-participant-tab-agent')
  await wait(control, testId(`issue-participant-invite-group:${group.id}`))
  await control.command('waitFor', testId(`issue-participant-invite-group:${group.id}`), {
    text: agent.name,
  })
  assert.equal(
    Number(
      await control.command('getElementCount', testId(`issue-participant-invite-agent:${agent.id}`))
    ),
    0
  )
  await click(control, `issue-participant-invite-group:${group.id}`)
  await click(control, `issue-participant-assignee-group:${group.id}`)
  await verifyDelegationSettings(control, { fixed: true })
  await wait(control, testId('independent-issue-delegation-crew'), { text: agent.name })
  await click(control, 'independent-issue-save')
  await wait(control, testId('independent-issue-actions'))
  const issue = (await request('/api/v1/personal-issues?scope=created')).items.find(
    item => item.title === group.name
  )
  assert.deepEqual(issue.metadata.assignee_resource, { kind: 'group', id: Number(group.id) })
  const processing = await request(
    `/api/v1/personal-issues/${issue.id}/resources/group/${group.id}`
  )
  assert.equal(processing.team_id, agent.id)
  await click(control, 'independent-issue-close')
}

export async function verifyIssueCreationColumns(control) {
  const metric = async id => JSON.parse(await control.command('getElementMetrics', testId(id)))[0]
  const people = await metric('independent-issue-search-people')
  const title = await metric('independent-issue-title')
  const todo = await metric('independent-issue-description')
  assert.ok(
    people.right < todo.left && title.bottom < todo.top,
    'A wide creation dialog must show participants beside the issue content'
  )
}

/** The standalone form keeps its entire writing area available until a picker opens. */
export async function verifyNewIssueLayout(control) {
  await control.command('waitFor', `${addCollaborator}[aria-expanded="false"]`, { visible: true })
  await control.command('waitFor', testId('issue-project-loading'), { visible: false })
  const picker = `${testId('issue-participants')}, ${participantSearch}`
  assert.equal(
    Number(await control.command('getElementCount', picker)),
    0,
    'The participant picker must stay unmounted until requested'
  )
  const fields = [
    'title',
    'assignee',
    'project',
    'description',
    'add-collaborator',
    'editor-actions',
  ]
  const ids = fields.map(name => `independent-issue-${name}`)
  const rows = JSON.parse(
    await control.command('getElementMetrics', ids.map(testId).join(', '), { value: 'includeText' })
  )
  const [title, assignee, project, description, add, footer] = ids.map(id => {
    const row = rows.find(item => item.testId === id)
    assert.ok(row?.hitTestVisible, `The new Issue form must expose ${id}`)
    return row
  })
  assert.ok(
    title.bottom < Math.min(assignee.top, project.top) &&
      assignee.right <= project.left &&
      Math.max(assignee.top, project.top) < Math.min(assignee.bottom, project.bottom) &&
      Math.max(assignee.bottom, project.bottom) < description.top,
    'Assignee and project must share a row between the title and description'
  )
  assert.ok(
    Math.abs(description.left - footer.left) <= 1 &&
      Math.abs(description.right - footer.right) <= 1,
    'The description must span the full width of the footer'
  )
  assert.ok(
    description.bottom <= add.top &&
      add.bottom <= footer.top &&
      footer.top - add.bottom <= add.height,
    'The collaborator action must sit directly between the description and footer'
  )
  const fontSize = async row =>
    Number.parseFloat(
      await control.command('getComputedStyleValue', testId(row.testId), { value: 'font-size' })
    )
  assert.ok(
    (await fontSize(title)) > Math.max(await fontSize(assignee), await fontSize(project)),
    'The editable title must be more prominent than the assignee and project controls'
  )
}

async function setIssueTestLanguage(control, language) {
  await control.command('clickWhenEnabled', testId('settings-button'))
  await control.command('clickWhenEnabled', testId('settings-menu-button'))
  await control.command('clickWhenEnabled', testId('settings-nav-general'))
  await control.command('clickWhenEnabled', testId(`general-language-${language}-button`))
  await waitForAttribute(control, 'html', 'lang', language)
  await control.command('clickWhenEnabled', testId('settings-back-button'))
  await control.command('clickWhenEnabled', testId('workspace-tab-select-fixed-board'))
}

/** Selected projects and their permission context must reflow with longer English labels. */
export async function verifyEnglishLinkedIssueLayout(
  control,
  { project, reopen, captureScreenshot }
) {
  await setIssueTestLanguage(control, 'en')
  await reopen()
  await waitForAttribute(
    control,
    testId('independent-issue-project'),
    'aria-label',
    'Project association'
  )
  await control.command('fill', testId('independent-issue-title'), {
    value: 'Unsubmitted English reflow regression',
  })
  await chooseIssueProperty(control, 'independent-issue-project', String(project.id), project.name)
  const previousSize = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 390, height: 568 }),
  })
  try {
    await control.command('scrollIntoView', testId('independent-issue-project'))
    await captureScreenshot(control, 'new-issue-english-linked-narrow.png')
    const metric = async selector =>
      JSON.parse(await control.command('getElementMetrics', selector))[0]
    const scroll = await metric(testId('independent-issue-editor-scroll'))
    const assignee = await metric(testId('independent-issue-assignee'))
    const projectTrigger = await metric(testId('independent-issue-project'))
    const todo = await metric(testId('independent-issue-description'))
    const add = await metric(addCollaborator)
    assert.ok(
      Math.max(assignee.bottom, projectTrigger.bottom) <= todo.top && todo.bottom <= add.top,
      'Narrow Issue metadata must precede the description and collaborator action'
    )
    assert.equal(
      await control.command('getText', testId('issue-project-selected-name')),
      project.name
    )
    const picker = await control.command('getText', testId('independent-issue-project'))
    assert.ok(!picker.includes(project.project_key), 'Hide the project key in the closed picker')
    assert.equal(
      await control.command('getText', testId('issue-project-scope')),
      'Follows project access rules'
    )
    const scope = await metric(testId('issue-project-scope'))
    assert.ok(
      scope.scrollWidth <= scope.clientWidth + 1 &&
        scope.visibleIntersection?.width >= scope.width - 1 &&
        scope.visibleIntersection?.height >= scope.height - 1,
      'The short permission text must remain fully readable in the closed narrow-window picker'
    )
    assert.ok(
      scroll.scrollWidth <= scroll.clientWidth + 1,
      'A linked English Issue must not introduce horizontal scrolling'
    )
    const arrow = await metric(`${testId('independent-issue-project')} > svg`)
    for (const row of [projectTrigger, scope, arrow, assignee, todo, add]) {
      assert.ok(
        row.left >= scroll.left - 1 && row.right <= scroll.right + 1,
        'Project selection, its arrow, permission copy and participants must stay inside the editor'
      )
    }
    const actions = await metric(testId('independent-issue-editor-actions'))
    assert.ok(
      actions.top >= 0 && actions.bottom <= actions.viewportHeight,
      'The English narrow-window footer must remain reachable'
    )
    await openIssueCollaborators(control)
    const menu = await metric(collaboratorMenu)
    const people = await metric(testId('issue-participants'))
    const search = await metric(participantSearch)
    assert.ok(
      menu.left >= 0 &&
        menu.right <= menu.viewportWidth &&
        menu.top >= 0 &&
        menu.bottom <= menu.viewportHeight &&
        people.left >= menu.left &&
        people.right <= menu.right &&
        people.scrollWidth <= people.clientWidth + 1 &&
        search.hitTestVisible,
      'The narrow collaborator picker must fit the window and keep its search field reachable'
    )
    await closeIssueCollaborators(control)
    await control.command('clickWhenEnabled', testId('independent-issue-editor-cancel'))
    await control.command('clickWhenEnabled', testId('independent-issue-discard-confirm'))
    await control.command('waitFor', testId('independent-issue-dialog'), { visible: false })
  } finally {
    await control.command('setMainWindowSize', 'body', { value: previousSize })
  }
  await setIssueTestLanguage(control, 'zh-CN')
}

/** Send a real Electron key event to the Issue control without switching app focus. */
export async function pressFocusedIssueKey(control, selector, key) {
  await control.command('focus', selector)
  await control.command('pressWindowKey', selector, { key })
}

/** Exercise the shared searchable property picker with real keyboard input. */
export async function chooseIssueProperty(control, id, value, query = '') {
  await control.command('clickWhenEnabled', testId(id))
  const search = testId(`${id}-search`)
  await control.command('waitFor', search, { visible: true })
  assert.equal(await control.command('getActiveElementTestId', 'body'), `${id}-search`)
  await control.command('fill', search, { value: query })
  const optionId = `${id}-option-${value || 'empty'}`
  await control.command('waitFor', testId(optionId), { visible: true })
  await pressFocusedIssueKey(control, search, 'ArrowDown')
  const option = testId(optionId)
  const activeDescendant = await control.command('getAttribute', search, {
    value: 'aria-activedescendant',
  })
  const optionDomId = await control.command('getAttribute', option, { value: 'id' })
  assert.ok(activeDescendant, 'ArrowDown must highlight a real option')
  assert.equal(activeDescendant, optionDomId, 'ArrowDown must highlight the requested option')
  assert.equal(await control.command('getAttribute', option, { value: 'data-active' }), 'true')
  await pressFocusedIssueKey(control, search, 'Enter')
  await control.command('waitFor', testId(`${id}-menu`), { visible: false })
  assert.equal(await control.command('getAttribute', testId(id), { value: 'data-value' }), value)
  await control.command('waitFor', `${testId(id)}:focus`, { visible: true })
}

/** Resolve a real optimistic-lock conflict without overwriting a concurrent edit. */
export async function verifyIssueConflictRecovery(control, { request, reopen, captureScreenshot }) {
  const title = `Version conflict recovery ${process.pid}`
  await reopen()
  await control.command('fill', testId('independent-issue-title'), { value: title })
  await control.command('clickWhenEnabled', testId('independent-issue-save'))
  await control.command('waitFor', testId('independent-issue-actions'), { visible: true })
  const row = (await request('/api/v1/personal-issues?scope=created')).items.find(
    item => item.title === title
  )
  assert.ok(row)
  await control.command('clickWhenEnabled', testId('independent-issue-actions'))
  await control.command('clickWhenEnabled', testId('independent-issue-edit'))
  await control.command('fill', testId('independent-issue-description'), {
    value: 'Local unsaved draft',
  })
  const concurrent = await request(`/api/v1/personal-issues/${row.id}`, 'PATCH', {
    title,
    description: 'Concurrent server edit',
    assignee_id: row.assignee_id,
    version: row.version,
  })
  await control.command('clickWhenEnabled', testId('independent-issue-save'))
  await control.command('waitFor', testId('independent-issue-reload'), { visible: true })
  assert.equal(
    (await request(`/api/v1/personal-issues/${row.id}`)).description,
    'Concurrent server edit'
  )
  await captureScreenshot(control, 'new-issue-version-conflict.png')
  await control.command('clickWhenEnabled', testId('independent-issue-reload'))
  await control.command('waitFor', testId('independent-issue-discard-dialog'), { visible: true })
  await captureScreenshot(control, 'new-issue-version-conflict-reload-confirm.png')
  await control.command(
    'clickWhenEnabled',
    testId('independent-issue-discard-confirm-cancel-button')
  )
  assert.equal(
    await control.command('getValue', testId('independent-issue-description')),
    'Local unsaved draft'
  )
  await control.command('clickWhenEnabled', testId('independent-issue-reload'))
  await control.command('clickWhenEnabled', testId('independent-issue-discard-confirm'))
  await control.command('waitFor', testId('independent-issue-actions'), { visible: true })
  await control.command('clickWhenEnabled', testId('independent-issue-actions'))
  await control.command('clickWhenEnabled', testId('independent-issue-edit'))
  assert.equal(
    await control.command('getValue', testId('independent-issue-description')),
    'Concurrent server edit'
  )
  await control.command('fill', testId('independent-issue-description'), {
    value: 'Explicitly revised after reload',
  })
  await control.command('clickWhenEnabled', testId('independent-issue-save'))
  await control.command('waitFor', testId('independent-issue-actions'), { visible: true })
  const resolved = await request(`/api/v1/personal-issues/${row.id}`)
  assert.equal(resolved.description, 'Explicitly revised after reload')
  assert.ok(resolved.version > concurrent.version)
  assert.deepEqual(
    (await request('/api/v1/personal-issues?scope=created')).items
      .filter(item => item.title === title)
      .map(item => item.id),
    [row.id]
  )
  await control.command('clickWhenEnabled', testId('independent-issue-close'))
  await control.command('waitFor', testId('independent-issue-dialog'), { visible: false })
}

/** The asynchronously loaded device selector uses the larger side of a narrow window. */
export async function verifyIssueDeviceLayout(control, deviceId) {
  const trigger = testId('issue-environment-picker-trigger')
  const picker = testId('issue-environment-picker')
  const prefix = 'collaboration-project-execution-environment'
  await pressFocusedIssueKey(control, picker, 'Escape')
  await control.command('waitFor', picker, { visible: false })
  const previousSize = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 390, height: 844 }),
  })
  try {
    await control.command('scrollIntoView', trigger)
    await control.command('clickWhenEnabled', trigger)
    await control.command('waitFor', testId(`${prefix}-${deviceId}`), { visible: true })
    await control.command('waitFor', testId(`${prefix}-picker`), { visible: true })
    await control.command('waitFor', testId(`${prefix}-picker-loading`), { visible: false })
    const metrics = async selector =>
      JSON.parse(await control.command('getElementMetrics', selector))
    const [anchor] = await metrics(trigger)
    const [panel] = await metrics(picker)
    const available = Math.max(anchor.top - 14, panel.viewportHeight - anchor.bottom - 14)
    assert.ok(
      panel.height >= Math.min(panel.scrollHeight, available) - 2,
      'Loaded devices must use the available side instead of a cramped loading popup'
    )
    assert.ok(
      panel.top >= 7 && panel.bottom <= panel.viewportHeight - 7,
      'Device selection must remain inside the narrow window'
    )
    const more = testId(`${prefix}-actions-toggle-${deviceId}`)
    await control.command('scrollIntoView', more)
    await control.command('clickWhenEnabled', more)
    const preparation = testId(`${prefix}-initialize-${deviceId}`)
    await control.command('scrollIntoView', preparation)
    const [action] = await metrics(preparation)
    assert.ok(
      action.visibleIntersection?.width >= action.width - 1 &&
        action.scrollWidth <= action.clientWidth,
      'The complete project preparation action must fit inside the narrow device panel'
    )
    const controls = (
      await metrics(`${picker} button, ${picker} select, ${picker} summary`)
    ).filter(control => control.height > 0)
    assert.ok(controls.length > 0)
    for (const control of controls) {
      assert.ok(
        control.height >= 44 && control.width >= 44,
        'Every visible device action must have a 44px touch target'
      )
    }
    await pressFocusedIssueKey(control, preparation, 'Escape')
    await control.command('waitFor', preparation, { visible: false })
    await control.command('waitFor', picker, { visible: true })
    await pressFocusedIssueKey(control, picker, 'Escape')
    await control.command('waitFor', picker, { visible: false })
  } finally {
    await control.command('setMainWindowSize', 'body', { value: previousSize })
  }
  await control.command('scrollIntoView', trigger)
  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', picker, { visible: true })
}

/** Recover an unsaved draft after the selected project is archived elsewhere. */
export async function verifyIssueAssociationRecovery(control, { request, reopen }) {
  const title = `Association recovery ${process.pid}`
  const project = await request(
    '/api/v1/cloud-projects',
    'POST',
    {
      name: title,
      task_provider: 'local',
      visibility: 'private',
    },
    undefined,
    201
  )
  await reopen()
  await control.command('fill', testId('independent-issue-title'), { value: title })
  await chooseIssueProperty(control, 'independent-issue-project', String(project.id), title)
  await request(
    `/api/v1/cloud-projects/${project.id}?version=${project.version}`,
    'DELETE',
    undefined,
    undefined,
    204
  )
  await control.command('clickWhenEnabled', testId('independent-issue-save'))
  await control.command('waitFor', `${testId('independent-issue-dialog')} [role="alert"]`, {
    visible: true,
  })
  const saved = (await request('/api/v1/personal-issues?scope=created')).items.filter(
    row => row.title === title
  )
  assert.equal(saved.length, 0, 'A failed project creation must roll back the Issue')
  const projectPicker = testId('independent-issue-project')
  await control.command('clickWhenEnabled', projectPicker)
  await control.command('clickWhenEnabled', testId('independent-issue-project-option-empty'))
  assert.equal(await control.command('getAttribute', projectPicker, { value: 'data-value' }), '')
  await control.command('fill', testId('independent-issue-title'), { value: `${title} recovered` })
  await control.command('clickWhenEnabled', testId('independent-issue-save'))
  await control.command('waitFor', testId('independent-issue-actions'), { visible: true })
  const remaining = (await request('/api/v1/personal-issues?scope=created')).items.filter(row =>
    row.title.startsWith(title)
  )
  assert.deepEqual(
    remaining.map(row => row.title),
    [`${title} recovered`],
    'Retrying the retained draft must create exactly one Issue'
  )
  await control.command('clickWhenEnabled', testId('independent-issue-close'))
  await control.command('waitFor', testId('independent-issue-dialog'), { visible: false })
  await reopen()
}

/** Verify draft safety and bounded layout without creating an Issue. */
export async function verifyIndependentIssueDraft(
  control,
  { request, reopen, opener, captureScreenshot }
) {
  const before = await request('/api/v1/personal-issues?scope=created')
  const previousSize = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 1100, height: 700 }),
  })
  const title = 'Unsaved Issue keyboard regression'
  const description = 'Keep the draft until an explicit discard.'
  const metrics = async id => JSON.parse(await control.command('getElementMetrics', testId(id)))[0]
  try {
    await control.command('clickWhenEnabled', testId('independent-issue-editor-cancel'))
    await control.command('waitFor', testId('independent-issue-dialog'), { visible: false })
    await reopen()
    await control.command('waitFor', testId('independent-issue-title'), { visible: true })
    await control.command('fill', testId('independent-issue-title'), { value: title })
    await control.command('fill', testId('independent-issue-description'), { value: description })
    await control.command('waitFor', `${testId('independent-issue-save')}:not(:disabled)`)
    await control.command('waitFor', testId('issue-project-loading'), { visible: false })
    const initial = await metrics('independent-issue-editor-actions')
    assert.ok(
      initial.top >= 0 && initial.bottom <= initial.viewportHeight,
      'Actions must remain inside a short viewport'
    )
    await openIssueCollaborators(control)
    await control.command('fill', participantSearch, { value: 'draft search' })
    const expanded = await metrics('independent-issue-editor-actions')
    assert.ok(
      Math.abs(expanded.top - initial.top) <= 1,
      'Participant selection must not move the footer'
    )
    await pressFocusedIssueKey(control, participantSearch, 'Enter')
    const submitted = JSON.parse(
      await control.command('sampleElementPresence', testId('independent-issue-actions'), {
        value: '300',
      })
    )
    assert.equal(submitted.observed, false, 'Search Enter must not create an Issue')
    await closeIssueCollaborators(control)
    await until(
      () => control.command('getActiveElementTestId', 'body'),
      activeId => activeId === 'independent-issue-add-collaborator',
      'The first Escape must close only participant search and restore its trigger',
      5_000
    )
    assert.equal(await control.command('getValue', testId('independent-issue-title')), title)
    await control.command('pressWindowKey', addCollaborator, { key: 'Escape' })
    await control.command('waitFor', testId('independent-issue-discard-dialog'), { visible: true })
    await control.command(
      'clickWhenEnabled',
      testId('independent-issue-discard-confirm-cancel-button')
    )
    await control.command('waitFor', testId('independent-issue-title'), { visible: true })
    assert.equal(await control.command('getValue', testId('independent-issue-title')), title)
    assert.equal(
      await control.command('getValue', testId('independent-issue-description')),
      description
    )
    const save = await metrics('independent-issue-save')
    assert.equal(
      save.hitTestVisible,
      true,
      'Create must remain reachable after returning to the draft'
    )
    await captureScreenshot(control, 'new-issue-protected-draft-short-window.png')
    await control.command('clickWhenEnabled', testId('independent-issue-editor-cancel'))
    await control.command('waitFor', testId('independent-issue-discard-dialog'), { visible: true })
    await control.command('clickWhenEnabled', testId('independent-issue-discard-confirm'))
    await control.command('waitFor', testId('independent-issue-dialog'), { visible: false })
    // The document can restore its active element while the native window is in the background.
    await until(
      () => control.command('getActiveElementTestId', 'body'),
      activeId => activeId === 'collaboration-primary-create-issue',
      `Discarding the draft must return keyboard focus to ${opener}`,
      5_000
    )
    const after = await request('/api/v1/personal-issues?scope=created')
    assert.deepEqual(
      after.items.map(row => row.id),
      before.items.map(row => row.id),
      'Keyboard navigation and discard must not persist an Issue'
    )
    await reopen()
    await control.command('waitFor', testId('independent-issue-title'), { visible: true })
    assert.equal(await control.command('getValue', testId('independent-issue-title')), '')
  } finally {
    await control.command('setMainWindowSize', 'body', { value: previousSize })
  }
}
