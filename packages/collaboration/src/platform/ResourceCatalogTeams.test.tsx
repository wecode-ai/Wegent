// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sdkSelectValue } from '../test/selectControl'
import { AgentStudioContext } from '../agent-form/AgentManagementPage'
import { ProjectAgentConfiguration } from '../project-agent-config/ProjectAgentConfiguration'
import { ProjectAgentPages } from './ProjectAgentPages'
import { ResourceCatalogPage } from './ResourceCatalogPage'
import { RootTeamEditor } from './PlatformRootTeamEditor'
import { AgentTeamPanel } from './AgentTeamPanel'
import { reviseTeamRoles, teamRoles } from './agentTeamRoles'
import { platformMessages } from './platformMessages'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type {
  CollaborationGroup,
  CollaborationOwnedAgent,
  CollaborationWorkspace,
  CollaborationWorkspaceMember,
} from '../types'
import type { ResourceCatalogKind } from './resourceCatalogModel'
import type { CollaborationPlatformHostAdapter } from './types'

const workspace = {
  id: 'space',
  location: 'cloud',
  name: 'Space',
  namespace: 'team',
  access_role: 'Owner',
} as CollaborationWorkspace
const workspaces = [workspace]
const lead = {
  id: 'market-resource',
  team_id: 7,
  name: 'Designer',
  location: 'cloud',
  owner_type: 'user',
  owner_id: '7',
} as CollaborationOwnedAgent
const group: CollaborationGroup = {
  id: 'team',
  workspace_id: workspace.id,
  owner_type: 'workspace',
  owner_id: workspace.id,
  name: 'Team',
  description: '',
  leader: { kind: 'human', id: '7', responsibility: '' },
  members: [],
  coordination_mode: 'manager',
  stages: [],
  version: 1,
  created_by_user_id: 7,
  created_at: '',
  updated_at: '',
}
const members = (name: string) =>
  [{ user_id: 7, user_name: name }] as CollaborationWorkspaceMember[]
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
function catalog(
  api: SharedWorkspaceApi,
  kind: ResourceCatalogKind = 'teams',
  spaces = workspaces
) {
  return (
    <ResourceCatalogPage
      api={api}
      domain="cloud"
      kind={kind}
      agents={[]}
      groups={[group]}
      environments={[]}
      locale="en"
      translate={(_key, fallback) => fallback ?? ''}
      canCreateDevice={false}
      workspaces={spaces}
      projects={[]}
      messages={platformMessages.en}
      onAddToWorkspace={async () => {}}
      onCreateAgent={() => {}}
      onCreateDevice={() => {}}
      onCreateTeam={() => {}}
      onDeleteAgent={async () => {}}
      onDeleteTeam={async () => {}}
      onManageResource={() => {}}
    />
  )
}
let root: Root
let container: HTMLDivElement
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function teamControl(id: string) {
  const control = document.querySelector<HTMLElement>(`[data-testid="agent-team-${id}"]`)
  if (!control) throw new Error(`Missing team control: ${id}`)
  return control
}

