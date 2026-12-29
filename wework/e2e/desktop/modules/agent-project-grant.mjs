import assert from 'node:assert/strict'

const byId = id => `[data-testid="${id}"]`

export async function verifyProjectGrant(control, { agent, project, sharing, click, wait }) {
  const { request, capture, participant, device, personal, select } = sharing
  const access = `/api/v1/collaboration-agents/${agent.id}/access`
  const workspace = `/api/v1/workspaces/${project.workspace_id}/agents`
  const agents = `/api/v1/cloud-projects/${project.id}/chat-agents`
  const target = 'project-' + project.id
  const modelField = 'agent-access-model_id-' + target
  const visible = id => wait(control, byId(id), { visible: true })
  const hasWorkspaceGrant = async () =>
    (await request(workspace)).items.some(row => row.team_id === agent.id)
  const definition = async () =>
    (await request('/api/teams/' + agent.id)).bots.map(({ bot }) => ({
      execution: bot.execution_policy,
      model: bot.model_policy,
      binding: bot.agent_config?.bind_model,
    }))
  const grants = async () => (await request(access)).items
  const recipient = { entity_type: 'user', entity_id: String(participant.id) }
  const patch = change =>
    request(access, 'PATCH', { changes: [{ ...recipient, ...change }] }, undefined, 204)
  const bindings = async () => (await request(agents)).filter(row => row.wegentTeamId === agent.id)
  const removeBinding = async () => {
    const rows = await bindings()
    assert.equal(rows.length, 1)
    await request(agents + '/' + rows[0].id, 'DELETE', { version: rows[0].version })
    assert.deepEqual(await bindings(), [])
  }
  assert.equal(
    Number(await control.command('getElementCount', byId('collaboration-agents-bind-' + agent.id))),
    0,
    'The profile must not offer a workspace-wide grant'
  )
  const initial = await definition()
  assert.equal(await hasWorkspaceGrant(), false, 'Test Agent starts outside the workspace catalog')
  assert.deepEqual(await bindings(), [])
  assert.deepEqual(await grants(), [])
  await patch({ role: 'Developer', device_id: device })
  const userOnly = await grants()
  assert.equal(userOnly.length, 1)
  assert.equal(userOnly[0].device_id, device)

  await click(control, 'collaboration-agent-profile-invite-' + agent.id)
  const option = 'agent-invite-project-option-' + project.id
  const row = byId(option)
  await wait(control, row, { visible: true })
  await capture('project-invitation-options')
  await control.command('click', row)
  await wait(control, byId('project-agent-selection-summary'), { text: project.name })
  await capture('project-invitation-selected')
  await click(control, 'agent-invite-configure-resources')
  await visible('agent-access-add-member')
  await capture('project-joined')
  assert.equal((await bindings()).length, 1)
  assert.equal(
    await hasWorkspaceGrant(),
    false,
    'Inviting to one project must not share with its workspace'
  )
  assert.deepEqual(await grants(), userOnly)
  await click(control, 'agent-access-add-member')
  await visible('agent-access-kind-project')
  await capture('project-access-targets')
  await click(control, 'agent-access-kind-project')
  await visible('agent-access-add-' + target)
  await capture('project-access-candidates')
  await click(control, 'agent-access-add-' + target)
  for (const field of [modelField, 'agent-access-device_id-' + target]) {
    await wait(control, byId(field) + '[data-value=""]', { visible: true })
  }
  await capture('project-no-inherited-resources')
  await select(modelField, personal, 'project-model')
  await click(control, 'agent-access-save')
  await wait(control, byId('agent-access-panel') + ' [role="status"]', { visible: true })
  await capture('project-model-saved')
  const items = await grants()
  const projectGrants = items.filter(item => item.entity_type === 'project')
  assert.equal(projectGrants.length, 1)
  assert.equal(projectGrants[0].entity_id, String(project.id))
  assert.equal(projectGrants[0].model_id, personal)
  assert.equal(projectGrants[0].device_id, undefined)
  assert.deepEqual(
    items.filter(item => item.entity_type !== 'project'),
    userOnly
  )
  await click(control, 'wework-agent-resource-creator-close')
  await visible('collaboration-agent-profile-delegate-' + agent.id)
  await capture('project-return-to-profile')

  // Removing the last binding revokes its grant. Rejoining cannot restore it.
  await removeBinding()
  assert.deepEqual(await grants(), userOnly)
  await request(
    agents,
    'POST',
    {
      name: agent.name,
      runtime: 'wegent',
      wegentTeamId: agent.id,
      shareWithProject: true,
      executionPolicy: { mode: 'project_pool' },
      modelPolicy: { mode: 'user_select' },
      shareWithWorkspace: false,
    },
    undefined,
    201
  )
  const [joined] = await bindings()
  assert.equal(joined.executionPolicy.mode, 'project_pool')
  const edited = await request(agents + '/' + joined.id, 'PATCH', {
    version: joined.version,
    executionPolicy: { mode: 'user_select' },
    modelPolicy: { mode: 'user_select' },
  })
  assert.equal(edited.executionPolicy.mode, 'user_select')
  assert.equal((await bindings())[0].executionPolicy.mode, 'user_select')
  assert.deepEqual(await grants(), userOnly)
  assert.deepEqual(await definition(), initial)
  await removeBinding()
  assert.equal(await hasWorkspaceGrant(), false, 'Rejoining must not create a workspace grant')
  await verifyProjectAgreement(control, agent, sharing, click, wait)
  await patch({ role: null })
  assert.deepEqual(await grants(), [])
}

