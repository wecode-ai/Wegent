// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createCollaborationTranslator } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationExecutionEnvironment, CollaborationProject } from '../types'
import { useExecutionEnvironmentList } from '../execution-environment/useExecutionEnvironmentList'
import { useDeviceCatalog } from '../platform/useDeviceCatalog'
import { ProjectExecutionEnvironments } from './ProjectExecutionEnvironments'
import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import { ProjectAgentConfiguration } from '../project-agent-config/ProjectAgentConfiguration'
import { RuntimeConfigurationContext } from '../runtime-profile/context'
import { ProjectAgentPages } from '../platform/ProjectAgentPages'
import type { CollaborationPlatformHostAdapter } from '../platform/types'
import { ProjectSettingsShell } from './ProjectSettingsShell'
import { createProjectParticipantSections, projectAiSettingsGroup } from './projectSettingsSections'

const device = {
  id: 'runner-1',
  device_id: 1,
  name: 'Project runner',
  status: 'online',
  kind: 'local_device',
  owner_type: 'user',
  owner_id: '1',
  owner_name: 'Owner',
  coding_tools: [],
} as CollaborationExecutionEnvironment
const project = {
  id: 'project-1',
  workspace_id: 'workspace-1',
  version: 1,
  access_role: 'Owner',
} as CollaborationProject
const translate = createCollaborationTranslator('zh-CN')
const prefix = 'collaboration-project-execution-environment'
let root: Root
let container: HTMLDivElement

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function apiFor(
  list: SharedWorkspaceApi['projects']['listExecutionEnvironments'] = vi.fn(async () => [device])
) {
  return {
    projects: { listExecutionEnvironments: list },
    workspaces: { listExecutionEnvironments: vi.fn(async () => []) },
    resources: {
      devices: { cloud: vi.fn(async () => []) },
      list: vi.fn(async () => ({ agents: [], execution_environments: [] })),
    },
    gitRepositories: { list: vi.fn(async () => []), listBranches: vi.fn(async () => []) },
  } as unknown as SharedWorkspaceApi
}

async function render(api: SharedWorkspaceApi, selectedProject = project) {
  if (!container) {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  }
  await act(async () =>
    root.render(
      <ProjectExecutionEnvironments api={api} project={selectedProject} translate={translate} />
    )
  )
}

const element = (suffix: string) =>
  container.querySelector<HTMLElement>(`[data-testid="${prefix}${suffix}"]`)

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = undefined!
  vi.unstubAllGlobals()
})

describe('project issue delegation', () => {
  it('uses the project directory to distinguish a grant from membership, and skips it for viewers', async () => {
    const api = apiFor()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const delegateIssue = vi.fn()
    const list = vi.fn(async () =>
      [41, 42, 43, 44].map(id => ({
        id: String(id),
        name: 'Agent ' + id,
        wegent_team_id: id,
        canUse: id !== 44,
        canEdit: id === 44,
        unavailableReason: id === 44 ? 'resource_authorization_revoked' : null,
        status: id === 43 ? 'archived' : 'active',
      }))
    )
    const resources = vi.fn(async () => ({
      agents: [41, 42, 43, 44].map(id => ({
        id: String(id),
        team_id: id,
        name: 'Agent ' + id,
        owner_type: 'user',
        owner_id: '8',
        shared: true,
        canDelegate: id !== 42,
        status: 'available',
        location: 'cloud',
      })),
      execution_environments: [],
    }))
    const update = vi.fn()
    Object.assign(api, { agents: { list, update }, resources: { list: resources } })
    const configuration: ProjectAgentConfigurationHost = {
      renderDialog: () => null,
      renderAgentCreator: ({ projectId, namespace, onClose }) => (
        <button data-testid="host-cloud-creator" onClick={onClose}>
          {projectId}/{namespace}
        </button>
      ),
      renderLocalAgentCreator: () => {
        throw Error('Cloud projects must not open the local creator')
      },
    }
    const host = {
      projectAgentConfiguration: configuration,
      currentUser: { id: 7, name: 'Maintainer' },
      delegateIssue,
    } as unknown as CollaborationPlatformHostAdapter
    const roster = (access_role: 'Owner' | 'Viewer') => (
      <ProjectAgentPages
        locale="zh-CN"
        host={host}
        api={api}
        workspaces={[]}
        isCurrent={() => true}
      >
        <ProjectAgentConfiguration
          host={configuration}
          api={api}
          project={{
            ...project,
            project_store: 'backend',
            workspace_access_role: 'Owner',
            access_role,
            task_provider: 'local',
          }}
          translate={translate}
          onError={vi.fn()}
        />
      </ProjectAgentPages>
    )
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    const find = (id: string) =>
      container.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')
    await act(async () => root.render(roster('Owner')))
    expect(resources).toHaveBeenCalledWith({ market: true, projectId: project.id })
    await act(async () => find('project-agent-create')!.click())
    expect(find('host-cloud-creator')?.textContent).toBe('project-1/default')
    expect(find('project-agent-dialog')).toBeNull()
    await act(async () => find('host-cloud-creator')!.click())
    expect(find('project-agent-status-41')?.textContent).toBe('可委托')
    expect(find('project-agent-status-42')?.textContent).toBe('已加入')
    expect(find('project-agent-unavailable-43')?.textContent).toBe('已停用')
    const menuItem = (id: string) =>
      document.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')
    await act(async () => find('project-agent-actions-44')!.click())
    expect(menuItem('project-agent-delegate-44')).toBeNull()
    await act(async () => menuItem('project-agent-reactivate-44')!.click())
    expect(update).not.toHaveBeenCalled()
    await act(async () => menuItem('project-agent-change-status-cancel')!.click())
    expect(update).not.toHaveBeenCalled()
    await act(async () => find('project-agent-profile-41')!.click())
    await act(async () => find('project-agent-profile-delegate-41')!.click())
    expect(delegateIssue).toHaveBeenCalledWith({ kind: 'agent', id: 41 }, project.id)
    await act(async () => root.render(roster('Viewer')))
    expect(find('project-agent-create')).toBeNull()
    expect(find('project-agent-profile-delegate-41')).toBeNull()
    expect(find('project-agent-status-41')?.textContent).toBe('已加入')
    await act(async () => find('project-agent-actions-44')!.click())
    expect(menuItem('project-agent-reactivate-44')).toBeNull()
    expect(resources).toHaveBeenCalledOnce()
  })
})

