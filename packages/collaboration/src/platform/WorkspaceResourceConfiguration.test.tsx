import { sdkSelectValue, sdkSelectItems } from '../test/selectControl'
// @vitest-environment jsdom

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { Activity, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  CollaborationAgent,
  CollaborationGroup,
  CollaborationMember,
  CollaborationWorkspace,
  CollaborationWorkspaceMember,
} from '../types'
import { createSharedWorkspaceHttpApi } from '../http-api/createSharedWorkspaceHttpApi'
import { WorkspaceMembersConfiguration } from './WorkspaceMembersConfiguration'
import { ProjectSettingsShell } from '../project-manage/ProjectSettingsShell'
import {
  RetainedProjectSettingsPages,
  type ProjectSettingsPagesProps,
} from '../project-manage/ProjectSettingsPages'

const RetainedPages = (props: ProjectSettingsPagesProps) => (
  <RetainedProjectSettingsPages {...props} boundary={Activity} />
)
import {
  WorkspaceCollaborationGroupsConfiguration,
  type WorkspaceResourceCommands,
} from './WorkspaceResourceConfiguration'

const codexAgent: CollaborationAgent = {
  id: 'agent-1',
  team_id: 1,
  name: 'Codex',
  runtime: 'codex',
}

const claudeAgent: CollaborationAgent = {
  id: 'agent-2',
  team_id: 2,
  name: 'Claude Code',
  runtime: 'claude_code',
}

const humanMember: CollaborationMember = {
  id: 7,
  user_id: 7,
  user_name: 'Alice',
  email: 'alice@example.com',
  role: 'Developer',
}

const group: CollaborationGroup = {
  id: 'group-1',
  workspace_id: 'workspace-1',
  owner_type: 'project',
  owner_id: 'project-1',
  name: 'Delivery team',
  description: '负责产品交付',
  instructions: '实现工作应该 @Codex 来完成',
  leader: { kind: 'agent', id: '1', responsibility: 'Lead' },
  members: [
    { kind: 'agent', id: '1', responsibility: 'Implement' },
    { kind: 'agent', id: '2', responsibility: 'Review' },
  ],
  coordination_mode: 'manager',
  stages: [
    {
      id: 'stage-1',
      name: 'Review',
      description: '',
      assignee: { kind: 'agent', id: '2', responsibility: 'Review' },
    },
  ],
  execution_requirements: {
    required_tags: ['macos'],
  },
  version: 1,
  created_by_user_id: 1,
  created_at: '2026-09-14T00:00:00Z',
  updated_at: '2026-09-14T00:00:00Z',
}