async function editRole(id: string, value: string) {
  const input = teamControl(id)
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('waits for agent creation, then saves the assigned role under the authorized lead without granting access', async () => {
  const onCreateAgent = vi.fn()
  const reloadCatalog = vi.fn(async () => {})
  const addAgent = vi.fn()
  const createCollaborationGroup = vi.fn(
    async (_id: string, data: Partial<CollaborationGroup>) => ({
      ...group,
      ...data,
      id: 'new-design',
    })
  )
  const listMembers = vi.fn(async () => members('Alice'))
  const api = {
    workspaces: {
      listAgents: async () => [lead],
      listMembers,
      listCollaborationGroups: async () => [{ ...group, name: lead.name }],
      createCollaborationGroup,
      addAgent,
    },
  } as unknown as SharedWorkspaceApi
  const render = (agent?: CollaborationOwnedAgent) =>
    act(async () =>
      root.render(
        <AgentTeamPanel
          api={api}
          locale="en"
          host={{ currentUser: { id: 7 } } as CollaborationPlatformHostAdapter}
          key={agent?.id ?? 'draft'}
          startAdding={!!agent}
          workspaces={workspaces}
          agent={agent}
          draftName={lead.name}
          onCreateAgent={onCreateAgent}
          onSaved={reloadCatalog}
        />
      )
    )
  await render()
  expect(teamControl('lead').textContent).toContain(lead.name)
  expect(onCreateAgent).not.toHaveBeenCalled()
  await act(async () => teamControl('add-role').click())
  expect(onCreateAgent).toHaveBeenCalledOnce()
  expect(listMembers).not.toHaveBeenCalled()
  await render({ ...lead, workspaceIds: [workspace.id] })
  await editRole('role-name', 'Design')
  await editRole('role-duty', 'Provide a mockup')
  await act(async () => teamControl('assignee').click())
  await act(async () => teamControl('assign-human-7').click())
  await act(async () => teamControl('save-role').click())
  const leader = { kind: 'agent', id: '7', name: lead.name, responsibility: '' }
  const assignee = { kind: 'human', id: '7', name: 'Alice', responsibility: 'Provide a mockup' }
  expect(createCollaborationGroup).toHaveBeenCalledExactlyOnceWith(
    workspace.id,
    expect.objectContaining({
      name: 'Designer (2)',
      leader,
      members: [leader, assignee],
      stages: [
        {
          id: expect.any(String),
          name: 'Design',
          description: 'Provide a mockup',
          assignee,
        },
      ],
    })
  )
  expect(teamControl('assignee').textContent).toContain('Alice')
  expect(addAgent).not.toHaveBeenCalled()
  expect(reloadCatalog).not.toHaveBeenCalled()
})

it('preserves independent duties while updating copied duties on role reassignment', () => {
  const author = { kind: 'agent', id: '8', responsibility: 'Coordinate releases' } as const
  const editor = { kind: 'agent', id: '9', responsibility: 'Publish' } as const
  const draft = { id: 'agent-role-draft', name: 'Draft', description: 'Write', assignee: author }
  const review = {
    id: 'agent-role-review',
    name: 'Review',
    description: 'Review',
    assignee: { ...author, responsibility: 'Check citations' },
  }
  const publish = {
    id: 'agent-role-publish',
    name: 'Publish',
    description: 'Publish',
    assignee: editor,
  }
  const team = {
    ...group,
    members: [group.leader, author, editor],
    stages: [draft, review, publish],
  }
  const roles = teamRoles(team, new Map(), 'Member')
  const renamed = reviseTeamRoles(team, group.leader, roles, draft, { ...draft, name: 'Copy' })
  expect(renamed.members).toEqual(team.members)
  expect(renamed.stages).toEqual([{ ...draft, name: 'Copy' }, review, publish])

  const moved = reviseTeamRoles(team, group.leader, roles, draft, { ...draft, assignee: editor })
  const assignee = { ...editor, responsibility: 'Write\nPublish' }
  expect(moved.members).toEqual([group.leader, author, assignee])
  expect(moved.stages).toEqual([{ ...draft, assignee }, review, { ...publish, assignee }])
})

it('locates the lead with one directory read and preserves existing workflow stages during a role edit', async () => {
  const leader = { kind: 'agent', id: '7', name: lead.name, responsibility: '' } as const
  const alice = { kind: 'human', id: '7', name: 'Alice', responsibility: 'Draft' } as const
  const stage = {
    id: 'review',
    name: 'Review',
    description: 'Review with the team',
    assignee: null,
  }
  const current = { ...group, leader, members: [leader, alice], stages: [stage] }
  const listIssueGroups = vi.fn(async () => [{ ...group, workspace_id: 'other' }, current])
  const listCollaborationGroups = vi.fn(async () => [current])
  const listMembers = vi.fn(async () => members('Alice'))
  const listAgents = vi.fn(async () => [lead])
  const reloadCatalog = vi.fn(async () => {})
  const updateCollaborationGroup = vi.fn(
    async (_id: string, _teamId: string, changes: Partial<CollaborationGroup>) => ({
      ...current,
      ...changes,
      version: 2,
    })
  )
  const api = {
    resources: { listIssueGroups },
    workspaces: {
      listMembers,
      listAgents,
      listCollaborationGroups,
      updateCollaborationGroup,
    },
  } as unknown as SharedWorkspaceApi
  await act(async () =>
    root.render(
      <AgentTeamPanel
        api={api}
        locale="en"
        host={{ currentUser: { id: 7 } } as CollaborationPlatformHostAdapter}
        workspaces={[{ ...workspace, id: 'other' }, workspace]}
        agent={lead}
        onSaved={reloadCatalog}
      />
    )
  )
  expect(listIssueGroups).toHaveBeenCalledOnce()
  expect(listCollaborationGroups).toHaveBeenCalledExactlyOnceWith(workspace.id)
  await editRole('role-name', 'Designer')
  await editRole('role-duty', 'Deliver the final draft')
  await act(async () => teamControl('save-role').click())
  expect(updateCollaborationGroup).toHaveBeenCalledExactlyOnceWith(workspace.id, current.id, {
    version: 1,
    members: [leader, { ...alice, responsibility: 'Deliver the final draft' }],
    stages: [
      stage,
      expect.objectContaining({ name: 'Designer', description: 'Deliver the final draft' }),
    ],
  })
  await act(async () => teamControl('assignee').click())
  await act(async () => teamControl('assign-later').click())
  await act(async () => teamControl('save-role').click())
  expect(updateCollaborationGroup).toHaveBeenLastCalledWith(workspace.id, current.id, {
    version: 2,
    members: [leader],
    stages: [stage, expect.objectContaining({ name: 'Designer', assignee: null })],
  })
  await act(async () => teamControl('lead').click())
  await act(async () => teamControl('settings').click())
  expect(document.querySelector('[data-testid="collaboration-group-detail-team"]')).toBeTruthy()
  expect(listCollaborationGroups).toHaveBeenCalledOnce()
  const pending = deferred<typeof current>()
  updateCollaborationGroup.mockReturnValueOnce(pending.promise)
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[data-testid="collaboration-group-detail-save"]')!
      .click()
  )
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[data-testid="collaboration-team-settings-close"]')!
      .click()
  )
  await act(async () => teamControl('create').click())
  // A late save from the previous dialog must not dismiss the new one.
  await act(async () => pending.resolve(current))
  expect(
    document.querySelector('[data-testid="collaboration-group-leader"]')?.textContent
  ).toContain(lead.name)
  expect(listMembers).toHaveBeenCalledExactlyOnceWith(workspace.id)
  expect(listAgents).toHaveBeenCalledExactlyOnceWith(workspace.id)
  expect(listCollaborationGroups).toHaveBeenCalledTimes(2)
  expect(reloadCatalog).not.toHaveBeenCalled()
})

