// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { sdkSelectValue } from '../../../../../packages/collaboration/src/test/selectControl'
import type {
  CollaborationGroup,
  CollaborationHostAdapter,
  CollaborationProject,
  SharedWorkspaceApi,
} from '@wegent/collaboration'

import { AgentProjectTeams } from '../../../../../packages/collaboration/src/platform/AgentProjectTeams'
import type { CollaborationPlatformHostAdapter } from '@wegent/collaboration'
import { CollaborationApp } from '@wegent/collaboration'
jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@/components/ui/dropdown', () => ({
  DropdownMenu: ({
    children,
    onOpenChange,
  }: {
    children: React.ReactNode
    onOpenChange?: (open: boolean) => void
  }) => <div onClick={() => onOpenChange?.(true)}>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const project: CollaborationProject = {
  id: 'project-1',
  workspace_id: 'workspace-1',
  workspace_access_role: 'Owner',
  public_id: 'AUTO',
  project_key: 'AUTO',
  name: '自动化共享项目',
  description: '',
  project_store: 'backend',
  task_provider: 'native',
  provider_config: {},
  created_by_user_id: 1,
  current_user_id: 1,
  access_role: 'Owner',
  status: 'active',
  tags: [],
  version: 1,
  created_at: '2026-09-10T00:00:00Z',
  updated_at: '2026-09-10T00:00:00Z',
}

const workspaceGroup: CollaborationGroup = {
  id: 'group-1',
  workspace_id: 'workspace-1',
  owner_type: 'workspace',
  owner_id: 'workspace-1',
  name: '空间交付组',
  description: '',
  leader: {
    kind: 'agent',
    id: 'agent-1',
    responsibility: '负责拆解、分配并收敛项目 Issue',
  },
  members: [{ kind: 'agent', id: 'agent-1', responsibility: '负责处理项目 Issue' }],
  coordination_mode: 'manager',
  stages: [],
  version: 1,
  created_by_user_id: 1,
  created_at: '2026-09-14T00:00:00Z',
  updated_at: '2026-09-14T00:00:00Z',
}