describe('WorkspaceCollaborationGroupsConfiguration', () => {
  let container: HTMLDivElement
  let root: Root
  let commands: WorkspaceResourceCommands

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    commands = {
      searchUsers: vi.fn(async () => []),
      addMember: vi.fn(),
      updateMember: vi.fn(),
      removeMember: vi.fn(),
      createCollaborationGroup: vi.fn(),
      updateCollaborationGroup: vi.fn(async () => group),
      removeCollaborationGroup: vi.fn(async () => undefined),
    }
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  function byTestId<T extends HTMLElement>(testId: string) {
    return container.querySelector<T>(`[data-testid="${testId}"]`)!
  }

  async function click(element: HTMLElement) {
    await act(async () => {
      element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Radix restores focus in a zero-delay timer when a popover unmounts.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }

  it('keeps independent sections and rule drafts when returning from another settings page', async () => {
    const renderSettings = (selectedSectionId: string) =>
      act(async () =>
        root.render(
          <ProjectSettingsShell
            pageRenderer={RetainedPages}
            ariaLabel="Settings"
            selectedSectionId={selectedSectionId}
            sections={[
              {
                id: 'groups',
                label: 'Groups',
                testId: 'nav-groups',
                content: (
                  <WorkspaceCollaborationGroupsConfiguration
                    groups={[{ ...group }]}
                    members={[humanMember]}
                    agents={[codexAgent, claudeAgent]}
                    locale="en"
                    commands={commands}
                    canManage
                    initialSelectedGroupId={group.id}
                  />
                ),
              },
              {
                id: 'environment',
                label: 'Environment',
                testId: 'nav-environment',
                content: <p>Environment settings</p>,
              },
            ]}
          />
        )
      )
    await renderSettings('groups')
    await click(byTestId('collaboration-group-detail-tab-rules'))
    expect(byTestId('collaboration-group-detail-tab-members').getAttribute('aria-expanded')).toBe(
      'true'
    )
    await change(byTestId('collaboration-group-detail-instructions'), 'Keep my unfinished rules')
    await renderSettings('environment')
    await renderSettings('groups')
    expect(byTestId<HTMLTextAreaElement>('collaboration-group-detail-instructions').value).toBe(
      'Keep my unfinished rules'
    )
    expect(byTestId('collaboration-group-detail-tab-rules').getAttribute('aria-expanded')).toBe(
      'true'
    )
    expect(byTestId('collaboration-group-save-status').textContent).toBe('Unsaved changes')
    await click(byTestId('collaboration-group-detail-discard'))
    expect(byTestId<HTMLTextAreaElement>('collaboration-group-detail-instructions').value).toBe(
      group.instructions
    )
    expect(byTestId('collaboration-group-save-status').textContent).toBe('Configuration saved')
    expect(commands.updateCollaborationGroup).not.toHaveBeenCalled()
  })

  it('requires an explicit choice before discarding a group draft on return', async () => {
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[group]}
          members={[humanMember]}
          agents={[codexAgent, claudeAgent]}
          locale="en"
          commands={commands}
          canManage
          initialSelectedGroupId={group.id}
        />
      )
    )
    await change(byTestId('collaboration-group-detail-name'), 'Unfinished name')
    await click(byTestId('collaboration-group-detail-back'))
    expect(byTestId('collaboration-group-unsaved-dialog')).not.toBeNull()
    await click(byTestId('collaboration-group-unsaved-cancel'))
    expect(byTestId<HTMLInputElement>('collaboration-group-detail-name').value).toBe(
      'Unfinished name'
    )
    await click(byTestId('collaboration-group-detail-back'))
    await click(byTestId('collaboration-group-unsaved-confirm'))
    await click(byTestId('collaboration-group-manage-' + group.id))
    expect(byTestId<HTMLInputElement>('collaboration-group-detail-name').value).toBe(group.name)
    expect(commands.updateCollaborationGroup).not.toHaveBeenCalled()
  })

  it('keeps collaboration group membership read-only without management access', async () => {
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[group]}
          members={[humanMember]}
          agents={[codexAgent, claudeAgent]}
          locale="en"
          commands={commands}
          canManage={false}
          initialSelectedGroupId={group.id}
        />
      )
    )
    expect(byTestId('collaboration-group-detail-save')).toBeNull()
    expect(byTestId('collaboration-group-create-add-members')).toBeNull()
    expect(
      byTestId<HTMLTextAreaElement>('collaboration-group-create-responsibility-agent-2').disabled
    ).toBe(true)
    expect(byTestId('collaboration-group-remove-member-agent-2')).toBeNull()
    expect(commands.updateCollaborationGroup).not.toHaveBeenCalled()
  })

  async function change(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string
  ) {
    if (!(element instanceof HTMLInputElement) && element.getAttribute('role') === 'combobox')
      return sdkSelectValue(element, value)
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set
      setter?.call(element, value)
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('shows Viewer workspace members with the correct role', async () => {
    const workspace: CollaborationWorkspace = {
      id: 'workspace-1',
      location: 'cloud',
      name: 'Shared space',
      description: '',
      namespace: 'default',
      access_role: 'Owner',
      member_count: 1,
      agent_count: 0,
      execution_environment_count: 0,
      project_count: 0,
      created_by_user_id: 1,
      version: 1,
      created_at: '2026-09-24T00:00:00Z',
      updated_at: '2026-09-24T00:00:00Z',
    }
    const viewer: CollaborationWorkspaceMember = {
      ...humanMember,
      role: 'Viewer',
    }
    await act(async () =>
      root.render(
        <WorkspaceMembersConfiguration
          workspace={workspace}
          members={[viewer]}
          locale="zh-CN"
          commands={commands}
        />
      )
    )

    const role = byTestId<HTMLSelectElement>('collaboration-workspace-member-role-7')
    expect(await sdkSelectValue(role)).toBe('Viewer')
    expect(role.textContent).toBe('只读成员')
    await click(byTestId('collaboration-workspace-member-invite'))
    expect(
      (await sdkSelectItems(byTestId('collaboration-workspace-member-invite-role'))).find(
        option => option.value === 'Viewer'
      )
    ).toBeDefined()
  })

  it('adds the current user by default and labels them as me', async () => {
    commands.createCollaborationGroup = vi.fn(async () => group)
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[]}
          members={[humanMember]}
          agents={[]}
          locale="zh-CN"
          currentUserId={humanMember.user_id}
          commands={commands}
          canManage
          initialCreateOpen
        />
      )
    )

    expect(container.textContent).toContain('我')
    expect(container.textContent).not.toContain(humanMember.user_name)
    expect(container.textContent).toContain('负责人接收任务并协调推进，可在成员行切换。')
    expect(byTestId('collaboration-group-leader-human-7')).not.toBeNull()
    expect(byTestId('collaboration-group-create-responsibility-human-7')).toBeNull()
    await change(byTestId<HTMLInputElement>('collaboration-group-name'), '我的协作小组')
    await click(byTestId('collaboration-group-create'))

    expect(commands.createCollaborationGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        leader: { kind: 'human', id: '7', name: 'Alice', responsibility: '' },
        members: [{ kind: 'human', id: '7', name: 'Alice', responsibility: '' }],
      })
    )
  })

  it('keeps the first selected agent as leader when current-user selection is disabled', async () => {
    commands.createCollaborationGroup = vi.fn(async () => group)
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[]}
          members={[humanMember]}
          agents={[codexAgent]}
          locale="zh-CN"
          currentUserId={humanMember.user_id}
          includeCurrentUserByDefault={false}
          commands={commands}
          canManage
          initialCreateOpen
        />
      )
    )
    expect(byTestId('collaboration-group-leader-human-7')).toBeNull()
    await click(byTestId('collaboration-group-create-add-members'))
    expect(byTestId('collaboration-group-create-member-human-7')).not.toBeNull()
    expect(container.textContent).toContain('我')
    await click(byTestId('collaboration-group-create-member-agent-1'))
    await change(byTestId<HTMLInputElement>('collaboration-group-name'), 'Agent team')
    await click(byTestId('collaboration-group-create'))
    expect(commands.createCollaborationGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        leader: { kind: 'agent', id: '1', name: 'Codex', responsibility: '' },
        members: [{ kind: 'agent', id: '1', name: 'Codex', responsibility: '' }],
      })
    )
  })

  it('clears and hides responsibility when a member becomes the leader', async () => {
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[]}
          members={[humanMember]}
          agents={[codexAgent, claudeAgent]}
          locale="zh-CN"
          commands={commands}
          canManage
          initialCreateOpen
        />
      )
    )
    expect(container.querySelector('select[data-testid="collaboration-group-leader"]')).toBeNull()
    await click(byTestId('collaboration-group-create-add-members'))
    expect(byTestId('collaboration-group-create-member-agent-1')).not.toBeNull()
    await click(byTestId('collaboration-group-create-member-human-7'))
    await click(byTestId('collaboration-group-create-member-agent-1'))
    await change(
      byTestId<HTMLTextAreaElement>('collaboration-group-create-responsibility-agent-1'),
      '审查代码'
    )
    await click(byTestId('collaboration-group-leader'))
    await click(byTestId('collaboration-group-leader-agent-1'))
    expect(
      byTestId<HTMLTextAreaElement>('collaboration-group-create-responsibility-human-7').value
    ).toBe('')
    expect(byTestId('collaboration-group-create-responsibility-agent-1')).toBeNull()
    expect(
      container.querySelector('.collaboration-group-roster-item:first-child')?.textContent
    ).toContain('Codex')
    expect(
      container.querySelector('.collaboration-group-roster-item:first-child')?.textContent
    ).toContain('负责人')
    expect(byTestId('collaboration-group-remove-member-agent-1')).toBeNull()
    expect(byTestId('collaboration-group-remove-member-human-7')).not.toBeNull()
    await click(byTestId('collaboration-group-remove-member-human-7'))
    expect(byTestId('collaboration-group-create-responsibility-agent-1')).toBeNull()
    expect(byTestId('collaboration-group-create-responsibility-human-7')).toBeNull()
    commands.createCollaborationGroup = vi.fn(async () => group)
    await change(byTestId<HTMLInputElement>('collaboration-group-name'), '单人小队')
    await click(byTestId('collaboration-group-create'))
    expect(commands.createCollaborationGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        leader: { kind: 'agent', id: '1', name: 'Codex', responsibility: '' },
        members: [{ kind: 'agent', id: '1', name: 'Codex', responsibility: '' }],
      })
    )
  })

  it('searches people and agents and restores keyboard focus on Escape', async () => {
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[]}
          members={[humanMember]}
          agents={[codexAgent, claudeAgent]}
          locale="en"
          commands={commands}
          canManage
          initialCreateOpen
        />
      )
    )
    await click(byTestId('collaboration-group-create-add-members'))
    const search = byTestId<HTMLInputElement>('collaboration-group-members-search')
    await change(search, 'missing')
    expect(container.textContent).toContain('No matching people or agents')
    await change(search, 'alice')
    expect(byTestId('collaboration-group-create-member-agent-2')).toBeNull()
    await act(async () => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(document.activeElement).toBe(search)
    expect(search.getAttribute('aria-activedescendant')).toBe(
      byTestId('collaboration-group-create-member-human-7').id
    )
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(byTestId('collaboration-group-members-search')).not.toBeNull()
    expect(byTestId('collaboration-group-form')).not.toBeNull()
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      )
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(byTestId('collaboration-group-members-search')).toBeNull()
    expect(document.activeElement).toBe(byTestId('collaboration-group-create-add-members'))
  })

  it('keeps the standalone creator isolated from the group collection without a default-Agent action', async () => {
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[group]}
          members={[humanMember]}
          agents={[codexAgent]}
          locale="zh-CN"
          commands={commands}
          canManage
          initialCreateOpen
          showGroupCollection={false}
        />
      )
    )

    expect(container.querySelector(`[data-testid="collaboration-group-${group.id}"]`)).toBeNull()
    expect(container.querySelector('.collaboration-platform-panel')).toBeNull()
    expect(container.querySelector('.collaboration-group-people-editor.is-compact')).toBeTruthy()
    expect(byTestId('collaboration-group-create-close')).toBeTruthy()
    expect(container.querySelector('section[aria-label="负责人"]')).toBeNull()
    await click(byTestId('collaboration-group-create-add-members'))
    expect(byTestId('collaboration-group-members-search')).toBeTruthy()
    expect(byTestId(`collaboration-group-create-member-agent-${codexAgent.team_id}`)).toBeTruthy()
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0)
    expect(byTestId('collaboration-group-agent-action-create-default')).toBeNull()
  })

  it('creates a collaboration group from the lightweight form', async () => {
    commands.createCollaborationGroup = vi.fn(async input => ({
      ...group,
      name: input.name,
      description: input.description ?? '',
      instructions: input.instructions ?? '',
      leader: {
        ...input.leader,
        responsibility: input.leader.responsibility ?? '',
      },
      members: input.members.map(member => ({
        ...member,
        responsibility: member.responsibility ?? '',
      })),
      stages: (input.stages ?? []).map(stage => ({
        ...stage,
        description: stage.description ?? '',
        assignee: stage.assignee
          ? {
              ...stage.assignee,
              responsibility: stage.assignee.responsibility ?? '',
            }
          : null,
      })),
      execution_requirements: {
        required_tags: input.executionRequirements?.requiredTags ?? [],
      },
    }))

    await act(async () => {
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[]}
          members={[humanMember]}
          agents={[codexAgent, claudeAgent]}
          locale="zh-CN"
          commands={commands}
          canManage
        />
      )
    })

    await click(byTestId('collaboration-group-open-create'))
    await change(byTestId<HTMLInputElement>('collaboration-group-name'), '交付小组')
    await click(byTestId('collaboration-group-create-add-members'))
    await click(byTestId('collaboration-group-create-member-human-7'))
    await click(byTestId('collaboration-group-create-member-agent-1'))
    await click(byTestId('collaboration-group-leader'))
    await click(byTestId('collaboration-group-leader-agent-1'))
    expect(byTestId('collaboration-group-create-responsibility-agent-1')).toBeNull()
    await change(
      byTestId<HTMLTextAreaElement>('collaboration-group-create-responsibility-human-7'),
      '代码审查'
    )
    await change(byTestId<HTMLInputElement>('collaboration-group-description'), '负责产品交付')
    await click(byTestId('collaboration-group-create'))

    expect(commands.createCollaborationGroup).toHaveBeenCalledWith({
      name: '交付小组',
      description: '负责产品交付',
      leader: { kind: 'agent', id: '1', name: 'Codex', responsibility: '' },
      members: [
        { kind: 'agent', id: '1', name: 'Codex', responsibility: '' },
        { kind: 'human', id: '7', name: 'Alice', responsibility: '代码审查' },
      ],
      coordinationMode: 'manager',
      instructions: '',
      stages: [],
      executionRequirements: {
        requiredTags: [],
      },
    })
  })

  it('preserves saved names and both leader duties when only the description changes', async () => {
    const savedGroup: CollaborationGroup = {
      ...group,
      leader: { ...group.leader, name: 'Stored leader' },
      members: [
        { ...group.members[0], name: 'Stored leader' },
        { ...group.members[1], name: 'Stored reviewer' },
        {
          kind: 'human',
          id: '7',
          name: 'Stored human',
          responsibility: 'Review',
        },
      ],
    }
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[savedGroup]}
          members={[]}
          agents={[{ ...codexAgent, name: 'Renamed agent' }]}
          locale="zh-CN"
          commands={commands}
          canManage
        />
      )
    )
    await click(byTestId('collaboration-group-manage-group-1'))
    await change(byTestId<HTMLInputElement>('collaboration-group-detail-description'), 'Updated goal')
    await click(byTestId('collaboration-group-detail-save'))

    expect(commands.updateCollaborationGroup).toHaveBeenCalledWith(
      group.id,
      expect.objectContaining({
        description: 'Updated goal',
        leader: savedGroup.leader,
        stages: savedGroup.stages,
        members: expect.arrayContaining([
          savedGroup.members[0],
          expect.objectContaining({ id: '2', name: 'Stored reviewer' }),
          expect.objectContaining({ id: '7', name: 'Stored human' }),
        ]),
      })
    )
  })

  it('keeps legacy Team references and resolves colliding project IDs when editing duties', async () => {
    const model = { runtime: 'codex', provider: 'native', model_id: 'pinned' } as const
    const reviewer = { ...group.members[1], name: 'Reviewer', responsibility: 'Review\nCheck' }
    const stage = { ...group.stages[0], assignee: reviewer, description: 'Check the references' }
    const role = { ...stage, id: 'agent-role-review', description: reviewer.responsibility }
    const unassigned = { ...stage, id: 'publish', assignee: null }
    const saved = {
      ...group,
      members: [group.members[0], { ...reviewer, model_override: model }],
      stages: [stage, role, unassigned],
    }
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[saved]}
          members={[]}
          agents={[
            codexAgent,
            { id: '2', team_id: 3, name: 'Reviewer' },
            { id: '3', team_id: 2, name: 'Other agent' },
          ]}
          locale="en"
          commands={commands}
          projectRoles
          canManage
        />
      )
    )
    expect(byTestId('project-leader-agent:agent-1').textContent).toContain('Reviewer')
    await click(byTestId('collaboration-group-manage-group-1'))
    await click(byTestId('collaboration-group-leader-agent-2'))
    await click(byTestId('collaboration-group-leader-agent-1'))
    const duty = byTestId<HTMLTextAreaElement>('collaboration-group-create-responsibility-agent-2')
    expect(duty.getAttribute('aria-label')).toContain('Reviewer')
    expect(duty.value).toBe(reviewer.responsibility)
    await change(duty, duty.value + ' references')
    expect(duty.value).toBe('Review\nCheck references')
    await change(duty, 'Verify')
    await click(byTestId('collaboration-group-detail-tab-rules'))
    await sdkSelectValue(byTestId('collaboration-group-stage-assignee-publish'), 'agent:2')
    await click(byTestId('collaboration-group-detail-save'))

    const [, patch] = vi.mocked(commands.updateCollaborationGroup!).mock.calls[0]
    const assignee = { ...reviewer, responsibility: 'Verify' }
    expect(patch.leader).toEqual({ ...group.leader, name: 'Codex' })
    expect(patch.members?.[1]).toEqual({ ...assignee, model_override: model })
    expect(patch.stages).toEqual([
      { ...stage, assignee },
      { ...role, description: 'Verify', assignee },
      { ...unassigned, assignee },
    ])
  })

  it('saves project settings for an adopted group without submitting its source roster', async () => {
    const get = vi.fn().mockResolvedValue({ items: [{ ...group, personal_team_managed: true }] })
    const api = createSharedWorkspaceHttpApi({ get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() })
    const groups = await api.projects.listCollaborationGroups!('project')
    expect(get).toHaveBeenCalledWith('/v1/cloud-projects/project/collaboration-groups')
    await act(async () => root.render(
      <WorkspaceCollaborationGroupsConfiguration
        groups={groups}
        members={[]} agents={[codexAgent, claudeAgent]} locale="zh-CN" commands={commands} canManage
      />
    ))
    await click(byTestId('collaboration-group-manage-group-1'))
    expect(byTestId<HTMLInputElement>('collaboration-group-detail-name').disabled).toBe(true)
    expect(byTestId('collaboration-group-remove-member-agent-2')).toBeNull()
    expect(
      byTestId<HTMLTextAreaElement>('collaboration-group-create-responsibility-agent-2').disabled
    ).toBe(true)
    await change(byTestId<HTMLInputElement>('collaboration-group-detail-description'), 'Updated goal')
    await click(byTestId('collaboration-group-detail-save'))
    const [, patch] = vi.mocked(commands.updateCollaborationGroup!).mock.calls[0]
    expect(patch.description).toBe('Updated goal')
    expect(patch).not.toHaveProperty('name')
    expect(patch).not.toHaveProperty('leader')
    expect(patch).not.toHaveProperty('members')
  })

  it.each(['Me', '我'])("preserves an agent's actual name %s", async name => {
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[group]}
          members={[]}
          agents={[{ ...codexAgent, name }, claudeAgent]}
          locale="zh-CN"
          commands={commands}
          canManage
        />
      )
    )
    await click(byTestId('collaboration-group-manage-group-1'))
    await click(byTestId('collaboration-group-detail-save'))

    expect(commands.updateCollaborationGroup).toHaveBeenCalledWith(
      group.id,
      expect.objectContaining({
        leader: expect.objectContaining({ name }),
        members: expect.arrayContaining([expect.objectContaining({ id: '1', name })]),
      })
    )
  })

  it('edits member delegation rules, workflow stages, and environment requirements', async () => {
    await act(async () => {
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[group]}
          members={[]}
          agents={[codexAgent, claudeAgent]}
          locale="zh-CN"
          commands={commands}
          canManage
        />
      )
    })

    await click(byTestId('collaboration-group-manage-group-1'))
    expect(byTestId('collaboration-group-detail-tab-members').getAttribute('aria-expanded')).toBe(
      'true'
    )
    await click(byTestId('collaboration-group-detail-tab-rules'))
    expect(byTestId<HTMLTextAreaElement>('collaboration-group-detail-instructions').value).toBe(
      '实现工作应该 @Codex 来完成'
    )
    const stageAssignee = container.querySelector<HTMLSelectElement>(
      '[data-testid="collaboration-group-stage-stage-1"] [role="combobox"]'
    )
    expect((await sdkSelectItems(stageAssignee!))[0].label).toBe('未指定执行者')
    expect((await sdkSelectItems(stageAssignee!)).map(option => option.label)).toEqual([
      '未指定执行者',
      '@Claude Code',
    ])
    expect(
      container.querySelector('[data-testid="collaboration-group-create-responsibility-agent-1"]')
    ).toBeNull()
    await click(byTestId('collaboration-group-rule-mention-trigger'))
    await click(byTestId('collaboration-group-rule-mention-agent-2'))
    expect(
      byTestId<HTMLTextAreaElement>('collaboration-group-detail-instructions').value
    ).toContain('@Claude Code')
    await click(byTestId('collaboration-group-detail-tab-environment'))
    expect(
      container.querySelector('[data-testid="collaboration-group-environment-tag-remove-macos"]')
    ).not.toBeNull()
    await change(byTestId<HTMLInputElement>('collaboration-group-environment-tag-input'), 'gpu')
    await click(byTestId('collaboration-group-environment-tag-add'))
    expect(byTestId('collaboration-group-detail-tab-members').getAttribute('aria-expanded')).toBe(
      'true'
    )
    await click(byTestId('collaboration-group-remove-member-agent-2'))
    await click(byTestId('collaboration-group-detail-save'))

    expect(commands.updateCollaborationGroup).toHaveBeenCalledWith(
      group.id,
      expect.objectContaining({
        leader: { ...group.leader, name: 'Codex' },
        members: [{ ...group.members[0], name: 'Codex' }],
        instructions: expect.stringContaining('@Claude Code'),
        stages: [
          expect.objectContaining({
            id: 'stage-1',
            assignee: null,
          }),
        ],
        executionRequirements: {
          requiredTags: ['macos', 'gpu'],
        },
      })
    )
  })

  it('describes workspace source deletion truthfully and keeps cancel non-destructive', async () => {
    const sourceGroup = {
      ...group,
      owner_type: 'workspace' as const,
      owner_id: 'workspace-1',
    }
    await act(async () =>
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          workspace={
            {
              id: 'workspace-1',
              access_role: 'Owner',
            } as CollaborationWorkspace
          }
          groups={[sourceGroup]}
          members={[]}
          agents={[codexAgent, claudeAgent]}
          locale="zh-CN"
          commands={commands}
          canManage
        />
      )
    )
    await click(byTestId('collaboration-group-remove-group-1'))
    const dialog = container.querySelector('[role="alertdialog"]')!
    expect(dialog.textContent).toContain('删除后无法恢复')
    expect(dialog.textContent).not.toContain('源资源会保留')
    await click(byTestId('collaboration-group-delete-cancel'))
    expect(commands.removeCollaborationGroup).not.toHaveBeenCalled()
  })

  it('keeps the next group confirmation open when an earlier removal finishes', async () => {
    let finish!: () => void
    commands.removeCollaborationGroup = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        })
    )
    const second = { ...group, id: 'second', name: 'Second group' }
    const renderGroups = async (groups: CollaborationGroup[]) => {
      await act(async () =>
        root.render(
          <WorkspaceCollaborationGroupsConfiguration
            groups={groups}
            members={[]}
            agents={[codexAgent, claudeAgent]}
            locale="zh-CN"
            commands={commands}
            canManage
          />
        )
      )
    }
    await renderGroups([group, second])
    await click(byTestId('collaboration-group-remove-group-1'))
    await click(byTestId('collaboration-group-delete-confirm'))
    await renderGroups([second])
    await click(byTestId('collaboration-group-remove-second'))
    await act(async () => finish())
    expect(byTestId('collaboration-group-delete-dialog').textContent).toContain('Second group')
    expect(byTestId<HTMLButtonElement>('collaboration-group-delete-confirm').disabled).toBe(false)
    expect(commands.removeCollaborationGroup).toHaveBeenCalledTimes(1)
  })

  it('deletes a collaboration group from its detail page after confirmation', async () => {
    await act(async () => {
      root.render(
        <WorkspaceCollaborationGroupsConfiguration
          groups={[group]}
          members={[]}
          agents={[codexAgent, claudeAgent]}
          locale="zh-CN"
          commands={commands}
          canManage
        />
      )
    })

    await click(byTestId('collaboration-group-manage-group-1'))
    await click(byTestId('collaboration-group-detail-delete'))
    expect(commands.removeCollaborationGroup).not.toHaveBeenCalled()
    await click(byTestId('collaboration-group-detail-delete-confirm'))

    expect(commands.removeCollaborationGroup).toHaveBeenCalledWith(group.id)
  })
})

