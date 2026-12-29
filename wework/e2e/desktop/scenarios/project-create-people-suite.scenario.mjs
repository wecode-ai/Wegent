import assert from 'node:assert/strict'
import { selectCollaborationProjectView } from '../modules/collaboration-project-navigation.mjs'
import { withProjectRenderer } from '../modules/project-create-test-utils.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, fetchJson } from '../modules/shared.mjs'
import {
  inProjectCreateDialog,
  openPersonalProjectCreation,
  revealCollaborationSidebarElement,
} from '../modules/workspace-flows.mjs'
import { createDesktopScenario as createSingleCollaboratorScenario } from './project-create-people.scenario.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const testId = id => `[data-testid="${id}"]`
const SEARCH_ID = 'collaboration-project-create-people-search'
const SEARCH = testId(SEARCH_ID)
const TOKENS = inProjectCreateDialog('.collaboration-project-create-collaborator-tokens')

async function selectCollaborators(control, query, [first, second]) {
  const firstResult = testId(`collaboration-project-create-member-${first.id}`)
  const secondResult = testId(`collaboration-project-create-member-${second.id}`)
  await control.command('click', testId('collaboration-project-create-add-collaborator'))
  await control.command('fill', SEARCH, { value: query })
  await control.command('waitFor', firstResult, { text: first.user_name, visible: true })
  await control.command('waitFor', secondResult, { text: second.user_name, visible: true })
  await control.command('click', firstResult)
  await control.command('waitFor', TOKENS, { text: first.user_name, visible: true })
  await control.command('waitFor', firstResult, { visible: false })
  await control.command('waitFor', secondResult, { text: second.user_name, visible: true })
  assert.equal(
    await control.command('getActiveElementTestId', 'body'),
    SEARCH_ID,
    'Selecting the first person must return focus to the open search field'
  )
  assert.equal(await control.command('getValue', SEARCH), query, 'The previous query must remain')

  // Send input to the current focus without refocusing or clearing the search field.
  await withProjectRenderer((client, target) =>
    client({
      action: 'command',
      target,
      method: 'Input.insertText',
      params: { text: second.user_name },
    })
  )
  assert.equal(
    await control.command('getValue', SEARCH),
    second.user_name,
    'Typing the next name must replace the selected query'
  )
  await control.command('waitFor', secondResult, { text: second.user_name, visible: true })
  await control.command('click', secondResult)
  await control.command('waitFor', TOKENS, { text: second.user_name, visible: true })
  await control.command('waitFor', secondResult, { visible: false })
  assert.equal(await control.command('getActiveElementTestId', 'body'), SEARCH_ID)
  await control.command('press', SEARCH, { key: 'Escape' })
  await control.command('waitFor', SEARCH, { visible: false })
  for (const { user_name: name } of [first, second]) {
    await control.command('waitFor', TOKENS, { text: name, visible: true })
  }
}

async function verifyConsecutiveCollaborators(control, request, { workspace, query, people }) {
  const group = `${CONTENT} ${testId(`collaboration-workspace-tree-${workspace.id}`)}`
  const actions = `${group} .collaboration-workspace-action-trigger`
  await revealCollaborationSidebarElement(control, actions)
  await control.command('clickWhenEnabled', actions)
  await control.command('clickWhenEnabled', testId('collaboration-workspace-nav-create-project'))
  await control.command('waitFor', inProjectCreateDialog(), { visible: true })
  const projectName = `project-consecutive-collaborators-${process.pid}`
  await control.command('fill', testId('collaboration-project-name-input'), { value: projectName })
  await selectCollaborators(control, query, people)
  await control.command('clickWhenEnabled', testId('collaboration-project-create-confirm'))
  await control.command('waitFor', `${CONTENT} ${testId('cloud-project-header-title')}`, {
    text: projectName,
    visible: true,
  })

  const rowPrefix = 'collaboration-workspace-project-'
  const projectRow = `${group} [data-testid^="${rowPrefix}"][data-tooltip-label="${projectName}"][aria-current="page"]`
  await control.command('waitFor', projectRow, { text: projectName, visible: true })
  const rowId = await control.command('getAttribute', projectRow, { value: 'data-testid' })
  const projectId = rowId.slice(rowPrefix.length)
  assert.match(projectId, /^\d+$/, 'Project creation must return a persisted project ID')
  const [members, groupMembers] = await Promise.all([
    request(`/api/v1/cloud-projects/${projectId}/members`),
    request(`/api/v1/workspaces/${workspace.id}/members`),
  ])
  for (const person of people) {
    assert.equal(
      members.find(member => member.user_id === person.id)?.role,
      'Developer',
      `${person.user_name} must persist as a project member`
    )
    assert.ok(
      !groupMembers.items.some(member => member.user_id === person.id),
      `${person.user_name} must not become a member of the parent group`
    )
  }
}