it('uses scoped project IDs and never grants access to a workspace with the same ID', async () => {
  const addAgent = vi.fn()
  const createCollaborationGroup = vi.fn(
    async (_id: string, data: Partial<CollaborationGroup>) => ({
      ...group,
      ...data,
      owner_type: 'project',
    })
  )
  const api = {
    resources: {
      agentAccess: {
        projectOptions: async () => ({ projects: [{ id: workspace.id, name: 'Project' }] }),
      },
    },
    projects: { listCollaborationGroups: async () => [], createCollaborationGroup },
    members: { list: async () => [] },
    agents: {
      list: async () => [
        { ...lead, id: 'bound-lead', status: 'active' },
        {
          id: 'bound-helper', team_id: 8, name: 'Helper', status: 'active',
          can_edit: false, modelPolicy: { mode: 'fixed', model: { model_id: 'shared-model' } },
        },
      ],
    },
    workspaces: {
      listMembers: async () => members('Alice'),
      listAgents: async () => [],
      listCollaborationGroups: async () => [],
      addAgent,
    },
  } as unknown as SharedWorkspaceApi
  await act(async () =>
    root.render(
      <AgentTeamPanel
        api={api}
        locale="en"
        host={{ currentUser: { id: 7 }, projectAgentConfiguration: {} } as CollaborationPlatformHostAdapter}
        workspaces={workspaces}
        agent={{ ...lead, workspaceIds: [workspace.id] }}
        onSaved={vi.fn()}
      />
    )
  )
  await act(async () => teamControl('add-role').click())
  await editRole('role-name', 'Design')
  await editRole('role-duty', 'Provide a mockup')
  await act(async () => teamControl('assignee').click())
  await act(async () => teamControl('assign-agent-bound-helper').click())
  expect(document.body.textContent).toContain('shared-model')
  expect(document.querySelector('[data-testid="agent-team-model"]')).toBeNull()
  await act(async () => teamControl('save-role').click())
  expect(createCollaborationGroup).toHaveBeenCalledExactlyOnceWith(
    workspace.id,
    expect.objectContaining({
      leader: expect.objectContaining({ id: 'bound-lead' }),
      stages: [
        expect.objectContaining({ assignee: expect.objectContaining({ id: 'bound-helper' }) }),
      ],
    })
  )
  await sdkSelectValue(teamControl('workspace'), 'workspace:' + workspace.id)
  expect(teamControl('add-role')).toHaveProperty('disabled', true)
  expect(document.querySelector('[data-testid="agent-team-bind"]')).toBeNull()
  expect(addAgent).not.toHaveBeenCalled()
})