it.each([
  { role: 'Owner', ownerUserId: 1 },
  { role: 'Maintainer', ownerUserId: 1 },
  { role: 'Viewer', ownerUserId: 1 },
  { role: 'Owner', ownerUserId: undefined },
] as const)(
  'CP19 exposes transfer for $role with server owner $ownerUserId as appropriate',
  async ({ role, ownerUserId }) => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const transferOwnership = vi.fn(async () => undefined)
    const commands = {
      transferOwnership,
      searchUsers: vi.fn(async () => []),
      addMember: vi.fn(),
      updateMember: vi.fn(),
      removeMember: vi.fn(),
      createCollaborationGroup: vi.fn(),
      removeCollaborationGroup: vi.fn(),
    }
    try {
      await act(async () =>
        root.render(
          <WorkspaceMembersConfiguration
            workspace={{
              id: 'space-1',
              location: 'cloud',
              name: 'Space',
              description: '',
              namespace: 'default',
              access_role: role,
              member_count: 2,
              agent_count: 0,
              execution_environment_count: 0,
              project_count: 0,
              created_by_user_id: 1,
              owner_user_id: ownerUserId,
              version: 8,
              created_at: '',
              updated_at: '',
            }}
            members={[
              {
                id: 1,
                user_id: 1,
                user_name: 'Owner',
                email: null,
                role: 'Owner',
              },
              {
                id: 2,
                user_id: 7,
                user_name: 'New owner',
                email: null,
                role: 'Developer',
              },
            ]}
            locale="zh-CN"
            commands={commands}
          />
        )
      )
      const choice = container.querySelector<HTMLSelectElement>(
        '[data-testid="collaboration-workspace-transfer-user"]'
      )
      if (role !== 'Owner' || ownerUserId === undefined) {
        expect(choice).toBeNull()
        expect(transferOwnership).not.toHaveBeenCalled()
        return
      }
      expect(choice).not.toBeNull()
      await sdkSelectValue(choice!, '7')
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="collaboration-workspace-transfer-submit"]'
          )!
          .click()
      )
      expect(transferOwnership).toHaveBeenCalledWith(7, 8)
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  }
)