// Use a project managed by the recipient so the owner never needs project membership.
async function verifyProjectAgreement(control, agent, sharing, click, wait) {
  const { request, participantToken, personal } = sharing
  const root = '/api/v1/agent-project-agreements'
  const target = await request(
    '/api/v1/cloud-projects',
    'POST',
    { name: 'Invitation ' + process.pid, task_provider: 'local', visibility: 'private' },
    participantToken,
    201
  )
  const team = agent.id
  const project = String(target.id)
  const change = (action, body, token, status = 200) =>
    request(root, 'POST', { action, team, ...body }, token, status)
  const pending = async () => (await request(root + '?view=team&team=' + team)).items
  const joined = async () => (await request(root + '?view=joined&team=' + team)).items
  const invite = version =>
    change('invite', { project, version, model: true, device: false }, participantToken)
  const rule = { model: personal, device: sharing.device }
  const policy = await change('policy', { ...rule, automatic: false, version: 0 })
  assert.equal((await invite(policy.version)).status, 'pending')
  const [first] = await pending()
  assert.equal(first.project, project)
  assert.equal(first.unread, 1)
  assert.equal((await joined()).length, 0)
  await change('accept', { id: first.id }, participantToken, 403)
  await click(control, 'collaboration-agent-profile-manage-' + team)
  await click(control, 'agent-studio-tab-projects')
  const open = 'agreement-open-' + first.id
  await wait(control, byId(open), { visible: true, text: target.name })
  await click(control, open)
  await wait(control, byId('agreement-reject-' + first.id) + ':not([disabled])', { visible: true })
  assert.equal((await pending())[0].unread, 0)
  await click(control, 'agreement-reject-' + first.id)
  await wait(control, byId(open), { visible: false })
  assert.equal((await joined()).length, 0)
  const automatic = await change('policy', { ...rule, automatic: true, version: policy.version })
  assert.equal((await invite(automatic.version)).status, 'accepted')
  const [binding] = await joined()
  assert.ok(binding.model)
  assert.equal(binding.device, null)
  await change('leave', { project, binding: binding.id })
  assert.equal((await joined()).length, 0)
  assert.equal((await invite(automatic.version)).status, 'pending')
  const [second] = await pending()
  assert.notEqual(second.id, first.id)
  await change('accept', { id: first.id }, undefined, 409)
  const other = await request(
    '/api/v1/cloud-projects',
    'POST',
    { name: 'Other invitation ' + process.pid, task_provider: 'local', visibility: 'private' },
    participantToken,
    201
  )
  const otherProject = String(other.id)
  const otherInvite = await change(
    'invite',
    { project: otherProject, version: automatic.version, model: false, device: true },
    participantToken
  )
  assert.equal(otherInvite.status, 'accepted', 'Leaving one project must not affect another')
  const [otherBinding] = await joined()
  assert.equal(otherBinding.project, otherProject)
  assert.ok(otherBinding.device)
  assert.equal(otherBinding.model, null)
  await change('leave', { project: otherProject, binding: otherBinding.id })
  assert.equal((await pending())[0].id, second.id)
  await change('accept', { id: second.id })
  const [accepted] = await joined()
  assert.equal(accepted.project, project)
  await change('leave', { project, binding: accepted.id })
  await change('policy', {
    version: automatic.version,
    automatic: false,
    model: null,
    device: null,
  })
  await click(control, 'wework-agent-resource-creator-close')
  await wait(control, byId('collaboration-agent-profile-delegate-' + team), { visible: true })
}