it('edits only the chosen project binding and resolves a historic Team ID for a model change', async () => {
  const leader = { kind: 'agent', id: '7', responsibility: '' } as const
  const member = { kind: 'agent', id: '8', name: 'Reader', responsibility: 'Read' } as const
  const human = { kind: 'human', id: '108', name: 'Editor', responsibility: 'Edit' } as const
  const pin = { runtime: 'codex', provider: 'native', model_id: 'pinned' } as const
  const stage = { id: 'agent-role-read', name: 'Reader', description: 'Read', assignee: member }
  const saved: CollaborationGroup = {
    ...group,
    owner_type: 'project',
    owner_id: 'catalogue',
    leader: { ...leader, id: '107' },
    members: [{ ...leader, id: '107' }, { ...member, model_override: pin }, human],
    stages: [stage, { ...stage, id: 'second' }, { ...stage, id: 'approve', assignee: human }],
  }
  const update = vi.fn(async (_scope: string, _id: string, patch: Partial<CollaborationGroup>) =>
    ({ ...saved, ...patch, version: 2 })
  )
  const api = {
    resources: { agentAccess: { projectOptions: async () => ({ projects: [{ id: 'catalogue' }] }) } },
    projects: { listCollaborationGroups: async () => [saved], updateCollaborationGroup: update },
    members: { list: async () => [] },
    agents: {
      list: async () => [
        { ...lead, id: '207', status: 'active' },
        { ...lead, id: '107', status: 'active' },
        { id: '108', team_id: 8, name: 'Reader', status: 'active', can_edit: true },
      ],
    },
  } as unknown as SharedWorkspaceApi
  await act(async () => root.render(
    <AgentTeamPanel
      api={api}
      locale="en"
      host={{ currentUser: { id: 7 }, projectAgentConfiguration: {} } as CollaborationPlatformHostAdapter}
      workspaces={[]}
      agent={lead}
      onSaved={vi.fn()}
    />
  ))
  expect(container.querySelector('[data-testid="agent-team-add-role"]')).toBeNull()
  await sdkSelectValue(teamControl('binding'), '107')
  expect(teamControl('model').textContent).toContain('pinned')
  await sdkSelectValue(teamControl('model'), 'inherit')
  await act(async () => teamControl('save-role').click())
  expect(update).toHaveBeenCalledExactlyOnceWith('catalogue', saved.id, expect.objectContaining({
    members: [saved.leader, { ...member, id: '108' }, human],
    stages: saved.stages.map(item => item.assignee === member
      ? { ...item, assignee: { ...member, id: '108' } }
      : item),
  }))
})