describe('execution environment settings loading', () => {
  it.each(['local', 'cloud'] as const)(
    'loads %s devices without opening the roster, then uses the scoped editor from Members',
    async location => {
      const api = apiFor()
      api.projects.location = location
      const target: CollaborationProject = {
        ...project,
        project_store: location === 'local' ? 'local' : 'backend',
      }
      const list = vi.fn(async () => [
        {
          id: 'agent-1',
          name: 'Agent',
          runtime: 'codex',
          canEdit: true,
          executionPolicy: { mode: 'fixed', environment_id: device.id },
          modelPolicy: { mode: 'user_select' },
          model: 'stale-model',
        },
      ])
      Object.assign(api, {
        agents: { list },
        automationExecutionCatalog: { load: vi.fn() },
        runtimeProfiles: {},
      })
      const consumed = vi.fn()
      const openDefault = vi.fn()
      const settings = (project: CollaborationProject, section = 'environments') => (
        <ProjectAgentPages
          locale="zh-CN"
          workspaces={[]}
          host={{} as CollaborationPlatformHostAdapter}
          api={api}
          isCurrent={() => true}
        >
          <RuntimeConfigurationContext.Provider value={openDefault}>
            <ProjectSettingsShell
              ariaLabel="Settings"
              selectedSectionId={section}
              sections={[
                ...createProjectParticipantSections({
                  testIdPrefix: 'settings',
                  translate,
                  agentsContent: (
                    <ProjectAgentConfiguration
                      api={api}
                      project={project}
                      translate={translate}
                      openComposerRequestId={section === 'environments' ? 1 : undefined}
                      onOpenComposerRequestConsumed={consumed}
                      onError={vi.fn()}
                      host={{
                        renderDialog: () => null,
                        renderProjectAgentEditor: ({ resourceId, projectId }) => (
                          <div data-testid="bound-editor">
                            {projectId}/{resourceId}
                          </div>
                        ),
                      }}
                    />
                  ),
                  membersContent: null,
                }),
                {
                  id: 'environments',
                  label: 'Environments',
                  group: projectAiSettingsGroup(translate),
                  testId: 'settings-environments',
                  content: (
                    <ProjectExecutionEnvironments
                      api={api}
                      project={project}
                      translate={translate}
                    />
                  ),
                },
              ]}
            />
          </RuntimeConfigurationContext.Provider>
        </ProjectAgentPages>
      )
      container = document.createElement('div')
      document.body.append(container)
      root = createRoot(container)
      const find = (id: string) =>
        container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      await act(async () => root.render(settings(target)))
      expect(list).not.toHaveBeenCalled()
      expect(find('project-agent-config')).toBeNull()
      expect(consumed).not.toHaveBeenCalled()
      expect(api.projects.listExecutionEnvironments).toHaveBeenCalledOnce()
      expect(api.resources!.list).not.toHaveBeenCalled()
      expect(api.automationExecutionCatalog!.load).not.toHaveBeenCalled()
      expect(Boolean(element('-add'))).toBe(location === 'cloud')
      expect(find('project-run-settings-default')).toBeNull()
      expect(openDefault).not.toHaveBeenCalled()
      await act(async () => root.render(settings(target, 'members')))
      const details = find('project-agent-row-agent-1')!.textContent
      expect(details).toContain(device.name)
      expect(details).toContain('委托时选择')
      expect(details).not.toContain('stale-model')
      await act(async () => find('project-agent-profile-agent-1')!.click())
      await act(async () => find('project-agent-profile-edit-agent-1')!.click())
      expect(find('bound-editor')!.textContent).toBe('project-1/agent-1')
      await act(async () => root.render(settings({ ...target, access_role: 'Viewer' }, 'members')))
      await act(async () => find('project-agent-profile-agent-1')!.click())
      expect(find('project-agent-profile-edit-agent-1')).toBeNull()
      expect(find('bound-editor')).toBeNull()
      expect(find('project-run-settings-default')).toBeNull()
    }
  )

  it('reuses the device page snapshot across scoped APIs without granting local placeholder IDs', async () => {
    const api = apiFor()
    const registered = { ...device, id: 'registered-22', device_id: 22, device_key: 'runtime-22' }
    const cloud = vi.fn(async () => [registered])
    api.resources!.devices = {
      local: vi.fn(async () => [{ ...device, device_key: 'runtime-22' }]),
      cloud,
    }
    function DevicePage() {
      const catalog = useDeviceCatalog(api, true)
      return <div>{catalog.items.map(item => item.id).join(',')}</div>
    }
    await render(api)
    await act(async () => root.render(<DevicePage />))
    expect(container.textContent).toBe('registered-22')
    const pending = deferred<CollaborationExecutionEnvironment[]>()
    cloud.mockImplementation(() => pending.promise)
    await render({
      ...api,
      projects: { ...api.projects },
      resources: { ...api.resources!, devices: { cloud } },
    })
    await act(async () => element('-add')!.click())
    expect(element('-candidate-22')).not.toBeNull()
    expect(element('-candidate-1')).toBeNull()
    expect(element('-picker-loading')).toBeNull()
    expect(api.resources!.list).not.toHaveBeenCalled()
    await act(async () => pending.resolve([]))
    expect(element('-candidate-22')).toBeNull()
  })

  it('uses local candidates for a local project even while cloud discovery cannot finish', async () => {
    const api = apiFor(vi.fn(async () => []))
    api.resources!.devices = {
      local: vi.fn(async () => [device]),
      cloud: vi.fn(() => new Promise(() => {})),
    }
    await render(api, { ...project, project_store: 'local' })
    await act(async () => element('-add')!.click())
    expect(element('-candidate-1')).not.toBeNull()
    expect(element('-picker-loading')).toBeNull()
    expect(api.resources!.devices.cloud).not.toHaveBeenCalled()
    expect(api.resources!.list).not.toHaveBeenCalled()
  })

  it('renders personal candidates before shared devices and does not reuse another account catalog', async () => {
    const api = apiFor(vi.fn(async () => []))
    const shared = deferred<CollaborationExecutionEnvironment[]>()
    api.workspaces!.listExecutionEnvironments = vi.fn(() => shared.promise)
    api.resources!.devices.cloud = vi.fn(async () => [device])
    await render(api)
    await act(async () => element('-add')!.click())
    expect(element('-candidate-1')).not.toBeNull()
    expect(element('-picker-loading')).toBeNull()
    await act(async () => shared.resolve([{ ...device, id: 'shared-2', device_id: 2 }]))
    expect(element('-candidate-2')).not.toBeNull()
    const nextSession = apiFor(vi.fn(async () => []))
    nextSession.resources!.devices.cloud = vi.fn(() => new Promise(() => {}))
    await render(nextSession)
    expect(element('-candidate-1')).toBeNull()
    expect(element('-candidate-2')).toBeNull()
    expect(element('-picker-loading')).not.toBeNull()
  })

  it('renders assigned runners independently and requests optional catalogs only when opened', async () => {
    const slow = deferred<CollaborationExecutionEnvironment[]>()
    const api = apiFor()
    api.workspaces!.listExecutionEnvironments = vi.fn(() => slow.promise)
    await render(api)
    expect(element('-1')?.textContent).toContain('Project runner')
    expect(element('-1')?.textContent).not.toContain('项目直接添加')
    expect(element('-loading')).toBeNull()
    expect(api.resources!.list).not.toHaveBeenCalled()
    expect(api.gitRepositories!.list).not.toHaveBeenCalled()
    await act(async () => element('-add')!.click())
    expect(api.resources!.devices.cloud).toHaveBeenCalledOnce()
    expect(api.resources!.list).not.toHaveBeenCalled()
    expect(element('-1')).not.toBeNull()
    expect(element('-picker-loading')).not.toBeNull()
    await act(async () => slow.resolve([device]))
    expect(element('-picker-loading')).toBeNull()
    expect(element('-1')?.textContent).toContain('分组共享')
  })

  it('shows an initial failure with retry without claiming that the device pool is empty', async () => {
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('Access denied'))
      .mockResolvedValueOnce([device])
    const api = apiFor(list)
    await render(api)
    expect(element('s-error')?.textContent).toContain('无法连接服务，请检查连接后重试。')
    expect(element('-loading')).toBeNull()
    expect(container.textContent).not.toContain('尚未添加')
    await act(async () => element('-retry')!.click())
    expect(element('-1')).not.toBeNull()
    expect(element('s-error')).toBeNull()
  })

  it('keeps assigned runners visible when the optional candidate catalog fails and can retry it', async () => {
    const api = apiFor()
    const shared = deferred<CollaborationExecutionEnvironment[]>()
    api.workspaces!.listExecutionEnvironments = vi.fn(() => shared.promise)
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('Catalog unavailable'))
      .mockResolvedValueOnce([{ ...device, id: 'runner-2', device_id: 2 }])
    api.resources!.devices.cloud = list
    await render(api)
    await act(async () => element('-add')!.click())
    expect(element('-1')).not.toBeNull()
    expect(element('-picker-error')?.textContent).toContain('无法连接服务，请检查连接后重试。')
    expect(element('-picker')?.textContent).not.toContain('没有可添加')
    expect((element('-picker-retry') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => element('-picker-retry')!.click())
    expect(element('-picker-error')).toBeNull()
    expect(element('-candidate-2')).not.toBeNull()
    await act(async () => shared.resolve([]))
  })

  it('shows cached rows immediately on reopening and applies a successful empty refresh', async () => {
    const list = vi.fn(async () => [device])
    const api = apiFor(list)
    await render(api)
    await act(async () => root.render(null))
    const refresh = deferred<CollaborationExecutionEnvironment[]>()
    list.mockImplementation(() => refresh.promise)
    await render(api)
    expect(element('-1')).not.toBeNull()
    expect(element('-loading')).toBeNull()
    expect((element('-add') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => refresh.resolve([]))
    expect(element('-1')).toBeNull()
    expect(container.textContent).toContain('尚未添加')
  })

  it('preserves cached devices on refresh failure and exposes retry beside the list', async () => {
    const list = vi.fn(async () => [device])
    const api = apiFor(list)
    await render(api)
    await act(async () => root.render(null))
    list.mockRejectedValueOnce(new Error('Connection lost'))
    await render(api)
    expect(element('-1')).not.toBeNull()
    expect(element('s-error')?.textContent).toContain('无法连接服务，请检查连接后重试。')
    list.mockResolvedValue([{ ...device, status: 'offline' }])
    await act(async () => element('-retry')!.click())
    expect(element('-1')?.textContent).toContain('离线')
    expect(element('s-error')).toBeNull()
  })

  it('isolates scopes and ignores late responses from another project', async () => {
    const old = deferred<CollaborationExecutionEnvironment[]>()
    const list = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce([{ ...device, name: 'Second project' }])
    const api = apiFor(list)
    await render(api)
    expect(element('-loading')).not.toBeNull()
    await render(api, { ...project, id: 'project-2' })
    await act(async () => old.resolve([device]))
    expect(container.textContent).toContain('Second project')
    expect(container.textContent).not.toContain('Project runner')
    const nextSession = apiFor(vi.fn(() => new Promise(() => {})))
    await render(nextSession)
    expect(container.textContent).not.toContain('Second project')
    expect(element('-loading')).not.toBeNull()
  })

  it('does not fetch again when only the translation callback changes', async () => {
    const list = vi.fn(async () => [device])
    const api = apiFor(list)
    await render(api)
    await act(async () =>
      root.render(
        <ProjectExecutionEnvironments
          api={api}
          project={project}
          translate={createCollaborationTranslator('en')}
        />
      )
    )
    expect(list).toHaveBeenCalledOnce()
    expect(element('-1')).not.toBeNull()
  })

  it('deduplicates concurrent subscribers and keeps successful edits ahead of old reads', async () => {
    const response = deferred<CollaborationExecutionEnvironment[]>()
    const list = vi.fn(() => response.promise)
    const api = apiFor(list)
    function Probe() {
      const state = useExecutionEnvironmentList(api, 'project', 'project-1')
      return (
        <button data-testid="add-runner" onClick={() => state.update(() => [device])}>
          {state.items?.map(item => item.name).join(',') ?? 'pending'}
        </button>
      )
    }
    container = document.createElement('div')
    root = createRoot(container)
    await act(async () =>
      root.render(
        <>
          <Probe />
          <Probe />
        </>
      )
    )
    expect(list).toHaveBeenCalledOnce()
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click())
    await act(async () => response.resolve([]))
    expect(container.textContent).toBe('Project runnerProject runner')
  })
})
