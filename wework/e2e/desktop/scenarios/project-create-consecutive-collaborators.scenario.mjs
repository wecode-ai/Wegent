import assert from 'node:assert/strict'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { withProjectRenderer } from '../modules/project-create-test-utils.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, fetchJson } from '../modules/shared.mjs'
import {
  expandCollaborationSpaces,
  inProjectCreateDialog,
  openDirectProjectCreation,
} from '../modules/workspace-flows.mjs'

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

export function createDesktopScenario({ workbenchReadyTimeoutMs }) {
  const suffix = process.pid
  const query = `project-collaborator-${suffix}-`
  const projectName = `project-consecutive-collaborators-${suffix}`
  let cloud, workspace, people

  const request = (path, body) =>
    fetchJson(`${cloud.backendUrl}${path}`, {
      signal: AbortSignal.timeout(DEFAULT_STEP_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    })

  return {
    requiresCloudEnvironment: true,
    async prepareCloud(environment) {
      cloud = environment
      await request('/api/admin/setup-complete', {})
      people = []
      for (const name of ['first', 'second']) {
        people.push(
          await request('/api/admin/users', {
            user_name: query + name,
            password: 'project-collaborator-e2e-only',
            role: 'user',
            auth_source: 'password',
          })
        )
      }
      workspace = await request('/api/v1/workspaces', { name: `project-collaborators-${suffix}` })
    },
    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('click', testId('workspace-tab-select-fixed-board'))
      await control.command('waitFor', `${CONTENT} ${testId('collaboration-platform-root')}`, {
        visible: true,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await expandCollaborationSpaces(control, CONTENT)
      const group = `${CONTENT} ${testId(`collaboration-workspace-tree-${workspace.id}`)} .collaboration-workspace-identity`
      await control.command('waitFor', group, { visible: true })
      await control.command('click', group)
      await openDirectProjectCreation(control, CONTENT)
      await control.command('fill', testId('collaboration-project-name-input'), {
        value: projectName,
      })
      await selectCollaborators(control, query, people)
      await control.command('clickWhenEnabled', testId('collaboration-project-create-confirm'))
      await control.command('waitFor', `${CONTENT} ${testId('cloud-project-header-title')}`, {
        text: projectName,
        visible: true,
      })

      const projects = await request(`/api/v1/workspaces/${workspace.id}/projects`)
      const project = projects.items.find(item => item.name === projectName)
      assert.ok(project, 'Project creation must persist the project')
      const members = await request(`/api/v1/cloud-projects/${project.id}/members`)
      const groupMembers = await request(`/api/v1/workspaces/${workspace.id}/members`)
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
    },
  }
}
