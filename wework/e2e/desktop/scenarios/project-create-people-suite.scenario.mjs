import assert from 'node:assert/strict'
import { withProjectRenderer } from '../modules/project-create-test-utils.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, fetchJson } from '../modules/shared.mjs'
import {
  inProjectCreateDialog,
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

async function verifyConsecutiveCollaborators(
  control,
  queryDatabase,
  { workspace, query, people }
) {
  const group = `${CONTENT} ${testId(`collaboration-workspace-tree-${workspace.id}`)}`
  const actions = `${group} .collaboration-workspace-action-trigger`
  await revealCollaborationSidebarElement(control, actions)
  await control.command('clickWhenEnabled', actions)
  await control.command('clickWhenEnabled', testId('collaboration-workspace-nav-create-project'))
  await control.command(
    'clickWhenEnabled',
    testId('collaboration-workspace-nav-create-blank-project')
  )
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
  const projectRow = `${group} [data-testid^="${rowPrefix}"][title="${projectName}"][aria-current="page"]`
  await control.command('waitFor', projectRow, { text: projectName, visible: true })
  const rowId = await control.command('getAttribute', projectRow, { value: 'data-testid' })
  const projectId = rowId.slice(rowPrefix.length)
  assert.match(projectId, /^\d+$/, 'Project creation must return a persisted project ID')
  // The original case checks both roster APIs. Read only the new grants here.
  const grants = await queryDatabase(
    `SELECT resource_type, entity_id, \`role\`, status
     FROM resource_members
     WHERE entity_type = 'user' AND entity_id IN (%s, %s)
       AND ((resource_type = 'CloudProject' AND resource_id = CAST(%s AS UNSIGNED))
         OR (resource_type = 'Workspace' AND resource_id = CAST(%s AS UNSIGNED)))`,
    [...people.map(person => String(person.id)), projectId, workspace.id]
  )
  for (const person of people) {
    const userGrants = grants.filter(grant => grant.entity_id === String(person.id))
    assert.ok(
      userGrants.some(
        grant =>
          grant.resource_type === 'CloudProject' &&
          grant.role === 'Developer' &&
          grant.status === 'approved'
      ),
      `${person.user_name} must persist as a project member`
    )
    assert.ok(
      !userGrants.some(grant => grant.resource_type === 'Workspace'),
      `${person.user_name} must not become a member of the parent group`
    )
  }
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
      await verifyConsecutiveCollaborators(control, cloud.queryDatabase, fixtures)
      console.info(
        `[desktop-e2e-case] PASS project-create-consecutive-collaborators durationMs=${Date.now() - startedAt}`
      )
    },
  }
}