async function verifyInviteAfterSoloCreation(control, request, person) {
  const timeoutMs = DEFAULT_STEP_TIMEOUT_MS
  const visible = { visible: true, timeoutMs }
  const name = 'solo-then-invite-' + process.pid
  await openPersonalProjectCreation(control, CONTENT)
  await control.command(
    'waitFor',
    inProjectCreateDialog(testId('collaboration-project-workspace-select')),
    visible
  )
  await control.command('fill', testId('collaboration-project-name-input'), { value: name })
  await control.command('clickWhenEnabled', testId('collaboration-project-create-confirm'), {
    timeoutMs,
  })
  await control.command('waitFor', testId('cloud-project-header-title'), { ...visible, text: name })
  const prefix = 'collaboration-workspace-project-'
  const row =
    CONTENT +
    ' [data-testid^="' +
    prefix +
    '"][data-tooltip-label="' +
    name +
    '"][aria-current="page"]'
  await control.command('waitFor', row, visible)
  const id = (await control.command('getAttribute', row, { value: 'data-testid' })).slice(
    prefix.length
  )
  assert.match(id, /^\d+$/, 'Solo project must have a cloud ID')
  const path = '/api/v1/cloud-projects/' + id
  const [project, before] = await Promise.all([request(path), request(path + '/members')])
  assert.equal(project.name, name)
  assert.equal(before.length, 1, 'The creator must be the only initial member')
  await selectCollaborationProjectView(control, CONTENT, 'manage')
  await control.command('clickWhenEnabled', testId('collaboration-project-settings-members'), {
    timeoutMs,
  })
  await control.command('clickWhenEnabled', testId('cloud-project-members-toggle'), { timeoutMs })
  await control.command('waitFor', testId('cloud-member-search'), visible)
  await control.command('fill', testId('cloud-member-search'), { value: person.user_name })
  await control.command('clickWhenEnabled', testId('cloud-member-result-' + person.id), {
    timeoutMs,
  })
  await control.command('waitFor', testId('cloud-project-member-' + person.id), {
    ...visible,
    text: person.user_name,
  })
  const [members, group] = await Promise.all([
    request(path + '/members'),
    request('/api/v1/workspaces/' + project.workspace_id + '/members'),
  ])
  assert.equal(members.find(member => member.user_id === person.id)?.role, 'Developer')
  assert.ok(
    !group.items.some(member => member.user_id === person.id),
    'Invitation must stay scoped to the project'
  )
}

export function createDesktopScenario(options) {
  const original = createSingleCollaboratorScenario(options)
  let cloud, fixtures
  const request = path =>
    fetchJson(`${cloud.backendUrl}${path}`, {
      signal: AbortSignal.timeout(DEFAULT_STEP_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${cloud.authToken}` },
    })

  return {
    ...original,
    async prepareCloud(environment) {
      cloud = environment
      await original.prepareCloud(environment)
      // Reuse the workspace and directory entries seeded by the single-collaborator case.
      const workspaceName = `project-people-group-${process.pid}`
      const query = `project-invitee-${process.pid}-`
      const [workspaces, directory] = await Promise.all([
        request('/api/v1/workspaces'),
        request(`/api/users/search?q=${encodeURIComponent(query)}&limit=10`),
      ])
      const workspace = workspaces.items.find(item => item.name === workspaceName)
      assert.ok(workspace, `Missing shared workspace fixture ${workspaceName}`)
      const people = [0, 1].map(index => {
        const name = query + index
        const person = directory.users.find(user => user.user_name === name)
        assert.ok(person, `Missing shared collaborator fixture ${name}`)
        return person
      })
      fixtures = { workspace, query, people }
    },
    async verify(control) {
      await original.verify(control)
      console.info('[desktop-e2e-case] PASS project-create-people')
      const startedAt = Date.now()
      await verifyConsecutiveCollaborators(control, request, fixtures)
      console.info(
        `[desktop-e2e-case] PASS project-create-consecutive-collaborators durationMs=${Date.now() - startedAt}`
      )
      await verifyInviteAfterSoloCreation(control, request, fixtures.people[0])
      console.info('[desktop-e2e-case] PASS project-invite-after-solo-creation')
    },
  }
}