it.each(['backend', 'local'] as const)(
  'shows saved team assignments in %s project members without reopening the page',
  async projectStore => {
    const agents = ['lead', 'developer', 'tester'].map(id => ({
      id,
      name: id,
      status: 'active',
      canEdit: id === 'lead',
    }))
    let saved: CollaborationGroup = { ...group, owner_type: 'project', owner_id: 'first' }
    const listCollaborationGroups = vi.fn(async (): Promise<CollaborationGroup[]> => [])
    const projectChanged = vi.fn()
    const refresh = deferred<{ id: string }>()
    const update = deferred<void>()
    const updateCollaborationGroup = vi.fn(
      async (_id: string, _team: string, input: Partial<CollaborationGroup>) => {
        await update.promise
        saved = { ...saved, ...input, version: saved.version + 1 }
        return saved
      }
    )
    const api = {
      projects: {
        get: () => refresh.promise,
        listCollaborationGroups,
        createCollaborationGroup: async (_id: string, input: Partial<CollaborationGroup>) => {
          saved = { ...saved, ...input }
          return saved
        },
        updateCollaborationGroup,
      },
      agents: { list: async () => agents },
      members: { list: async () => [] },
    } as unknown as SharedWorkspaceApi
    const render = (id: string, groups: CollaborationGroup[] = []) =>
      act(async () =>
        root.render(
          <ProjectAgentPages
            api={api}
            host={{} as CollaborationPlatformHostAdapter}
            locale="en"
            workspaces={workspaces}
            isCurrent={() => true}
          >
            <ProjectAgentConfiguration
              api={api}
              project={{
                id,
                workspace_id: workspace.id,
                workspace_access_role: 'Owner',
                project_store: projectStore,
                collaboration_groups: projectStore === 'local' ? groups : undefined,
              }}
              host={{
                renderDialog: () => null,
                renderProjectAgentEditor: ({ onClose }) => (
                  <AgentStudioContext.Consumer>
                    {studio => (
                      <>
                        {studio?.team?.('Lead')}
                        <button data-testid="agent-team-close" onClick={onClose}>
                          Close
                        </button>
                      </>
                    )}
                  </AgentStudioContext.Consumer>
                ),
              }}
              onError={vi.fn()}
              onProjectChanged={projectChanged}
              translate={(_key, fallback) => fallback ?? ''}
            />
          </ProjectAgentPages>
        )
      )
    const row = (id: string) =>
      container.querySelector<HTMLElement>(`[data-testid="project-agent-row-${id}"]`)!
    const edit = async () => {
      for (const action of ['profile', 'profile-edit'])
        await act(async () =>
          container
            .querySelector<HTMLElement>(`[data-testid="project-agent-${action}-lead"]`)!
            .click()
        )
    }
    const add = async (id: string) => {
      await act(async () => teamControl('add-role').click())
      await editRole('role-name', id)
      await editRole('role-duty', 'Deliver ' + id)
      await act(async () => teamControl('assignee').click())
      await act(async () => teamControl('assign-agent-' + id).click())
      await act(async () => teamControl('save-role').click())
      if (id === 'tester') {
        // The first save's project snapshot can arrive during the second save.
        await render('first', [saved])
        await act(async () => update.resolve())
      }
      expect(teamControl('assignee').textContent).toContain(id)
      return [row(id).dataset.depth, row(id).dataset.leaderId]
    }
    await render('first')
    await edit()
    const created = await add('developer')
    const updated = await add('tester')
    await act(async () => teamControl('close').click())
    expect([created, updated]).toEqual([
      ['1', 'lead'],
      ['1', 'lead'],
    ])
    expect(row('developer').dataset.leaderId).toBe('lead')
    expect(row('tester').dataset.leaderId).toBe('lead')
    if (projectStore === 'backend')
      expect(listCollaborationGroups).toHaveBeenCalledExactlyOnceWith('first')
    else expect(listCollaborationGroups).not.toHaveBeenCalled()

    await edit()
    const late = deferred<CollaborationGroup>()
    updateCollaborationGroup.mockReturnValueOnce(late.promise)
    await editRole('role-duty', 'Updated delivery')
    await act(async () => teamControl('save-role').click())
    expect(updateCollaborationGroup).toHaveBeenCalledTimes(2)
    await render('second')
    await act(async () => {
      refresh.resolve({ id: 'first' })
      late.resolve({ ...saved, version: 3 })
    })
    expect(row('developer').dataset.depth).toBe('0')
    expect(row('tester').dataset.depth).toBe('0')
    expect(projectChanged).not.toHaveBeenCalled()
    expect(listCollaborationGroups).toHaveBeenCalledTimes(projectStore === 'backend' ? 2 : 0)
  }
)

it('keeps the newly created project lead when multiple local agents lack a team ID', async () => {
  const createCollaborationGroup = vi.fn(
    async (_id: string, data: Partial<CollaborationGroup>) => ({
      ...group,
      ...data,
      owner_type: 'project',
    })
  )
  const api = {
    projects: { listCollaborationGroups: async () => [], createCollaborationGroup },
    members: { list: async () => [] },
  } as unknown as SharedWorkspaceApi
  const project = {
    id: workspace.id,
    agentId: 'new-lead',
    agents: [
      { id: 'helper', name: 'Helper', status: 'active' },
      { id: 'new-lead', name: 'Lead', status: 'active' },
    ],
    refresh: vi.fn(async () => {}),
  }
  await act(async () =>
    root.render(
      <AgentTeamPanel
        api={api}
        locale="en"
        host={{} as CollaborationPlatformHostAdapter}
        workspaces={workspaces}
        project={project}
        draftName="Lead"
        startAdding
        onSaved={vi.fn()}
      />
    )
  )
  await editRole('role-name', 'Design')
  await editRole('role-duty', 'Provide a mockup')
  await act(async () => teamControl('assignee').click())
  await act(async () => teamControl('assign-agent-helper').click())
  await act(async () => teamControl('save-role').click())
  expect(createCollaborationGroup).toHaveBeenCalledExactlyOnceWith(
    project.id,
    expect.objectContaining({
      leader: expect.objectContaining({ id: 'new-lead' }),
      stages: [expect.objectContaining({ assignee: expect.objectContaining({ id: 'helper' }) })],
    })
  )
})