describe('CollaborationApp project collaboration groups', () => {
  function projectApi({
    workspaceGroups = [workspaceGroup],
    projectGroups = [],
    addCollaborationGroup = jest.fn(),
    createCollaborationGroup = jest.fn(),
    automations = {} as NonNullable<SharedWorkspaceApi['automations']>,
  }: {
    workspaceGroups?: CollaborationGroup[]
    projectGroups?: CollaborationGroup[]
    addCollaborationGroup?: jest.Mock
    createCollaborationGroup?: jest.Mock
    automations?: NonNullable<SharedWorkspaceApi['automations']>
  } = {}) {
    return {
      workspaces: {
        list: jest.fn().mockResolvedValue([{ id: project.workspace_id }]),
        listCollaborationGroups: jest.fn().mockResolvedValue(workspaceGroups),
        listAgents: jest.fn().mockResolvedValue([]),
        listMembers: jest.fn().mockResolvedValue([]),
        listExecutionEnvironments: jest.fn().mockResolvedValue([]),
      },
      resources: {
        devices: { cloud: jest.fn().mockResolvedValue([]) },
        list: jest.fn().mockResolvedValue({
          agents: [],
          execution_environments: [],
        }),
      },
      projects: {
        get: jest.fn().mockResolvedValue(project),
        update: jest.fn().mockResolvedValue(project),
        listExecutionEnvironments: jest.fn().mockResolvedValue([]),
        listCollaborationGroups: jest.fn().mockResolvedValue(projectGroups),
        addCollaborationGroup,
        createCollaborationGroup,
        removeCollaborationGroup: jest.fn(),
      },
      issues: {
        getBoardSnapshot: jest.fn().mockResolvedValue({
          items: [],
          members: [],
          agents: [{ id: 'agent-binding-1', team_id: 12, name: '代码智能体' }],
          taskBindings: [],
        }),
        update: jest.fn(),
      },
      members: {
        list: jest.fn().mockResolvedValue([]),
        searchUsers: jest.fn().mockResolvedValue([]),
        add: jest.fn(),
        update: jest.fn(),
        remove: jest.fn(),
      },
      agents: {
        list: jest.fn().mockResolvedValue([
          {
            id: 'agent-binding-1',
            name: '代码智能体',
            runtime: 'codex',
            status: 'active',
            version: 1,
          },
        ]),
      },
      automations,
      incomingHooks: {
        catalog: jest.fn().mockResolvedValue([]),
      },
    } as unknown as SharedWorkspaceApi
  }

  function automationHost(): CollaborationHostAdapter {
    return {
      capabilities: {
        automation: true,
        dingtalkAitable: false,
      },
      location: {
        projectId: project.id,
        issueId: null,
        view: 'manage',
      },
      navigate: jest.fn(),
    }
  }

  async function renderProject(api: SharedWorkspaceApi) {
    await act(async () => {
      render(
        <CollaborationApp api={api} host={automationHost()} locale="zh-CN" pollIntervalMs={0} />
      )
    })
  }

  async function openTeamRoles(api: SharedWorkspaceApi) {
    const onProjectChanged = jest.fn()
    await act(async () => {
      render(
        <AgentProjectTeams
          api={api}
          locale="zh-CN"
          host={{ currentUser: { id: 1, name: 'Owner' } } as CollaborationPlatformHostAdapter}
          projects={[project]}
          workspaces={[]}
          projectId={project.id}
          onProjectChanged={onProjectChanged}
          onSelect={jest.fn()}
          onBack={jest.fn()}
        />
      )
    })
    return onProjectChanged
  }

  it('adds a workspace collaboration group to the project', async () => {
    const addCollaborationGroup = jest.fn().mockResolvedValue(workspaceGroup)
    const api = projectApi({ addCollaborationGroup })

    const updatedProject = { ...project, version: 2 }
    jest.mocked(api.projects.get).mockResolvedValue(updatedProject)
    const onProjectChanged = await openTeamRoles(api)
    await act(async () => {
      fireEvent.click(await screen.findByTestId('collaboration-group-add-group-1'))
    })
    await waitFor(() =>
      expect(addCollaborationGroup).toHaveBeenCalledWith(project.id, workspaceGroup.id)
    )
    await waitFor(() => expect(onProjectChanged).toHaveBeenCalledWith(updatedProject))
    expect(api.workspaces?.listCollaborationGroups).toHaveBeenCalledWith(project.workspace_id)
    expect(api.workspaces?.list).not.toHaveBeenCalled()
  })

  it('creates a project-owned collaboration group', async () => {
    const createCollaborationGroup = jest.fn().mockImplementation(async (_projectId, input) => ({
      ...workspaceGroup,
      id: 'project-group-1',
      owner_type: 'project',
      owner_id: project.id,
      name: input.name,
    }))
    const api = projectApi({
      workspaceGroups: [],
      createCollaborationGroup,
    })

    await openTeamRoles(api)
    fireEvent.click(await screen.findByTestId('collaboration-group-open-create'))
    fireEvent.change(await screen.findByTestId('collaboration-group-name'), {
      target: { value: '项目交付组' },
    })
    fireEvent.change(screen.getByTestId('collaboration-group-description'), {
      target: { value: '持续检查并处理项目 Issue' },
    })
    fireEvent.click(screen.getByTestId('collaboration-group-create-add-members'))
    fireEvent.click(
      await screen.findByTestId('collaboration-group-create-member-agent-agent-binding-1')
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('collaboration-group-create'))
    })

    await waitFor(() =>
      expect(createCollaborationGroup).toHaveBeenCalledWith(project.id, expect.anything())
    )
    const savedInput = createCollaborationGroup.mock.calls.at(-1)?.[1]
    expect(savedInput).toMatchObject({
      name: '项目交付组',
      description: '持续检查并处理项目 Issue',
      leader: { kind: 'agent', id: 'agent-binding-1' },
      members: [{ kind: 'agent', id: 'agent-binding-1' }],
      stages: [],
    })
    expect(savedInput).not.toHaveProperty('policy')
  })

  it('loads human members for a group without requesting a board snapshot', async () => {
    const api = projectApi()
    jest
      .mocked(api.members.list)
      .mockResolvedValue([
        { id: 7, user_id: 7, user_name: '新项目成员', email: '', role: 'Developer' },
      ])
    await openTeamRoles(api)
    fireEvent.click(await screen.findByTestId('collaboration-group-open-create'))
    fireEvent.click(screen.getByTestId('collaboration-group-create-add-members'))
    expect(
      await screen.findByTestId('collaboration-group-create-member-human-7')
    ).toHaveTextContent('新项目成员')
    expect(api.members.list).toHaveBeenCalledWith(project.id)
    expect(api.issues.getBoardSnapshot).not.toHaveBeenCalled()
  })

  it('keeps automatic processing separate from collaboration participants', async () => {
    const api = projectApi()

    await renderProject(api)

    const settings = await screen.findByTestId('project-settings-shell')
    expect(settings).toHaveTextContent('基本信息')
    const navigation = screen.getByRole('navigation', { name: '项目设置' })
    expect(
      Array.from(
        navigation.querySelectorAll('[data-testid^="collaboration-project-settings-"]')
      ).map(element => element.getAttribute('data-testid'))
    ).toEqual([
      'collaboration-project-settings-project',
      'collaboration-project-settings-members',
      'collaboration-project-settings-environments',
      'collaboration-project-settings-automatic-processing',
    ])
    expect(navigation).toHaveTextContent('项目成员')
    expect(navigation).toHaveTextContent('运行安排')
    expect(navigation).toHaveTextContent('自动处理')

    expect(await screen.findByTestId('collaboration-project-agents-page')).toBeInTheDocument()
    expect(screen.queryByTestId('collaboration-project-settings-groups')).not.toBeInTheDocument()
    expect(screen.queryByTestId('collaboration-project-groups-page')).not.toBeInTheDocument()
    expect(api.projects.listCollaborationGroups).not.toHaveBeenCalled()
    expect(screen.getByTestId('collaboration-project-settings-members')).toHaveAttribute(
      'aria-current',
      'page'
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('collaboration-project-settings-automatic-processing'))
    })
    expect(
      await screen.findByTestId('collaboration-project-automatic-processing-page')
    ).toBeInTheDocument()
    expect(screen.queryByTestId('collaboration-project-agents-page')).not.toBeInTheDocument()
    expect(screen.queryByTestId('collaboration-project-groups-page')).not.toBeInTheDocument()
  })

  it('edits common schedules without exposing Cron as the primary control', async () => {
    const create = jest.fn().mockResolvedValue({})
    const api = projectApi({
      automations: {
        list: jest.fn().mockResolvedValue([]),
        create,
        migrateWorkflow: jest.fn(),
        update: jest.fn(),
        remove: jest.fn(),
        runNow: jest.fn(),
        listRuns: jest.fn().mockResolvedValue([]),
        cancelRun: jest.fn(),
        retryRun: jest.fn(),
      },
    })

    await renderProject(api)

    await act(async () => {
      fireEvent.click(screen.getByTestId('collaboration-project-settings-automatic-processing'))
    })
    fireEvent.click(await screen.findByTestId('automatic-processing-create'))
    fireEvent.click(screen.getByTestId('automatic-processing-trigger-schedule'))

    expect(
      await sdkSelectValue(screen.getByTestId('automatic-processing-schedule-frequency'))
    ).toBe('weekdays')
    expect(screen.getByTestId('automatic-processing-schedule-time')).toHaveValue('09:00')
    expect(screen.getByTestId('automatic-processing-preview')).toHaveTextContent('周一至周五 09:00')
    expect(screen.getByTestId('automatic-processing-workday-only')).not.toBeChecked()
    fireEvent.click(screen.getByTestId('automatic-processing-workday-only'))

    await sdkSelectValue(screen.getByTestId('automatic-processing-schedule-frequency'), 'weekly')
    await sdkSelectValue(screen.getByTestId('automatic-processing-schedule-weekday'), '3')
    fireEvent.change(screen.getByTestId('automatic-processing-schedule-time'), {
      target: { value: '14:30' },
    })

    expect(screen.getByTestId('automatic-processing-preview')).toHaveTextContent('每周三 14:30')
    await act(async () => {
      fireEvent.click(screen.getByTestId('automatic-processing-save'))
    })

    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({
          cronExpression: '30 14 * * 3',
          workdayOnly: true,
          timezone: 'Asia/Shanghai',
          triggerType: 'schedule',
        })
      )
    )
  })
})