it('uses the authorized lead once and never substitutes the signed-in member for a missing grant', async () => {
  const listAgents = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([lead])
  const createCollaborationGroup = vi.fn(async () => group)
  const addAgent = vi.fn()
  const api = {
    workspaces: {
      listMembers: async () => members('Alice'),
      listAgents,
      createCollaborationGroup,
      addAgent,
    },
  } as unknown as SharedWorkspaceApi
  const renderEditor = (key: string) =>
    act(async () =>
      root.render(
        <RootTeamEditor
          key={key}
          api={api}
          host={{ currentUser: { id: 7 } } as CollaborationPlatformHostAdapter}
          workspace={{ ...workspace, access_role: 'Owner' }}
          groups={[]}
          teamLeader={lead}
          locale="en"
          onClose={() => {}}
          onCreated={async () => {}}
        />
      )
    )
  await renderEditor('unavailable')
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(lead.name)
  expect(container.querySelector('[data-testid="collaboration-group-form"]')).toBeNull()
  expect(addAgent).not.toHaveBeenCalled()
  await renderEditor('available')
  expect(
    container.querySelector('[data-testid="collaboration-group-leader"]')?.textContent
  ).toContain(lead.name)
  const name = container.querySelector<HTMLInputElement>(
    '[data-testid="collaboration-group-name"]'
  )!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Design')
    name.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="collaboration-group-create"]')!
      .click()
  )
  const leader = { kind: 'agent', id: '7', name: lead.name, responsibility: '' }
  expect(createCollaborationGroup).toHaveBeenCalledExactlyOnceWith(
    workspace.id,
    expect.objectContaining({ leader, members: [leader] })
  )
})

it('does not show names from the previous API owner while the new roster is pending', async () => {
  const pending = deferred<CollaborationWorkspaceMember[]>()
  const first = {
    workspaces: { listMembers: vi.fn(async () => members('Previous owner')) },
  } as unknown as SharedWorkspaceApi
  const second = {
    workspaces: { listMembers: vi.fn(() => pending.promise) },
  } as unknown as SharedWorkspaceApi
  await act(async () => root.render(catalog(first)))
  expect(container.textContent).toContain('Previous owner')
  await act(async () => root.render(catalog(second)))
  expect(container.textContent).not.toContain('Previous owner')
  await act(async () => pending.resolve(members('Current owner')))
  expect(container.textContent).toContain('Current owner')
})

it('only reads rosters for teams and ignores a response after changing the workspace list', async () => {
  const pending = deferred<CollaborationWorkspaceMember[]>()
  const listMembers = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(members('Current roster'))
  const api = { projects: {}, workspaces: { listMembers } } as unknown as SharedWorkspaceApi
  await act(async () => root.render(catalog(api, 'agents')))
  expect(listMembers).not.toHaveBeenCalled()
  await act(async () => root.render(catalog(api)))
  await act(async () => root.render(catalog(api, 'teams', [...workspaces])))
  await act(async () => pending.resolve(members('Detached roster')))
  expect(listMembers).toHaveBeenCalledTimes(2)
  expect(container.textContent).toContain('Current roster')
  expect(container.textContent).not.toContain('Detached roster')
})

it('keeps the team available when its roster fails to load', async () => {
  const api = {
    workspaces: {
      listMembers: vi.fn().mockRejectedValue(new Error('offline')),
    },
  } as unknown as SharedWorkspaceApi
  await act(async () => root.render(catalog(api)))
  expect(container.textContent).toContain('Team')
  expect(container.textContent).toContain(platformMessages.en.human)
})

it('resets the search when changing the resource kind', async () => {
  const api = {
    projects: {},
    workspaces: { listMembers: vi.fn(async () => members('Leader')) },
  } as unknown as SharedWorkspaceApi
  await act(async () => root.render(catalog(api)))
  const input = container.querySelector<HTMLInputElement>(
    '[data-testid="collaboration-teams-search"]'
  )!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'No match'
    )
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(input.value).toBe('No match')
  await act(async () => root.render(catalog(api, 'agents')))
  expect(
    container.querySelector<HTMLInputElement>('[data-testid="collaboration-agents-search"]')?.value
  ).toBe('')
  await act(async () => root.render(catalog(api)))
  expect(
    container.querySelector<HTMLInputElement>('[data-testid="collaboration-teams-search"]')?.value
  ).toBe('')
  expect(container.textContent).toContain('Leader')
})
