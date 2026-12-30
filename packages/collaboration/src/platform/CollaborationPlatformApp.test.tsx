import { sdkSelectValue, sdkSelectItems } from '../test/selectControl'
// @vitest-environment jsdom

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, useRef, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { IssueDetail } from '../IssueDetail'
import { AgentStudioContext } from '../agent-form/AgentManagementPage'
import { ResourceDestinationDialog } from './ResourceDestinationDialog'
import { collaborationMessages, type CollaborationLocale } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { createSharedAgentBindingInput } from '../project-agent-config'
import type { ProjectCreateCollaborationGroupGenerationEvent } from '../project-create'
import type {
  CollaborationAssignment,
  CollaborationGroup,
  CollaborationExecutionEnvironment,
  CollaborationIssue,
  CollaborationMember,
  CollaborationOwnedAgent,
  CollaborationProject,
  CollaborationWorkspace,
} from '../types'
import {
  CollaborationPlatformApp,
  type CollaborationProjectRendererContext,
} from './CollaborationPlatformApp'
import type { CollaborationPlatformHostAdapter, CollaborationPlatformLocation } from './types'
import { useCollaborationPlatformController } from './useCollaborationPlatformController'
import type { IssueHomeTaskComposerProps } from './IssueHomeComposer'
import { CollaborationTemplateStore } from '../templates/store'
import { builtinCollaborationTemplates } from '../templates/builtins'
import type { CollaborationTemplateRemote } from '../templates/types'

const workspace: CollaborationWorkspace = {
  id: 'workspace-1',
  location: 'cloud',
  name: '研发协作空间',
  description: '产品与研发共同交付',
  namespace: 'default',
  access_role: 'Owner',
  member_count: 2,
  agent_count: 1,
  execution_environment_count: 1,
  project_count: 1,
  created_by_user_id: 1,
  version: 1,
  created_at: '2026-09-11T00:00:00Z',
  updated_at: '2026-09-12T00:00:00Z',
}

const localWorkspace: CollaborationWorkspace = {
  ...workspace,
  id: 'wework-local-workspace',
  location: 'local',
  name: '本地空间',
  namespace: 'local',
  project_count: 0,
}

const groupWorkspace: CollaborationWorkspace = {
  ...workspace,
  id: 'workspace-group',
  name: '平台团队空间',
  namespace: 'platform-team',
  project_count: 0,
}

const member: CollaborationMember = {
  id: 1,
  user_id: 7,
  user_name: '李明',
  email: 'liming@example.com',
  role: 'Maintainer',
}

const agent: CollaborationOwnedAgent = {
  id: 'agent-1',
  team_id: 11,
  name: 'Codex 产品工程师',
  owner_type: 'workspace',
  owner_id: workspace.id,
  owner_name: workspace.name,
  status: 'available',
  execution_environment_ids: ['environment-1'],
}

const environment: CollaborationExecutionEnvironment = {
  id: 'environment-1',
  device_id: 21,
  device_key: 'device-21',
  name: '李明的 MacBook Pro',
  kind: 'local_device',
  coding_tools: ['claude_code', 'codex'],
  owner_type: 'user',
  owner_id: '7',
  owner_name: '李明',
  status: 'online',
  updated_at: '2026-09-12T00:00:00Z',
}

const availableAgent: CollaborationOwnedAgent = {
  ...agent,
  id: 'agent-2',
  team_id: 12,
  name: '架构设计智能体',
}

const availableEnvironment: CollaborationExecutionEnvironment = {
  ...environment,
  id: 'environment-2',
  device_id: 22,
  device_key: 'device-22',
  name: 'Wegent 云主机',
  kind: 'cloud_host',
}

const collaborationGroup: CollaborationGroup = {
  id: 'group-1',
  workspace_id: workspace.id,
  owner_type: 'workspace',
  owner_id: workspace.id,
  name: '产品研发小组',
  description: '',
  leader: { kind: 'human', id: String(member.user_id) },
  members: [
    { kind: 'human', id: String(member.user_id) },
    { kind: 'agent', id: agent.id },
  ],
  coordination_mode: 'manager',
  policy: {
    prompt: '',
    trigger_type: 'manual',
    event_type: null,
    event_config: {},
    cron_expression: null,
    timezone: 'Asia/Shanghai',
    issue_selector: {},
    output_policy: {},
    enabled: true,
  },
  stages: [],
  version: 1,
  created_by_user_id: 1,
  created_at: '2026-09-14T00:00:00Z',
  updated_at: '2026-09-14T00:00:00Z',
}

const project: CollaborationProject = {
  id: 'project-1',
  workspace_id: workspace.id,
  public_id: 'project-public-1',
  project_key: 'RD',
  name: '新产品研发',
  description: '交付新产品',
  project_store: 'backend',
  task_provider: 'local',
  provider_config: {},
  board_config: {
    group_by: 'status',
    processing_start_status_id: 'in_progress',
    statuses: [
      { id: 'inbox', name: '收集箱', color: 'gray' },
      { id: 'in_progress', name: '进行中', color: 'orange' },
      { id: 'completed', name: '已完成', color: 'green' },
    ],
  },
  created_by_user_id: 1,
  current_user_id: 7,
  current_user_name: '李明',
  access_role: 'Maintainer',
  visibility: 'private',
  status: 'active',
  tags: [],
  version: 1,
  created_at: '2026-09-11T00:00:00Z',
  updated_at: '2026-09-12T00:00:00Z',
}

const issue: CollaborationIssue = {
  id: 'issue-1',
  cloud_project_id: project.id,
  sequence_number: 1,
  parent_id: null,
  created_by_user_id: 1,
  created_by_user_name: '项目经理',
  assignee_user_id: null,
  title: '完成智能研发主流程',
  description: '完成分配与执行闭环',
  status: 'inbox',
  priority: 'high',
  due_at: null,
  tags: ['核心流程'],
  sort_order: 0,
  version: 1,
  created_at: '2026-09-11T00:00:00Z',
  updated_at: '2026-09-12T00:00:00Z',
  completed_at: null,
  can_view_detail: true,
  can_edit: false,
}

const initialLocation: CollaborationPlatformLocation = {
  platformView: 'spaces',
  collaborationDomain: 'cloud',
  workspaceId: null,
  workspaceView: 'home',
  projectId: null,
  projectView: 'board',
  issueId: null,
}

function emptyAsync<T>(value: T) {
  return vi.fn(async () => value)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((next, fail) => {
    resolve = next
    reject = fail
  })
  return { promise, resolve, reject }
}

function createApi({
  initialWorkspaces = [workspace],
  initialProjects = [project],
  initialIssues = [issue],
  initialResources,
  initialGroups = [],
}: {
  initialWorkspaces?: CollaborationWorkspace[]
  initialProjects?: CollaborationProject[]
  initialIssues?: CollaborationIssue[]
  initialResources?: {
    agents: CollaborationOwnedAgent[]
    execution_environments: CollaborationExecutionEnvironment[]
  }
  initialGroups?: CollaborationGroup[]
} = {}) {
  const workspaces = [...initialWorkspaces]
  const projects = [...initialProjects]
  const workspaceMembers = [member]
  const workspaceAgents = [agent]
  const collaborationGroups = [...initialGroups]
  const workspaceEnvironments = [environment]
  const personalResources = initialResources ?? {
    agents: [agent, availableAgent],
    execution_environments: [environment, availableEnvironment],
  }
  const issues = [...initialIssues]
  const assignments: CollaborationAssignment[] = []
  let assignmentSequence = 0
  const api = {
    workspaces: {
      list: vi.fn(async () => [...workspaces]),
      get: vi.fn(async () => workspaces[0] ?? workspace),
      create: vi.fn(async (input: { name: string; description?: string }) => {
        const created = {
          ...workspace,
          name: input.name,
          description: input.description ?? '',
          project_count: 0,
        }
        workspaces.unshift(created)
        return created
      }),
      update: vi.fn(
        async (
          _workspaceId: string,
          input: { version: number; name?: string; description?: string }
        ) => ({
          ...(workspaces[0] ?? workspace),
          name: input.name ?? workspace.name,
          description: input.description ?? workspace.description,
          version: input.version + 1,
        })
      ),
      archive: emptyAsync(undefined),
      listMembers: vi.fn(async () => [...workspaceMembers]),
      addMember: vi.fn(
        async (
          _workspaceId: string,
          input: {
            userId: number
            role?: 'Maintainer' | 'Developer' | 'Viewer'
          }
        ) => {
          const added: CollaborationMember = {
            id: input.userId,
            user_id: input.userId,
            user_name: input.userId === 8 ? '王芳' : `用户 ${input.userId}`,
            email: input.userId === 8 ? 'wangfang@example.com' : null,
            role: input.role ?? 'Developer',
          }
          workspaceMembers.push(added)
          return added
        }
      ),
      updateMember: vi.fn(
        async (
          _workspaceId: string,
          userId: number,
          input: { role: 'Maintainer' | 'Developer' | 'Viewer' }
        ) => {
          const current = workspaceMembers.find(candidate => candidate.user_id === userId) ?? member
          const updated = { ...current, role: input.role }
          const index = workspaceMembers.findIndex(candidate => candidate.user_id === userId)
          workspaceMembers[index] = updated
          return updated
        }
      ),
      removeMember: vi.fn(async (_workspaceId: string, userId: number) => {
        const index = workspaceMembers.findIndex(candidate => candidate.user_id === userId)
        if (index >= 0) workspaceMembers.splice(index, 1)
      }),
      listAgents: vi.fn(async () => [...workspaceAgents]),
      addAgent: vi.fn(async (_workspaceId: string, input: { teamId: number }) => {
        const source =
          personalResources.agents.find(candidate => candidate.team_id === input.teamId) ??
          availableAgent
        const added = { ...source }
        workspaceAgents.push(added)
        return added
      }),
      removeAgent: vi.fn(async (_workspaceId: string, teamId: number) => {
        const index = workspaceAgents.findIndex(candidate => candidate.team_id === teamId)
        if (index >= 0) workspaceAgents.splice(index, 1)
      }),
      listCollaborationGroups: vi.fn(async () => [...collaborationGroups]),
      createCollaborationGroup: vi.fn(
        async (
          workspaceId: string,
          input: {
            name: string
            description?: string
            leader: { kind: 'human' | 'agent'; id: string }
            members: Array<{ kind: 'human' | 'agent'; id: string }>
            coordinationMode: 'manager'
            policy: {
              prompt: string
              triggerType: 'manual' | 'schedule' | 'event'
              eventType: string | null
              eventConfig: Record<string, unknown>
              cronExpression: string | null
              timezone: string
              issueSelector: Record<string, unknown>
              outputPolicy: Record<string, unknown>
              enabled: boolean
            }
          }
        ) => {
          const group: import('../types').CollaborationGroup = {
            id: `group-${collaborationGroups.length + 1}`,
            workspace_id: workspaceId,
            owner_type: 'workspace',
            owner_id: workspaceId,
            name: input.name,
            description: input.description ?? '',
            leader: input.leader,
            members: input.members,
            coordination_mode: input.coordinationMode,
            policy: {
              prompt: input.policy.prompt,
              trigger_type: input.policy.triggerType,
              event_type: input.policy.eventType,
              event_config: input.policy.eventConfig,
              cron_expression: input.policy.cronExpression,
              timezone: input.policy.timezone,
              issue_selector: input.policy.issueSelector,
              output_policy: input.policy.outputPolicy,
              enabled: input.policy.enabled,
            },
            version: 1,
            created_by_user_id: 1,
            created_at: '2026-09-14T00:00:00Z',
            updated_at: '2026-09-14T00:00:00Z',
          }
          collaborationGroups.push(group)
          return group
        }
      ),
      updateCollaborationGroup: vi.fn(),
      removeCollaborationGroup: vi.fn(async (_workspaceId: string, groupId: string) => {
        const index = collaborationGroups.findIndex(group => group.id === groupId)
        if (index >= 0) collaborationGroups.splice(index, 1)
      }),
      listExecutionEnvironments: vi.fn(async () => [...workspaceEnvironments]),
      addExecutionEnvironment: vi.fn(async (_workspaceId: string, input: { deviceId: number }) => {
        const source =
          personalResources.execution_environments.find(
            candidate => candidate.device_id === input.deviceId
          ) ?? availableEnvironment
        const added = { ...source }
        workspaceEnvironments.push(added)
        return added
      }),
      removeExecutionEnvironment: vi.fn(async (_workspaceId: string, deviceId: number) => {
        const index = workspaceEnvironments.findIndex(candidate => candidate.device_id === deviceId)
        if (index >= 0) workspaceEnvironments.splice(index, 1)
      }),
    },
    resources: {
      devices: {
        cloud: vi.fn(async () => personalResources.execution_environments),
      },
      list: vi.fn(async () => personalResources),
      removeAgent: vi.fn(async (target: CollaborationOwnedAgent) => {
        const index = personalResources.agents.findIndex(candidate => candidate.id === target.id)
        if (index >= 0) personalResources.agents.splice(index, 1)
      }),
    },
    projects: {
      list: vi.fn(async (workspaceId?: string) =>
        projects.filter(candidate => !workspaceId || candidate.workspace_id === workspaceId)
      ),
      get: vi.fn(async () => projects[0] ?? project),
      create: vi.fn(async (input: { name: string; workspaceId?: string }) => {
        const created = {
          ...project,
          name: input.name,
          workspace_id: input.workspaceId ?? workspace.id,
        }
        projects.unshift(created)
        return created
      }),
      update: vi.fn(async () => project),
      archive: emptyAsync(undefined),
      listExecutionEnvironments: emptyAsync([environment]),
      addExecutionEnvironment: emptyAsync(environment),
      removeExecutionEnvironment: emptyAsync(undefined),
      createCollaborationGroup: vi.fn(
        async (
          projectId: string,
          input: {
            name: string
            leader: { kind: 'human' | 'agent'; id: string }
            members: Array<{ kind: 'human' | 'agent'; id: string }>
            coordinationMode: 'manager'
          }
        ) => ({
          ...collaborationGroup,
          id: `project-group-${projectId}`,
          workspace_id: projectId,
          owner_id: projectId,
          name: input.name,
          leader: input.leader,
          members: input.members,
          coordination_mode: input.coordinationMode,
        })
      ),
      importMessages: vi.fn(),
    },
    issues: {
      list: emptyAsync(issues),
      listPage: emptyAsync({
        items: issues,
        nextCursor: null,
        taskBindings: [],
      }),
      getBoardSnapshot: emptyAsync({
        items: issues,
        members: [member],
        agents: [agent],
        taskBindings: [],
      }),
      get: emptyAsync(issue),
      create: emptyAsync(issue),
      update: emptyAsync(issue),
      assign: emptyAsync(issue),
      approveRun: emptyAsync(issue),
      rejectRun: emptyAsync(issue),
      archive: emptyAsync(undefined),
      reorder: emptyAsync(issues),
      markRead: emptyAsync(issue),
    },
    comments: {
      list: emptyAsync([]),
      create: vi.fn(async (_issueId: string, body: string) => ({
        id: `comment-${body}`,
        body,
        author: '李明',
        web_url: null,
        created_at: '2026-09-12T01:00:00Z',
        updated_at: '2026-09-12T01:00:00Z',
      })),
    },
    assignments: {
      list: vi.fn(async () => [...assignments]),
      create: vi.fn(
        async (
          _issueId: string,
          input: {
            targetType: 'human' | 'agent'
            targetId: string
            workflowStep?: string | null
            commentBody?: string
            notifyTarget?: boolean
          }
        ) => {
          const targetName = input.targetType === 'human' ? member.user_name : agent.name
          const created: CollaborationAssignment = {
            id: `assignment-${++assignmentSequence}`,
            issue_id: issue.id,
            target_type: input.targetType,
            target_id: input.targetId,
            target_name: targetName,
            workflow_step: input.workflowStep ?? null,
            body: input.commentBody ?? '',
            comment_id: null,
            created_by_user_id: 1,
            created_by_user_name: '项目经理',
            status: 'active',
            created_at: '2026-09-12T02:00:00Z',
            updated_at: '2026-09-12T02:00:00Z',
          }
          assignments.push(created)
          return { assignment: created, comment: null, issue }
        }
      ),
    },
    attachments: {
      list: emptyAsync([]),
      listProjectTaskAttachments: emptyAsync([]),
      upload: vi.fn(),
      importContexts: emptyAsync([]),
      access: emptyAsync({
        url: 'https://example.test/file',
        expiresInSeconds: 60,
      }),
      read: emptyAsync(new Blob()),
      remove: emptyAsync(undefined),
    },
    collaborators: {
      list: emptyAsync([]),
      add: vi.fn(),
      remove: emptyAsync(undefined),
    },
    taskBindings: { list: emptyAsync([]) },
    members: {
      list: emptyAsync([member]),
      searchUsers: vi.fn(async () => [
        {
          id: 8,
          user_name: '王芳',
          email: 'wangfang@example.com',
        },
      ]),
      add: vi.fn(),
      update: vi.fn(),
      remove: emptyAsync(undefined),
    },
    files: {
      list: emptyAsync([]),
      listDeliveryFiles: emptyAsync([]),
      createFolder: vi.fn(),
      upload: vi.fn(),
      access: vi.fn(),
      read: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
      accessDeliveryFile: vi.fn(),
      readDeliveryFile: vi.fn(),
    },
    deliveries: {
      list: emptyAsync([]),
      get: vi.fn(),
      create: vi.fn(),
      addAsset: vi.fn(),
      finalize: vi.fn(),
      discardDraft: vi.fn(),
    },
    executions: {
      list: emptyAsync([]),
      stop: vi.fn(),
    },
    automations: {
      list: emptyAsync([]),
      create: vi.fn(),
      migrateWorkflow: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      runNow: vi.fn(),
      listRuns: emptyAsync([]),
      cancelRun: vi.fn(),
      retryRun: vi.fn(),
    },
    incomingHooks: {
      catalog: emptyAsync([]),
      list: emptyAsync([]),
      create: vi.fn(),
      update: vi.fn(),
      rotate: vi.fn(),
      remove: vi.fn(),
      listEvents: emptyAsync([]),
    },
    runtimeProfiles: {
      list: emptyAsync([]),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      getProjectDefault: vi.fn(),
      setProjectDefault: vi.fn(),
      selectExecution: vi.fn(),
    },
    agents: {
      list: emptyAsync([agent]),
      create: vi.fn(),
      update: vi.fn(),
    },
  } as unknown as SharedWorkspaceApi
  return { api, workspaces, projects, assignments }
}

let container: HTMLDivElement
let root: Root

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function waitForUi(milliseconds: number) {
  await act(async () => {
    if (vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(milliseconds)
    } else {
      await new Promise(resolve => window.setTimeout(resolve, milliseconds))
    }
  })
  await flush()
}

async function render(ui: ReactNode) {
  await act(async () => {
    root.render(ui)
  })
  await flush()
}

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  expect(element, `Missing data-testid=${testId}`).not.toBeNull()
  return element!
}

function portalByTestId(testId: string): HTMLElement {
  const element = document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  expect(element, `Missing portal data-testid=${testId}`).not.toBeNull()
  return element!
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find(candidate =>
    candidate.textContent?.includes(text)
  )
  expect(button, `Missing button containing ${text}`).toBeDefined()
  return button!
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

async function chooseBlankProjectCreation(triggerTestId = 'collaboration-first-project-create') {
  const trigger = byTestId(triggerTestId)
  await click(trigger)
  expect(trigger.getAttribute('aria-haspopup')).toBeNull()
}

async function createPersonalProject() {
  const trigger = container.querySelector(
    '[data-testid="collaboration-project-tree"] .collaboration-workspace-action-trigger'
  )
  expect(trigger).toBeTruthy()
  await click(trigger!)
  await click(portalByTestId('collaboration-workspace-nav-create-project'))
}

async function renderIssueWithCollaborationGroup() {
  const { api } = createApi({ initialGroups: [collaborationGroup] })
  api.projects.listCollaborationGroups = vi.fn(async () => [collaborationGroup])
  await renderPlatform(api, {
    start: {
      workspaceId: workspace.id,
      workspaceView: 'projects',
      projectId: project.id,
      issueId: issue.id,
    },
  })
  return api
}

async function change(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string
) {
  if (!(element instanceof HTMLInputElement) && element.getAttribute('role') === 'combobox') {
    await sdkSelectValue(element, value)
    if (element.getAttribute('aria-expanded') === 'true')
      await act(async () =>
        element.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          })
        )
      )
    return
  }
  if (
    !(element instanceof HTMLSelectElement) &&
    !(element instanceof HTMLTextAreaElement) &&
    !(element instanceof HTMLInputElement)
  ) {
    // A rich composer writes its draft through the editor element it renders.
    await act(async () => {
      ;(element as unknown as { value: string }).value = value
      element.dispatchEvent(new KeyboardEvent('keyup', { key: value.at(-1) ?? '', bubbles: true }))
    })
    return
  }
  const prototype =
    element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value)
  await act(async () => {
    element.dispatchEvent(new Event('change', { bubbles: true }))
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

type HarnessProps = Parameters<typeof PlatformHarness>[0]

function renderPlatform(
  api: SharedWorkspaceApi,
  {
    start,
    capabilities,
    ...props
  }: Omit<HarnessProps, 'api' | 'start' | 'capabilities'> & {
    start?: Partial<CollaborationPlatformLocation>
    capabilities?: Partial<HarnessProps['capabilities']>
  } = {}
) {
  return render(
    <PlatformHarness
      api={api}
      start={start && { ...initialLocation, ...start }}
      capabilities={capabilities && { automation: false, dingtalkAitable: false, ...capabilities }}
      {...props}
    />
  )
}

function PlatformHarness({
  onInvitedIssueViewed,
  onProjectCreationStep,
  accountScope = 'backend:account-7',
  projectPins,
  templateStore,
  projectTemplateRequest,
  refreshKey,
  cloudAccess,
  api,
  navigationApis,
  start = initialLocation,
  locale = 'zh-CN',
  onReady,
  notify,
  manageResource,
  renderDeviceCreator,
  projectAgentConfiguration,
  renderProject,
  renderIssueComposer,
  issueHomeDraft,
  renderStandInPage,
  renderPersonalHome,
  createIndependentIssue,
  openProjectConversation,
  currentUser,
  workspaceOwnerOptions,
  defaultAssistant,
  generateProjectCollaborationGroupDraft,
  loadProjectCollaborationGroupGenerationModels,
  capabilities = { automation: false, dingtalkAitable: false },
}: {
  onInvitedIssueViewed?(): void
  onProjectCreationStep?: CollaborationPlatformHostAdapter['onProjectCreationStep']
  accountScope?: string
  projectPins?: CollaborationPlatformHostAdapter['projectPins']
  templateStore?: CollaborationPlatformHostAdapter['templateStore']
  projectTemplateRequest?: CollaborationPlatformHostAdapter['projectTemplateRequest']
  refreshKey?: string
  renderIssueComposer?: CollaborationPlatformHostAdapter['renderIssueComposer']
  issueHomeDraft?: CollaborationPlatformHostAdapter['issueHomeDraft']
  renderStandInPage?: CollaborationPlatformHostAdapter['renderStandInPage']
  renderPersonalHome?: CollaborationPlatformHostAdapter['renderPersonalHome']
  createIndependentIssue?: CollaborationPlatformHostAdapter['createIndependentIssue']
  openProjectConversation?: CollaborationPlatformHostAdapter['openProjectConversation']
  currentUser?: CollaborationPlatformHostAdapter['currentUser']
  api: SharedWorkspaceApi
  navigationApis?: SharedWorkspaceApi[]
  cloudAccess?: CollaborationPlatformHostAdapter['cloudAccess']
  start?: CollaborationPlatformLocation
  locale?: CollaborationLocale
  onReady?(): void
  notify?: CollaborationPlatformHostAdapter['notify']
  manageResource?: CollaborationPlatformHostAdapter['manageResource']
  renderDeviceCreator?: CollaborationPlatformHostAdapter['renderDeviceCreator']
  projectAgentConfiguration?: CollaborationPlatformHostAdapter['projectAgentConfiguration']
  renderProject?(context: CollaborationProjectRendererContext): ReactNode
  workspaceOwnerOptions?: CollaborationPlatformHostAdapter['workspaceOwnerOptions']
  defaultAssistant?: CollaborationPlatformHostAdapter['defaultAssistant']
  generateProjectCollaborationGroupDraft?: CollaborationPlatformHostAdapter['generateProjectCollaborationGroupDraft']
  loadProjectCollaborationGroupGenerationModels?: CollaborationPlatformHostAdapter['loadProjectCollaborationGroupGenerationModels']
  capabilities?: CollaborationPlatformHostAdapter['capabilities']
}) {
  const [location, setLocation] = useState(start)
  const host: CollaborationPlatformHostAdapter = {
    onInvitedIssueViewed,
    onProjectCreationStep,
    accountScope,
    projectPins,
    templateStore,
    projectTemplateRequest,
    cloudAccess,
    renderIssueComposer,
    issueHomeDraft,
    renderStandInPage,
    renderPersonalHome,
    createIndependentIssue,
    openProjectConversation,
    currentUser,
    location,
    capabilities,
    navigate: setLocation,
    manageResource,
    renderDeviceCreator,
    projectAgentConfiguration,
    notify,
    workspaceOwnerOptions,
    defaultAssistant,
    generateProjectCollaborationGroupDraft,
    loadProjectCollaborationGroupGenerationModels,
  }
  return (
    <>
      <output data-testid="test-location">{JSON.stringify(location)}</output>
      <CollaborationPlatformApp
        api={api}
        navigationApis={navigationApis}
        refreshKey={refreshKey}
        host={host}
        locale={locale}
        onReady={onReady}
        renderProject={renderProject}
      />
    </>
  )
}

function PlatformControllerHarness({
  api,
  navigationApis,
  location = initialLocation,
}: {
  api: SharedWorkspaceApi
  navigationApis?: SharedWorkspaceApi[]
  location?: CollaborationPlatformLocation
}) {
  const { state } = useCollaborationPlatformController({
    api,
    navigationApis,
    location,
    loadFailedMessage: '加载协作空间失败',
  })
  return (
    <output data-testid="platform-controller-state">
      {JSON.stringify({
        loading: state.loading,
        error: state.error,
        navigationIncomplete: state.navigationIncomplete,
        workspaceIds: state.workspaces.map(candidate => candidate.id),
        projectIds: state.projects.map(candidate => candidate.id),
        myWork: state.myWork,
      })}
    </output>
  )
}

const originalGetAnimations = Element.prototype.getAnimations
beforeEach(() => {
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [],
  })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(),
  })
  Element.prototype.getAnimations = vi.fn(() => [])
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  HTMLElement.prototype.scrollIntoView = vi.fn()
  window.localStorage.clear()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.useRealTimers()
  container.remove()
  vi.unstubAllGlobals()
  if (originalGetAnimations) Element.prototype.getAnimations = originalGetAnimations
  else Reflect.deleteProperty(Element.prototype, 'getAnimations')
})

describe('CollaborationPlatformApp real component flow', () => {
  it('keeps settings navigation reachable and collapses it after a navigation round trip', async () => {
    const { api } = createApi()
    await renderPlatform(api, {
      start: {
        platformView: 'spaces',
        projectId: project.id,
        projectView: 'manage',
      },
    })
    const toggle = () => byTestId('collaboration-settings-navigation-toggle')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    await click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(
      container.querySelectorAll('[data-testid="collaboration-navigation-content"]')
    ).toHaveLength(1)
    expect(container.querySelector('[data-testid="collaboration-navigation-toggle"]')).toBeNull()
    await act(async () => {
      document.getElementById(toggle().getAttribute('aria-controls')!)!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    await click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    await click(byTestId(`collaboration-workspace-project-${project.id}`))
    await click(byTestId('collaboration-tab-manage'))
    expect(byTestId('project-settings-shell')).toBeTruthy()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })

  it.each(['workspaces', 'projects'] as const)(
    'keeps the contextual section toggle only in %s navigation',
    async projectNavigation => {
      const { api } = createApi()
      await renderPlatform(api, {
        capabilities: {
          sidebarPresentation: 'context',
          projectNavigation,
        },
      })
      const selector = '[data-testid="collaboration-workspaces-section-toggle"]'
      const tree = `[data-testid="collaboration-workspace-tree-${workspace.id}"]`
      expect(container.querySelector(tree)).not.toBeNull()
      if (projectNavigation === 'workspaces') {
        const toggle = byTestId('collaboration-workspaces-section-toggle')
        expect(toggle.getAttribute('aria-expanded')).toBe('true')
        await click(toggle)
        expect(container.querySelector(tree)).toBeNull()
        await click(toggle)
        expect(container.querySelector(tree)).not.toBeNull()
      } else {
        expect(container.querySelector(selector)).toBeNull()
        expect(byTestId('collaboration-project-tree')).toBeTruthy()
      }
    }
  )
  it('renders the shared board for a standalone project without a workspace API', async () => {
    const standalone = {
      ...project,
      workspace_id: null,
      workspace_context: null,
    }
    const { api } = createApi({
      initialWorkspaces: [],
      initialProjects: [standalone],
    })
    await render(
      <PlatformHarness
        api={{ ...api, workspaces: undefined }}
        start={{ ...initialLocation, projectId: standalone.id }}
      />
    )
    expect(byTestId('collaboration-tab-board')).toBeTruthy()
    expect(container.textContent).toContain(issue.title)
    expect(
      container.querySelector('[data-testid="collaboration-platform-opening-project"]')
    ).toBeNull()
  })
  it('opens an authorized standalone project without waiting for a parent workspace', async () => {
    const standalone = {
      ...project,
      workspace_id: null,
      workspace_context: null,
    }
    const { api } = createApi({
      initialWorkspaces: [],
      initialProjects: [standalone],
    })
    const renderProject = vi.fn((context: CollaborationProjectRendererContext) => (
      <div data-testid="standalone-project">{context.project.name}</div>
    ))
    await renderPlatform(api, { start: { projectId: standalone.id }, renderProject })
    expect(
      container.querySelector('[data-testid="collaboration-platform-opening-project"]')
    ).toBeNull()
    expect(byTestId('standalone-project').textContent).toBe(standalone.name)
    expect(renderProject).toHaveBeenLastCalledWith(
      expect.objectContaining({ project: standalone, workspace: null })
    )
    expect(api.workspaces!.get).not.toHaveBeenCalled()
    expect(api.workspaces!.listMembers).not.toHaveBeenCalled()
  })
  it('lists accessible projects by storage without requiring access to their parent space', async () => {
    const restrictedProject = {
      ...project,
      access_role: 'Reporter' as const,
      workspace_context: {
        id: workspace.id,
        public_id: 'parent',
        name: workspace.name,
        location: 'cloud' as const,
      },
    }
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [
        restrictedProject,
        {
          ...project,
          id: 'local-project',
          project_store: 'local',
          workspace_id: localWorkspace.id,
        },
      ],
    })
    await renderPlatform(api, {
      capabilities: {
        projectNavigation: 'projects',
      },
    })
    expect(byTestId('collaboration-project-tree').textContent).not.toContain('本地项目')
    expect(byTestId('collaboration-project-tree').textContent).toContain(project.name)
    expect(
      container.querySelector('[data-testid="collaboration-workspaces-section-toggle"]')
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-workspaces-section-title"]')
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-project-parent-workspace-context"]')
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-project-menu-project-1"]')
    ).toBeNull()
    expect(container.querySelector('.collaboration-workspace-toggle')).not.toBeNull()
    expect(byTestId('collaboration-project-parent-workspace-context').textContent).toContain(
      workspace.name
    )
    expect(
      container.querySelector('[data-testid="collaboration-workspace-actions-workspace-1"]')
    ).toBeNull()
    await click(byTestId('collaboration-workspace-project-project-1'))
    expect(JSON.parse(byTestId('test-location').textContent!)).toMatchObject({
      workspaceId: workspace.id,
      projectId: project.id,
    })
    expect(api.workspaces!.addMember).not.toHaveBeenCalled()
    expect(api.projects.create).not.toHaveBeenCalled()
  })

  it('creates a remote project without first creating or selecting a space', async () => {
    const { api } = createApi({ initialWorkspaces: [], initialProjects: [] })
    await renderPlatform(api, {
      capabilities: {
        projectNavigation: 'projects',
      },
    })
    expect(byTestId('collaboration-first-project-starter')).toBeTruthy()
    await createPersonalProject()
    await change(
      portalByTestId('collaboration-project-name-input') as HTMLInputElement,
      'Direct remote project'
    )
    await click(portalByTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Direct remote project',
        workspaceId: undefined,
      })
    )
    expect(api.workspaces!.create).not.toHaveBeenCalled()
  })

  it.each(['Owner', 'Maintainer', 'Developer', 'Viewer'] as const)(
    'offers cloud project destinations allowed for workspace role %s',
    async role => {
      const { api } = createApi({
        initialWorkspaces: [{ ...workspace, access_role: role }],
        initialProjects: [],
      })
      await renderPlatform(api, {
        capabilities: {
          projectNavigation: 'projects',
        },
      })
      await createPersonalProject()
      const select = portalByTestId('collaboration-project-workspace-select') as HTMLSelectElement
      const values = (await sdkSelectItems(select)).map(option => option.value)
      expect(values.includes(workspace.id)).toBe(role !== 'Viewer')
      expect(values).toContain('')
    }
  )

  it.each([groupWorkspace.id, ''])(
    "creates a project with workspace selection '%s' while preserving the entered name",
    async workspaceId => {
      const { api } = createApi({
        initialWorkspaces: [workspace, groupWorkspace, localWorkspace],
        initialProjects: [],
      })
      await renderPlatform(api, {
        capabilities: {
          projectNavigation: 'projects',
        },
      })
      await createPersonalProject()
      const name = portalByTestId('collaboration-project-name-input') as HTMLInputElement
      await change(name, 'Grouped remote project')
      const select = portalByTestId('collaboration-project-workspace-select') as HTMLSelectElement
      expect((await sdkSelectItems(select)).map(option => option.value)).toEqual([
        '',
        workspace.id,
        groupWorkspace.id,
      ])
      await change(select, workspace.id)
      await change(select, groupWorkspace.id)
      await change(select, workspaceId)
      expect(name.value).toBe('Grouped remote project')
      await click(portalByTestId('collaboration-project-create-confirm'))
      expect(api.projects.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Grouped remote project',
          workspaceId: workspaceId || undefined,
        })
      )
    }
  )

  it('opens and collapses projects under their space without duplicating projects', async () => {
    const { api } = createApi()
    await renderPlatform(api, {
      capabilities: {
        projectNavigation: 'projects',
      },
    })
    const groupedProjectId = `collaboration-workspace-project-${project.id}`
    expect(byTestId(groupedProjectId).textContent).toContain(project.name)
    expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
    expect(container.querySelectorAll(`[data-testid="${groupedProjectId}"]`)).toHaveLength(1)
    expect(byTestId('collaboration-project-tree').contains(byTestId(groupedProjectId))).toBe(true)
    await click(byTestId(`collaboration-workspace-toggle-${workspace.id}`))
    expect(container.querySelector(`[data-testid="${groupedProjectId}"]`)).toBeNull()
    await click(byTestId(`collaboration-workspace-toggle-${workspace.id}`))
    await click(byTestId(groupedProjectId))
    expect(JSON.parse(byTestId('test-location').textContent!)).toMatchObject({
      workspaceId: workspace.id,
      projectId: project.id,
    })
  })

  it('keeps one project row per project when the cloud connection recovers', async () => {
    const localProject = {
      ...project,
      id: 'local-project',
      project_store: 'local' as const,
      workspace_id: localWorkspace.id,
    }
    const ungroupedProject = {
      ...project,
      id: 'ungrouped-project',
      workspace_id: null,
    }
    const { api: localApi } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [localProject],
    })
    const { api: cloudApi } = createApi({
      initialWorkspaces: [workspace],
      initialProjects: [project, ungroupedProject],
    })
    vi.mocked(cloudApi.projects.list).mockRejectedValue(new Error('cloud offline'))
    await render(
      <PlatformHarness
        api={localApi}
        navigationApis={[localApi, cloudApi]}
        capabilities={{
          automation: false,
          dingtalkAitable: false,
          projectNavigation: 'projects',
        }}
      />
    )
    expect(byTestId(`collaboration-workspace-project-${localProject.id}`)).toBeTruthy()
    vi.mocked(cloudApi.projects.list).mockResolvedValue([project, ungroupedProject])
    await click(byTestId('collaboration-navigation-retry'))
    for (const item of [localProject, project, ungroupedProject]) {
      expect(
        container.querySelectorAll(`[data-testid="collaboration-workspace-project-${item.id}"]`)
      ).toHaveLength(1)
    }
    expect(
      byTestId(`collaboration-workspace-tree-${workspace.id}`).contains(
        byTestId(`collaboration-workspace-project-${project.id}`)
      )
    ).toBe(true)
    expect(
      byTestId('collaboration-project-tree').contains(
        byTestId(`collaboration-workspace-project-${ungroupedProject.id}`)
      )
    ).toBe(true)
    expect(
      byTestId(`collaboration-workspace-tree-${workspace.id}`).contains(
        byTestId(`collaboration-workspace-project-${ungroupedProject.id}`)
      )
    ).toBe(false)
    expect(
      byTestId('collaboration-project-tree').contains(
        byTestId(`collaboration-workspace-project-${localProject.id}`)
      )
    ).toBe(true)
  })

  it.each(['local', 'cloud'] as const)(
    'creates the default %s project without a storage selection step',
    async projectLocation => {
      const { api } = createApi({
        initialWorkspaces: [localWorkspace, workspace],
        initialProjects: [],
      })
      await renderPlatform(api, {
        capabilities: {
          projectNavigation: 'projects',
          projectLocation,
        },
      })
      await createPersonalProject()
      await change(
        portalByTestId('collaboration-project-name-input') as HTMLInputElement,
        'Default project'
      )
      await click(portalByTestId('collaboration-project-create-confirm'))
      expect(api.projects.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Default project',
          workspaceId: projectLocation === 'local' ? localWorkspace.id : undefined,
        })
      )
    }
  )

  it('requests login for cloud creation when only the local personal group is loaded', async () => {
    const { api } = createApi({ initialWorkspaces: [localWorkspace], initialProjects: [] })
    const requestLogin = vi.fn()
    await renderPlatform(api, {
      cloudAccess: { authenticated: false, requestLogin },
      capabilities: {
        projectNavigation: 'projects',
        projectLocation: 'cloud',
        workspaceLocations: ['local', 'cloud'],
      },
    })
    await createPersonalProject()
    expect(requestLogin).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-testid="collaboration-project-create-dialog"]')).toBeNull()
    expect(api.projects.create).not.toHaveBeenCalled()
  })

  it('creates an offline project in the existing local storage scope', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
    })
    await renderPlatform(api, {
      capabilities: {
        projectNavigation: 'projects',
        projectLocation: 'local',
      },
    })
    await createPersonalProject()
    expect(byTestId('collaboration-project-tree').textContent).not.toContain('本地空间')
    expect(
      container.querySelector(
        '[data-testid="collaboration-workspace-toggle-wework-local-workspace"]'
      )
    ).toBeNull()
    expect(
      document.querySelector('[data-testid="collaboration-project-workspace-select"]')
    ).toBeNull()
    await change(
      portalByTestId('collaboration-project-name-input') as HTMLInputElement,
      'Direct local project'
    )
    await click(portalByTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Direct local project',
        workspaceId: localWorkspace.id,
      })
    )
    expect(api.workspaces!.create).not.toHaveBeenCalled()
  })

  it('selects the existing personal default once without exposing an unassigned option', async () => {
    const defaultSpace = {
      ...workspace,
      id: 'system-default',
      name: 'Renamed default',
      is_system_default: true,
    }
    const { api } = createApi({
      initialWorkspaces: [defaultSpace, groupWorkspace],
      initialProjects: [],
    })
    await renderPlatform(api, {
      capabilities: {
        projectNavigation: 'projects',
      },
    })
    await createPersonalProject()
    const select = portalByTestId('collaboration-project-workspace-select') as HTMLSelectElement
    expect((await sdkSelectItems(select)).map(option => option.value)).toEqual([
      defaultSpace.id,
      groupWorkspace.id,
    ])
    expect(await sdkSelectValue(select)).toBe(defaultSpace.id)
    expect((await sdkSelectItems(select))[0].label).toBe('个人分组')
    expect(select.textContent).not.toContain('尚未加入空间')
    await change(
      portalByTestId('collaboration-project-name-input') as HTMLInputElement,
      'Default project'
    )
    await click(portalByTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: defaultSpace.id })
    )
  })

  it('requires cloud login before creating a remote project', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
    })
    const requestLogin = vi.fn()
    await renderPlatform(api, {
      cloudAccess: { authenticated: false, requestLogin },
      capabilities: {
        projectNavigation: 'projects',
      },
    })
    await createPersonalProject()
    expect(requestLogin).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-testid="collaboration-project-create-dialog"]')).toBeNull()
    expect(api.projects.create).not.toHaveBeenCalled()
  })

  it.each(['local', 'backend'] as const)(
    'returns to the space after archiving the open %s project',
    async store => {
      const { api, projects, workspaces } = createApi()
      const space = store === 'local' ? localWorkspace : workspace
      workspaces.splice(0, workspaces.length, space)
      projects[0] = {
        ...project,
        project_store: store,
        workspace_id: space.id,
      }
      const request = deferred<void>()
      api.projects.archive = vi.fn(async () => {
        await request.promise
        projects.splice(0, 1)
      })
      await renderPlatform(api, {
        start: {
          collaborationDomain: store === 'local' ? 'local' : 'cloud',
          workspaceId: space.id,
          projectId: project.id,
        },
        renderProject: () => <div>Project board</div>,
      })
      await click(byTestId(`collaboration-project-menu-${project.id}`))
      await click(portalByTestId(`collaboration-project-archive-${project.id}`))
      await click(byTestId('collaboration-project-archive-confirm'))
      expect(byTestId('collaboration-project-archive-confirm').hasAttribute('disabled')).toBe(true)
      expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
      await act(async () => request.resolve())
      await flush()
      expect(api.projects.archive).toHaveBeenCalledOnce()
      const location = JSON.parse(byTestId('test-location').textContent!)
      expect(location.projectId).toBeNull()
      expect(location.workspaceId).toBe(space.id)
      expect(location.workspaceView).toBe('projects')
      expect(
        container.querySelector(`[data-testid="collaboration-workspace-project-${project.id}"]`)
      ).toBeNull()
    }
  )
  it('confirms archive, keeps failures retryable and removes only the archived project', async () => {
    const { api, projects } = createApi()
    const archive = vi
      .fn()
      .mockRejectedValueOnce(new Error('Version conflict'))
      .mockImplementation(async () => {
        projects.splice(0, 1)
      })
    api.projects.archive = archive
    await renderPlatform(api)
    await click(byTestId(`collaboration-project-menu-${project.id}`))
    await click(portalByTestId(`collaboration-project-archive-${project.id}`))
    expect(byTestId('collaboration-project-archive-dialog').textContent).toContain(project.name)
    await click(byTestId('collaboration-project-archive-cancel'))
    expect(archive).not.toHaveBeenCalled()
    await click(byTestId(`collaboration-project-menu-${project.id}`))
    await click(portalByTestId(`collaboration-project-archive-${project.id}`))
    await click(byTestId('collaboration-project-archive-confirm'))
    expect(byTestId('collaboration-project-archive-dialog').textContent).toContain(
      'Version conflict'
    )
    expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
    await click(byTestId('collaboration-project-archive-confirm'))
    expect(archive).toHaveBeenLastCalledWith(project.id, project.version)
    expect(
      container.querySelector('[data-testid="collaboration-project-archive-dialog"]')
    ).toBeNull()
    expect(
      container.querySelector(`[data-testid="collaboration-workspace-project-${project.id}"]`)
    ).toBeNull()
  })

  it('hides archive for read-only cloud members', async () => {
    const { api, projects } = createApi()
    projects[0] = { ...project, access_role: 'Viewer' }
    await renderPlatform(api)
    expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
    expect(
      container.querySelector(`[data-testid="collaboration-project-menu-${project.id}"]`)
    ).toBeNull()
  })
  it('uses a real accessible settings icon in the device catalog', async () => {
    const kind = 'devices'
    const { api } = createApi()
    const manageResource = vi.fn()
    await renderPlatform(api, { manageResource })
    await click(byTestId(`collaboration-primary-${kind}`))
    const button = byTestId(`collaboration-${kind}-page`).querySelector<HTMLButtonElement>(
      '.collaboration-resource-settings-button'
    )!
    expect(button).not.toBeNull()
    expect(button.textContent).toBe('')
    expect(button.getAttribute('aria-label')).toBe('设置')
    expect(button.getAttribute('data-tooltip-label')).toBe('设置')
    expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    await click(button)
    expect(manageResource).toHaveBeenCalledOnce()
  })
  it('shows readiness and management in the profile, keeping the card focused on delegation', async () => {
    const { api } = createApi({
      initialResources: {
        agents: [{ ...agent, status: 'unchecked' }],
        execution_environments: [],
      },
    })
    const manageResource = vi.fn()
    await renderPlatform(api, { manageResource })
    await click(byTestId('collaboration-primary-agents'))

    const row = byTestId(`collaboration-agents-row-${agent.id}`)
    expect(row.querySelector('.collaboration-resource-settings-button')).toBeNull()
    await click(byTestId(`collaboration-agents-profile-${agent.id}`))
    const status = byTestId('collaboration-agent-profile').querySelector(
      '.collaboration-resource-row-status'
    )
    expect(status?.textContent).toBe('可选择')
    expect(status?.getAttribute('data-tone')).toBe('unchecked')
    expect(status?.getAttribute('data-tooltip-label')).toBe('执行时会检查智能体配置及当前权限。')
    await click(byTestId(`collaboration-agent-profile-manage-${agent.id}`))
    expect(manageResource).toHaveBeenCalledOnce()
  })

  it('deletes an agent resource after confirmation', async () => {
    const { api } = createApi()
    await renderPlatform(api)
    await click(byTestId('collaboration-primary-agents'))
    await click(byTestId(`collaboration-agents-profile-${agent.id}`))
    await click(byTestId(`collaboration-agents-delete-${agent.id}`))
    expect(byTestId('collaboration-delete-agent-dialog').textContent).toContain(agent.name)
    vi.mocked(api.resources!.removeAgent!).mockResolvedValueOnce(undefined)
    vi.mocked(api.resources!.list).mockResolvedValueOnce({
      agents: [],
      execution_environments: [],
      unavailableSource: 'cloud',
    })
    await click(byTestId('collaboration-delete-agent-confirm'))

    expect(api.resources?.removeAgent).toHaveBeenCalledWith(agent)
    expect(
      container.querySelector(`[data-testid="collaboration-agents-row-${agent.id}"]`)
    ).toBeNull()
  })
  it('does not expose deletion for a protected agent resource', async () => {
    const protectedAgent = {
      ...agent,
      id: 'default-local-agent',
      name: '当前设备智能体',
      deletable: false,
    }
    const { api } = createApi({
      initialResources: {
        agents: [protectedAgent],
        execution_environments: [],
      },
    })
    await renderPlatform(api)
    await click(byTestId('collaboration-primary-agents'))

    await click(byTestId(`collaboration-agents-profile-${protectedAgent.id}`))
    expect(
      container.querySelector(`[data-testid="collaboration-agents-delete-${protectedAgent.id}"]`)
    ).toBeNull()
  })
  it.each(['zh-CN', 'en'] as const)(
    'does not present Runtime as an agent attribute in %s',
    async locale => {
      const { api } = createApi()
      await renderPlatform(api, { locale })
      await click(byTestId('collaboration-primary-agents'))
      const page = byTestId('collaboration-agents-page')
      expect(page.textContent?.toLowerCase()).not.toContain('runtime')
      expect(page.querySelector('.collaboration-resource-row-runtime')).toBeNull()
      expect(page.querySelector('.collaboration-resource-row-copy small')).toBeNull()
      await change(byTestId('collaboration-agents-search') as HTMLInputElement, 'no-matching-agent')
      expect(page.textContent?.toLowerCase()).not.toContain('runtime')
    }
  )
  it('tracks the selected workspace when navigating between spaces and root pages', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, workspace],
    })
    await renderPlatform(api)
    const row = (id: string) =>
      byTestId(`collaboration-workspace-tree-${id}`).querySelector('.collaboration-workspace-row')!
    expect(container.querySelector('[data-testid="collaboration-domain-local"]')).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-domain-cloud"]')).toBeNull()
    expect(
      container.querySelector(`[data-testid="collaboration-workspace-tree-${localWorkspace.id}"]`)
    ).not.toBeNull()
    expect(
      container.querySelector(`[data-testid="collaboration-workspace-tree-${workspace.id}"]`)
    ).not.toBeNull()
    await click(byTestId(`collaboration-workspace-home-${localWorkspace.id}`))
    expect(row(localWorkspace.id).classList.contains('active')).toBe(true)
    expect(
      row(localWorkspace.id)
        .querySelector('.collaboration-workspace-identity')
        ?.getAttribute('aria-current')
    ).toBe('page')
    await click(byTestId(`collaboration-workspace-home-${workspace.id}`))
    expect(row(workspace.id).classList.contains('active')).toBe(true)
    expect(
      container.querySelector(`[data-testid="collaboration-workspace-tree-${localWorkspace.id}"]`)
    ).not.toBeNull()
    await click(byTestId('collaboration-primary-teams'))
    expect(row(workspace.id).classList.contains('active')).toBe(false)
    expect(
      row(workspace.id)
        .querySelector('.collaboration-workspace-identity')
        ?.hasAttribute('aria-current')
    ).toBe(false)
  })
  it('creates cloud agents from the local domain independently of workspace navigation', async () => {
    const local = { ...agent, location: 'local' as const }
    const cloud = {
      ...availableAgent,
      owner_type: 'user' as const,
      owner_id: '7',
    }
    const { api } = createApi({
      initialResources: { agents: [local], execution_environments: [] },
    })
    const spaces = deferred<CollaborationWorkspace[]>()
    api.workspaces!.list = () => spaces.promise
    api.resources!.agentAccess = {
      listGroups: vi.fn(async () => ({ items: [] })),
      list: vi.fn(),
      change: vi.fn(),
      profile: vi.fn(),
      saveProfile: vi.fn(),
    }
    const requestLogin = vi.fn()
    const accessPanel = (
      <AgentStudioContext.Consumer>{studio => studio?.access?.(false)}</AgentStudioContext.Consumer>
    )
    const showMarket = (authenticated: boolean) =>
      renderPlatform(api, {
        start: {
          rootView: 'agents',
          collaborationDomain: 'local',
        },
        cloudAccess: { authenticated, requestLogin },
        currentUser: { id: 7, name: 'Alice' },
        projectAgentConfiguration: {
          renderDialog: ({ children }) => children,
          renderProjectAgentEditor: () => accessPanel,
          renderAgentCreator: ({ namespace, onCreated }) => (
            <>
              {accessPanel}
              <button
                data-testid="save-cloud-agent"
                onClick={() => onCreated({ name: cloud.name, teamId: cloud.team_id! })}
              >
                {namespace}
              </button>
            </>
          ),
        },
      })
    await showMarket(false)
    await click(byTestId('collaboration-agents-create'))
    expect(requestLogin).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-testid="resource-destination-dialog"]')).toBeNull()

    spaces.resolve([localWorkspace, groupWorkspace])
    await showMarket(true)
    await click(byTestId('collaboration-agents-create'))
    expect(byTestId('agent-access-owner').textContent).toContain('Alice')
    expect(byTestId('save-cloud-agent').textContent).toBe('default')
    vi.mocked(api.resources!.list).mockResolvedValueOnce({
      agents: [local, cloud],
      execution_environments: [],
    })
    await click(byTestId('save-cloud-agent'))
    expect(byTestId(`collaboration-agents-row-${cloud.id}`)).toBeTruthy()
    expect(
      container.querySelector(`[data-testid="collaboration-agents-row-${local.id}"]`)
    ).toBeNull()
    await click(byTestId('collaboration-agents-scope-mine'))
    await click(byTestId(`collaboration-agents-manage-${local.id}`))
    expect(byTestId('agent-studio-local-access')).toBeTruthy()
  })
  it.each(['teams', 'devices'] as const)('requires cloud login before creating %s', async kind => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, workspace, groupWorkspace],
    })
    const requestLogin = vi.fn()
    const renderDeviceCreator = vi.fn(() => null)
    const props = { api, renderDeviceCreator }
    await render(
      <PlatformHarness {...props} cloudAccess={{ authenticated: false, requestLogin }} />
    )
    await click(byTestId(`collaboration-primary-${kind}`))
    await click(byTestId(`collaboration-${kind}-create`))
    expect(
      container.querySelector(`[data-testid="collaboration-${kind}-create-cloud-personal"]`)
    ).toBeNull()
    expect(
      container.querySelector(
        `[data-testid="collaboration-${kind}-create-workspace-${groupWorkspace.id}"]`
      )
    ).toBeNull()
    expect(
      Boolean(container.querySelector(`[data-testid="collaboration-${kind}-create-local"]`))
    ).toBe(false)
    await click(byTestId(`collaboration-${kind}-create-cloud-login`))
    expect(requestLogin).toHaveBeenCalledOnce()
    expect(renderDeviceCreator).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="resource-destination-dialog"]')).toBeNull()

    await render(<PlatformHarness {...props} cloudAccess={{ authenticated: true, requestLogin }} />)
    await click(byTestId(`collaboration-${kind}-create`))
    expect(byTestId(`collaboration-${kind}-create-cloud-personal`)).toBeTruthy()
    expect(
      container.querySelector(`[data-testid="collaboration-${kind}-create-cloud-login"]`)
    ).toBeNull()
    await render(
      <PlatformHarness {...props} cloudAccess={{ authenticated: false, requestLogin }} />
    )
    expect(
      container.querySelector(`[data-testid="collaboration-${kind}-create-cloud-personal"]`)
    ).toBeNull()
    expect(byTestId(`collaboration-${kind}-create-cloud-login`)).toBeTruthy()
  })
  it.each(['agents', 'teams', 'devices'])(
    'renders %s destinations solely from parameters',
    async kind => {
      const selected = vi.fn()
      const closed = vi.fn()
      const disabledSelected = vi.fn()
      await render(
        <ResourceDestinationDialog
          title={kind}
          description="Choose an owner"
          closeLabel="Close"
          options={[
            {
              id: 'ready',
              testId: 'destination-ready',
              label: 'Ready',
              description: 'Available',
              icon: null,
              onSelect: selected,
            },
            {
              id: 'blocked',
              testId: 'destination-blocked',
              label: 'Blocked',
              description: 'Requires a space',
              icon: null,
              disabled: true,
              onSelect: disabledSelected,
            },
          ]}
          onClose={closed}
        />
      )
      expect(document.activeElement).toBe(byTestId('resource-destination-close'))
      expect((byTestId('destination-blocked') as HTMLButtonElement).disabled).toBe(true)
      await click(byTestId('destination-blocked'))
      expect(disabledSelected).not.toHaveBeenCalled()
      expect(closed).not.toHaveBeenCalled()
      await click(byTestId('destination-ready'))
      expect(selected).toHaveBeenCalledOnce()
      expect(closed).toHaveBeenCalledOnce()
      await act(async () => {
        byTestId('resource-destination-dialog').dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          })
        )
      })
      expect(closed).toHaveBeenCalledTimes(2)
    }
  )

  it('keeps collaboration-group owner choices available without cloud spaces', async () => {
    const { api } = createApi({ initialWorkspaces: [localWorkspace] })
    await renderPlatform(api, {
      workspaceOwnerOptions: [{ namespace: 'engineering', label: 'Engineering' }],
    })
    await click(byTestId('collaboration-primary-teams'))
    await click(byTestId('collaboration-teams-create'))
    expect(byTestId('collaboration-teams-create-cloud-personal')).toBeTruthy()
    expect(
      (byTestId('collaboration-teams-create-cloud-personal') as HTMLButtonElement).disabled
    ).toBe(true)
    expect(
      container.querySelector('[data-testid="collaboration-teams-create-owner-engineering"]')
    ).toBeNull()
    await click(byTestId('collaboration-teams-create-cloud-groups'))
    expect(byTestId('collaboration-teams-create-owner-engineering')).toBeTruthy()
    expect(byTestId('resource-destination-dialog').textContent).not.toContain('暂无可用空间')
    await click(byTestId('resource-destination-back'))
    await click(byTestId('resource-destination-close'))
    expect(byTestId('test-location').textContent).toContain('"rootView":"teams"')
  })
  it('renders completed navigation sources while another source is still pending', async () => {
    const localWorkspace = {
      ...workspace,
      id: 'local-workspace',
      location: 'local' as const,
    }
    const localProject = {
      ...project,
      id: 'local-project',
      workspace_id: localWorkspace.id,
      project_store: 'local' as const,
    }
    const cloudWorkspace = { ...workspace, id: 'cloud-workspace' }
    const cloudProject = {
      ...project,
      id: 'cloud-project',
      workspace_id: cloudWorkspace.id,
    }
    const { api: localApi } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [localProject],
    })
    const { api: cloudApi } = createApi({
      initialWorkspaces: [cloudWorkspace],
      initialProjects: [cloudProject],
    })
    const cloudWorkspaces = deferred<CollaborationWorkspace[]>()
    const cloudProjects = deferred<CollaborationProject[]>()
    cloudApi.workspaces!.list = vi.fn(() => cloudWorkspaces.promise)
    cloudApi.projects.list = vi.fn(() => cloudProjects.promise)

    await render(<PlatformControllerHarness api={localApi} navigationApis={[localApi, cloudApi]} />)

    expect(JSON.parse(byTestId('platform-controller-state').textContent ?? '{}')).toMatchObject({
      loading: false,
      error: null,
      workspaceIds: [localWorkspace.id],
      projectIds: [localProject.id],
    })

    cloudWorkspaces.resolve([cloudWorkspace])
    cloudProjects.resolve([cloudProject])
    await flush()

    expect(JSON.parse(byTestId('platform-controller-state').textContent ?? '{}')).toMatchObject({
      loading: false,
      error: null,
      workspaceIds: [localWorkspace.id, cloudWorkspace.id],
      projectIds: [localProject.id, cloudProject.id],
    })
  })

  it('loads every navigation source when restoring a project deep link', async () => {
    const localWorkspace = {
      ...workspace,
      id: 'local-workspace',
      location: 'local' as const,
    }
    const localProject = {
      ...project,
      id: 'local-project',
      workspace_id: localWorkspace.id,
      project_store: 'local' as const,
    }
    const cloudWorkspace = { ...workspace, id: 'cloud-workspace' }
    const cloudProject = {
      ...project,
      id: 'cloud-project',
      workspace_id: cloudWorkspace.id,
    }
    const { api: localApi } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [localProject],
    })
    const { api: cloudApi } = createApi({
      initialWorkspaces: [cloudWorkspace],
      initialProjects: [cloudProject],
    })

    await render(
      <PlatformControllerHarness
        api={localApi}
        navigationApis={[localApi, cloudApi]}
        location={{
          ...initialLocation,
          workspaceId: cloudWorkspace.id,
          projectId: cloudProject.id,
        }}
      />
    )

    expect(JSON.parse(byTestId('platform-controller-state').textContent ?? '{}')).toMatchObject({
      loading: false,
      error: null,
      workspaceIds: [localWorkspace.id, cloudWorkspace.id],
      projectIds: [cloudProject.id],
    })
    expect(localApi.projects.list).toHaveBeenCalled()
    expect(cloudApi.projects.list).toHaveBeenCalled()
  })

  it('reports an incomplete deep-link load when the target project is missing', async () => {
    const localWorkspace = {
      ...workspace,
      id: 'local-workspace',
      location: 'local' as const,
    }
    const localProject = {
      ...project,
      id: 'local-project',
      workspace_id: localWorkspace.id,
      project_store: 'local' as const,
    }
    const cloudWorkspace = { ...workspace, id: 'cloud-workspace' }
    const cloudProject = {
      ...project,
      id: 'cloud-project',
      workspace_id: cloudWorkspace.id,
    }
    const { api: localApi } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [localProject],
    })
    const { api: cloudApi } = createApi({
      initialWorkspaces: [cloudWorkspace],
      initialProjects: [cloudProject],
    })
    cloudApi.projects.list = vi.fn().mockRejectedValue(new Error('cloud projects unavailable'))

    await render(
      <PlatformControllerHarness
        api={localApi}
        navigationApis={[localApi, cloudApi]}
        location={{
          ...initialLocation,
          workspaceId: cloudWorkspace.id,
          projectId: cloudProject.id,
        }}
      />
    )

    expect(JSON.parse(byTestId('platform-controller-state').textContent ?? '{}')).toMatchObject({
      loading: false,
      error: '加载协作空间失败',
    })
  })

  it('marks navigation incomplete when projects fail but preserves loaded workspaces', async () => {
    const cloudWorkspace = { ...workspace, id: 'cloud-workspace' }
    const { api } = createApi({
      initialWorkspaces: [cloudWorkspace],
      initialProjects: [],
    })
    api.projects.list = vi.fn().mockRejectedValue(new Error('projects offline'))

    await render(<PlatformControllerHarness api={api} />)

    expect(JSON.parse(byTestId('platform-controller-state').textContent ?? '{}')).toMatchObject({
      loading: false,
      error: null,
      workspaceIds: [cloudWorkspace.id],
      projectIds: [],
      navigationIncomplete: true,
    })

    await render(
      <PlatformControllerHarness
        api={api}
        location={{ ...initialLocation, workspaceId: cloudWorkspace.id }}
      />
    )

    expect(api.workspaces!.list).toHaveBeenCalledTimes(2)
    expect(api.projects.list).toHaveBeenCalledTimes(2)
  })

  it.each(['Owner', 'project-only'])(
    'keeps the resolved project workspace scope while navigation results arrive separately (%s)',
    async role => {
      const sharedProject = {
        ...project,
        workspace_context: {
          id: workspace.id,
          public_id: 'workspace-public',
          name: workspace.name,
        },
      }
      const { api } = createApi({
        initialProjects: [sharedProject],
        initialWorkspaces: role === 'Owner' ? [workspace] : [],
      })
      const start = {
        ...initialLocation,
        workspaceId: workspace.id,
        projectId: project.id,
      }
      const renderProject = ({ workspace: context }: CollaborationProjectRendererContext) => (
        <output data-testid="project-workspace-role">
          {context && 'access_role' in context ? context.access_role : 'project-only'}
        </output>
      )
      const page = (refreshKey: string) => (
        <PlatformHarness
          api={api}
          start={start}
          renderProject={renderProject}
          refreshKey={refreshKey}
        />
      )
      await render(page('initial'))
      const renderedProject = byTestId('project-workspace-role')
      expect(renderedProject.textContent).toBe(role)

      let finishProjectLoad!: (value: CollaborationProject[]) => void
      vi.mocked(api.projects.list).mockImplementationOnce(
        () => new Promise(resolve => (finishProjectLoad = resolve))
      )
      let finishWorkspaceLoad!: (value: CollaborationWorkspace[]) => void
      vi.mocked(api.workspaces!.list).mockImplementationOnce(
        () => new Promise(resolve => (finishWorkspaceLoad = resolve))
      )
      await render(page('refresh'))
      expect(byTestId('project-workspace-role')).toBe(renderedProject)

      await act(async () => finishProjectLoad([sharedProject]))
      expect(byTestId('project-workspace-role').textContent).toBe(role)

      await act(async () => finishWorkspaceLoad([]))
      expect(byTestId('project-workspace-role').textContent).toBe('project-only')
    }
  )

  it('closes compact navigation after selecting a destination or pressing Escape', async () => {
    const { api } = createApi()
    await renderPlatform(api)
    const toggle = byTestId('collaboration-navigation-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const content = document.getElementById(toggle.getAttribute('aria-controls')!)
    expect(content).toBe(byTestId('collaboration-navigation-content'))
    await click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await click(byTestId('collaboration-primary-home'))
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await click(toggle)
    vi.spyOn(toggle, 'getClientRects').mockReturnValue([
      new DOMRect(0, 0, 200, 44),
    ] as unknown as DOMRectList)
    byTestId('collaboration-primary-home').focus()
    await act(async () =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      )
    )
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(toggle)
  })

  it('pauses hidden home work while compact navigation preserves its draft', async () => {
    const { api } = createApi()
    const page = (refreshKey: string) =>
      renderPlatform(api, {
        refreshKey,
        renderPersonalHome: ({ contentVisible }) => (
          <section data-testid="home-visibility" data-active={String(contentVisible)}>
            <input data-testid="home-draft" defaultValue="Unfinished work" />
          </section>
        ),
      })
    await page('initial')
    const draft = byTestId('home-draft') as HTMLInputElement
    draft.value = 'Keep this draft'
    await page('refresh')
    expect(byTestId('home-draft')).toBe(draft)
    await click(byTestId('collaboration-navigation-toggle'))
    expect(byTestId('home-visibility').getAttribute('data-active')).toBe('false')
    expect(byTestId('home-draft')).toBe(draft)
    await click(byTestId('collaboration-navigation-toggle'))
    expect(byTestId('home-visibility').getAttribute('data-active')).toBe('true')
    expect(draft.value).toBe('Keep this draft')
  })

  it('records a Markdown heading as the Issue title without flattening its body', async () => {
    const { api } = createApi()
    const content = '# 客户反馈处理流程\n\n本周需要整理反馈。\n\n## 验收结果\n- 保留草稿'
    await renderPlatform(api, {
      currentUser: { id: 7, name: '李明' },
      renderPersonalHome: ({ createIssue }) => <>{createIssue}</>,
      renderIssueComposer: props => (
        <button data-testid="record-markdown" onClick={() => props.onSubmit(content)}>
          Record
        </button>
      ),
    })
    await click(byTestId('record-markdown'))
    expect(api.issues.create).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({
        title: '客户反馈处理流程',
        description: content,
      })
    )
  })

  it.each([false, true])(
    'shows project load failure and retries all sources from a cached workspace: %s',
    async insideWorkspace => {
      const localProject = {
        ...project,
        id: 'local-project',
        name: 'Local project',
        workspace_id: localWorkspace.id,
        project_store: 'local' as const,
      }
      const { api: localApi } = createApi({
        initialWorkspaces: [localWorkspace],
        initialProjects: [localProject],
      })
      const { api: cloudApi } = createApi({
        initialWorkspaces: [workspace],
        initialProjects: [project],
      })
      const pending = deferred<CollaborationProject[]>()
      cloudApi.projects.list = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockRejectedValue(new Error('projects offline'))

      await render(
        <PlatformHarness
          api={localApi}
          navigationApis={[localApi, cloudApi]}
          start={
            insideWorkspace
              ? {
                  ...initialLocation,
                  collaborationDomain: 'local',
                  workspaceId: localWorkspace.id,
                }
              : { ...initialLocation, collaborationDomain: 'local' }
          }
        />
      )

      expect(byTestId(`collaboration-workspace-project-${localProject.id}`)).toBeTruthy()
      expect(container.querySelector('[data-testid="collaboration-navigation-error"]')).toBeNull()
      pending.reject(new Error('projects offline'))
      await flush()

      expect(byTestId('collaboration-navigation-error').textContent).toContain(
        '部分分组或项目加载失败'
      )
      expect(byTestId(`collaboration-workspace-project-${localProject.id}`)).toBeTruthy()
      expect(
        container.querySelector(`[data-testid="collaboration-workspace-${workspace.id}"]`)
      ).not.toBeNull()
      expect(
        container.querySelector(`[data-testid="collaboration-workspace-project-${project.id}"]`)
      ).toBeNull()

      await click(byTestId('collaboration-navigation-retry'))
      expect(byTestId('collaboration-navigation-error')).toBeTruthy()
      expect(cloudApi.projects.list).toHaveBeenCalledTimes(2)
      expect(byTestId(`collaboration-workspace-project-${localProject.id}`)).toBeTruthy()

      const retry = deferred<CollaborationProject[]>()
      vi.mocked(cloudApi.projects.list).mockReturnValueOnce(retry.promise)
      await click(byTestId('collaboration-navigation-retry'))
      expect(container.querySelector('[data-testid="collaboration-navigation-error"]')).toBeNull()
      expect(byTestId(`collaboration-workspace-project-${localProject.id}`)).toBeTruthy()
      retry.resolve([project])
      await flush()

      expect(cloudApi.projects.list).toHaveBeenCalledTimes(3)
      expect(container.querySelector('[data-testid="collaboration-navigation-error"]')).toBeNull()
      await click(byTestId(`collaboration-workspace-toggle-${workspace.id}`))
      const cloudTree = byTestId(`collaboration-workspace-tree-${workspace.id}`)
      expect(
        cloudTree.querySelector(`[data-testid="collaboration-workspace-project-${project.id}"]`)
      ).not.toBeNull()
      expect(
        cloudTree.querySelector(
          `[data-testid="collaboration-workspace-project-${localProject.id}"]`
        )
      ).toBeNull()
    }
  )

  it('keeps a collapsed selected workspace collapsed when navigation refreshes', async () => {
    const { api } = createApi()
    const start = { ...initialLocation, workspaceId: workspace.id }
    const toggle = () => byTestId(`collaboration-workspace-toggle-${workspace.id}`)

    await render(<PlatformHarness api={api} start={start} />)
    expect(toggle().getAttribute('aria-expanded')).toBe('true')

    await click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('false')

    await render(<PlatformHarness api={api} refreshKey="navigation-refresh" start={start} />)
    await flush()

    expect(api.workspaces.list).toHaveBeenCalledTimes(2)
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })

  it('moves whole workspaces between peer personal categories without granting workspace permissions', async () => {
    const { api } = createApi({
      initialWorkspaces: [{ ...workspace, access_role: 'Viewer' }, groupWorkspace],
      initialProjects: [project],
    })
    const open = (accountScope = 'one') =>
      renderPlatform(api, { accountScope, capabilities: { projectNavigation: 'projects' } })
    const tree = () => byTestId('collaboration-project-tree')
    const workspaceRow = () => byTestId('collaboration-workspace-tree-' + workspace.id)
    const projectRow = () => byTestId('collaboration-workspace-project-' + project.id)
    const menu = () =>
      click(workspaceRow().querySelector('.collaboration-workspace-action-trigger')!)
    const saveName = async (name: string) => {
      await change(portalByTestId('workspace-group-name') as HTMLInputElement, name)
      await click(portalByTestId('workspace-group-save'))
    }
    await open()
    expect(container.querySelector('[data-testid^="workspace-section-category:"]')).toBeNull()
    await menu()
    expect(
      document.querySelector('[data-testid="collaboration-workspace-nav-settings"]')
    ).toBeNull()
    expect(
      document.querySelector('[data-testid="collaboration-workspace-nav-create-project"]')
    ).toBeNull()
    await click(portalByTestId('workspace-move'))
    expect(document.querySelector('[data-testid^="workspace-move-target-"]')).toBeNull()
    await click(portalByTestId('workspace-create-and-move'))
    await saveName('Test')
    const custom = () =>
      container.querySelector<HTMLElement>('[data-testid^="workspace-section-category:"]')!
    expect(custom().parentElement).toBe(tree().parentElement)
    expect(custom().contains(workspaceRow())).toBe(true)
    expect(workspaceRow().contains(projectRow())).toBe(true)
    expect(tree().contains(workspaceRow())).toBe(false)
    await click(byTestId('collaboration-section-toggle-workspaces'))
    await click(byTestId('workspace-move-undo'))
    expect(tree().contains(workspaceRow())).toBe(true)
    await menu()
    await click(portalByTestId('workspace-move'))
    await click(document.querySelector('[data-testid^="workspace-move-target-category:"]')!)
    await open('two')
    expect(custom()).toBeNull()
    expect(tree().contains(workspaceRow())).toBe(true)
    await render(<></>)
    await open()
    expect(custom().contains(projectRow())).toBe(true)
    await click(container.querySelector('[data-testid^="workspace-group-menu-category:"]')!)
    await click(portalByTestId('workspace-group-remove'))
    await click(portalByTestId('workspace-group-delete-confirm'))
    expect(custom()).toBeNull()
    expect(tree().contains(projectRow())).toBe(true)
    expect(api.projects.create).not.toHaveBeenCalled()
  })

  it('preserves personal categories when a rename fails and saves the retry', async () => {
    const { api } = createApi()
    const open = () => renderPlatform(api, { capabilities: { projectNavigation: 'projects' } })
    const saveName = async (name: string) => {
      await change(portalByTestId('workspace-group-name') as HTMLInputElement, name)
      await click(portalByTestId('workspace-group-save'))
    }
    await open()
    await click(byTestId('workspace-group-create'))
    await saveName('Work')
    const heading = () =>
      container.querySelector('[data-testid^="collaboration-section-toggle-category:"]')!
    await click(container.querySelector('[data-testid^="workspace-group-menu-category:"]')!)
    await click(portalByTestId('workspace-group-rename'))
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    try {
      await saveName('Daily')
      expect(heading().textContent).toBe('Work')
      expect(portalByTestId('workspace-group-name-overlay').textContent).toContain('无法保存')
    } finally {
      write.mockRestore()
    }
    await click(portalByTestId('workspace-group-save'))
    await render(<></>)
    await open()
    expect(heading().textContent).toBe('Daily')
  })

  it('saves personal sidebar layout without changing workspace ownership and restores hidden groups', async () => {
    const second = { ...project, id: 'second', name: 'Second' }
    const { api } = createApi({
      initialWorkspaces: [workspace, { ...groupWorkspace, access_role: 'Viewer' }],
      initialProjects: [project, second],
    })
    const open = (accountScope = 'first') =>
      renderPlatform(api, { accountScope, capabilities: { projectNavigation: 'projects' } })
    const tree = () => byTestId('collaboration-project-tree')
    const key = 'workspace:' + groupWorkspace.id
    const group = () => byTestId('collaboration-workspace-tree-' + workspace.id)
    const projectRow = (id: string) =>
      byTestId('collaboration-workspace-project-' + id).parentElement!
    const drag = async (from: HTMLElement, to: HTMLElement) => {
      const dataTransfer = { setData: vi.fn() }
      await act(async () => {
        for (const type of ['dragstart', 'dragover', 'drop', 'dragend']) {
          const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
            dataTransfer,
          })
          ;(type === 'dragstart' || type === 'dragend' ? from : to).dispatchEvent(event)
        }
      })
    }
    await open()
    const initial = group().querySelector('nav')!.textContent
    await drag(projectRow(project.id), projectRow(second.id))
    const sorted = group().querySelector('nav')!.textContent
    expect(sorted).not.toBe(initial)
    await click(byTestId('collaboration-section-toggle-workspaces'))
    await click(byTestId('layout-open-workspaces'))
    const manager = () => portalByTestId('layout-list-workspaces')
    const row = () => portalByTestId('layout-row-' + key)
    await drag(row(), portalByTestId('layout-row-personal'))
    expect(manager().querySelector('[data-testid^="layout-row-"]')).toBe(row())
    await click(portalByTestId('layout-pin-' + key))
    await click(portalByTestId('layout-visible-personal'))
    await click(portalByTestId('layout-done'))
    await click(byTestId('collaboration-section-toggle-workspaces'))
    expect(tree().firstElementChild?.textContent).toContain(groupWorkspace.name)
    expect(tree().textContent).not.toContain('个人分组')
    await open('second')
    expect(tree().textContent).toContain('个人分组')
    await render(<></>)
    await open()
    expect(tree().textContent).not.toContain('个人分组')
    expect(group().querySelector('nav')!.textContent).toBe(sorted)
    await click(byTestId('layout-open-workspaces'))
    expect(portalByTestId('layout-pin-' + key).getAttribute('aria-pressed')).toBe('true')
    await click(portalByTestId('layout-reset'))
    await click(portalByTestId('layout-done'))
    expect(tree().firstElementChild?.textContent).toContain('个人分组')
    expect(group().querySelector('nav')!.textContent).toBe(initial)
  })

  it('restores sidebar sections independently without resetting nested groups', async () => {
    const pinned = { ...project, id: 'pinned' }
    const { api } = createApi({ initialProjects: [project, pinned] })
    const open = (accountScope: string) =>
      renderPlatform(api, {
        accountScope,
        capabilities: { projectNavigation: 'projects' },
        projectPins: {
          keys: ['backend:pinned'],
          heading: '常用项目',
          pinLabel: '置顶',
          unpinLabel: '取消置顶',
          saveError: '保存失败',
          setPinned: async () => {},
        },
      })
    const section = (name: string) => byTestId('collaboration-section-toggle-' + name)
    const nested = () => byTestId('collaboration-workspace-toggle-' + workspace.id)
    await open('one')
    await click(byTestId('workspace-group-create'))
    await change(portalByTestId('workspace-group-name') as HTMLInputElement, 'Personal')
    await click(portalByTestId('workspace-group-save'))
    const custom = () =>
      container.querySelector('[data-testid^="collaboration-section-toggle-category:"]')!
    await click(nested())
    await click(section('workspaces'))
    await click(section('pinned'))
    expect(container.querySelector('[data-testid="collaboration-project-tree"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-workspace-project-pinned"]')
    ).toBeNull()
    await render(<></>)
    await open('one')
    expect(section('pinned').getAttribute('aria-expanded')).toBe('false')
    expect(section('workspaces').getAttribute('aria-expanded')).toBe('false')
    expect(custom().getAttribute('aria-expanded')).toBe('true')
    await click(section('workspaces'))
    expect(nested().getAttribute('aria-expanded')).toBe('false')
    await click(custom())
    expect(byTestId('workspace-group-create')).toBeTruthy()
    await open('two')
    expect(custom()).toBeNull()
    expect(byTestId('collaboration-workspace-project-pinned')).toBeTruthy()
    await open('one')
    expect(custom().getAttribute('aria-expanded')).toBe('false')
    expect(section('workspaces').getAttribute('aria-expanded')).toBe('true')
  })

  it('remembers manual expansion per account when reopening a selected project', async () => {
    const { api } = createApi({
      initialWorkspaces: [workspace, localWorkspace],
      initialProjects: [
        project,
        { ...project, id: 'personal', workspace_id: localWorkspace.id, project_store: 'local' },
      ],
    })
    const personal = () => byTestId(`collaboration-workspace-toggle-${localWorkspace.id}`)
    const toggle = () => byTestId(`collaboration-workspace-toggle-${workspace.id}`)
    const open = (accountScope: string) =>
      renderPlatform(api, {
        accountScope,
        capabilities: { projectNavigation: 'projects' },
        start: { projectId: project.id, workspaceId: workspace.id },
      })

    await open('first')
    await click(personal())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    await click(toggle())
    await render(<></>)
    await open('first')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(personal().getAttribute('aria-expanded')).toBe('false')
    await open('second')
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    await open('first')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    await click(toggle())
    await render(<></>)
    await open('first')
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(personal().getAttribute('aria-expanded')).toBe('false')
  })

  it('enters a cached local workspace without retrying an unavailable cloud source', async () => {
    const localWorkspace = {
      ...workspace,
      id: 'local-workspace',
      location: 'local' as const,
    }
    const localProject = {
      ...project,
      id: 'local-project',
      workspace_id: localWorkspace.id,
      project_store: 'local' as const,
    }
    const { api: localApi } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [localProject],
    })
    const { api: cloudApi } = createApi({
      initialWorkspaces: [],
      initialProjects: [],
    })
    cloudApi.workspaces!.list = vi.fn().mockRejectedValue(new Error('cloud unavailable'))
    cloudApi.projects.list = vi.fn().mockRejectedValue(new Error('cloud unavailable'))

    await render(<PlatformControllerHarness api={localApi} navigationApis={[localApi, cloudApi]} />)
    expect(cloudApi.workspaces.list).toHaveBeenCalledOnce()
    expect(cloudApi.projects.list).toHaveBeenCalledOnce()

    await render(
      <PlatformControllerHarness
        api={localApi}
        navigationApis={[localApi, cloudApi]}
        location={{ ...initialLocation, workspaceId: localWorkspace.id }}
      />
    )

    expect(cloudApi.workspaces.list).toHaveBeenCalledOnce()
    expect(cloudApi.projects.list).toHaveBeenCalledOnce()
    expect(JSON.parse(byTestId('platform-controller-state').textContent ?? '{}')).toMatchObject({
      loading: false,
      error: null,
      workspaceIds: [localWorkspace.id],
      projectIds: [localProject.id],
    })
  })

  it('keeps an emptied local workspace covered after archiving its final project', async () => {
    const cachedLocalWorkspace = {
      ...localWorkspace,
      project_count: 1,
    }
    const otherLocalWorkspace = {
      ...localWorkspace,
      id: 'other-local-workspace',
      name: '另一个本地空间',
    }
    const localProject = {
      ...project,
      id: 'local-project',
      workspace_id: cachedLocalWorkspace.id,
      project_store: 'local' as const,
    }
    const { api: localApi, projects } = createApi({
      initialWorkspaces: [cachedLocalWorkspace, otherLocalWorkspace],
      initialProjects: [localProject],
    })
    localApi.projects.archive = vi.fn(async () => {
      projects.splice(0, 1)
    })
    const { api: cloudApi } = createApi({
      initialWorkspaces: [],
      initialProjects: [],
    })
    cloudApi.workspaces!.list = vi.fn().mockRejectedValue(new Error('cloud unavailable'))
    cloudApi.projects.list = vi.fn().mockRejectedValue(new Error('cloud unavailable'))

    await render(
      <PlatformHarness
        api={localApi}
        navigationApis={[localApi, cloudApi]}
        start={{
          ...initialLocation,
          collaborationDomain: 'local',
          workspaceId: cachedLocalWorkspace.id,
          projectId: localProject.id,
        }}
        renderProject={() => <div>Project board</div>}
      />
    )
    expect(cloudApi.workspaces.list).toHaveBeenCalledOnce()
    expect(cloudApi.projects.list).toHaveBeenCalledOnce()
    await click(byTestId(`collaboration-project-menu-${localProject.id}`))
    await click(portalByTestId(`collaboration-project-archive-${localProject.id}`))
    await click(byTestId('collaboration-project-archive-confirm'))
    await flush()
    expect(cloudApi.workspaces.list).toHaveBeenCalledOnce()
    expect(cloudApi.projects.list).toHaveBeenCalledOnce()
    await click(byTestId(`collaboration-workspace-home-${otherLocalWorkspace.id}`))
    expect(cloudApi.workspaces.list).toHaveBeenCalledOnce()
    expect(cloudApi.projects.list).toHaveBeenCalledOnce()
    await click(byTestId(`collaboration-workspace-home-${cachedLocalWorkspace.id}`))

    expect(cloudApi.workspaces.list).toHaveBeenCalledOnce()
    expect(cloudApi.projects.list).toHaveBeenCalledOnce()
    expect(JSON.parse(byTestId('test-location').textContent ?? '{}')).toMatchObject({
      workspaceId: cachedLocalWorkspace.id,
      projectId: null,
    })
  })

  it('reuses a completed empty navigation cache', async () => {
    const { api } = createApi({
      initialWorkspaces: [],
      initialProjects: [],
    })

    await render(<PlatformControllerHarness api={api} />)
    await render(
      <PlatformControllerHarness
        api={api}
        location={{ ...initialLocation, workspaceId: workspace.id }}
      />
    )

    expect(api.workspaces!.list).toHaveBeenCalledOnce()
    expect(api.projects.list).toHaveBeenCalledOnce()
  })

  it('loads Agent resources on the teams page', async () => {
    const { api } = createApi()

    await render(
      <PlatformControllerHarness api={api} location={{ ...initialLocation, rootView: 'teams' }} />
    )

    expect(api.resources!.list).toHaveBeenCalledOnce()
  })

  it('loads navigation without personal work or execution data on the home page', async () => {
    const { api } = createApi()
    const listMyWork = vi.fn().mockRejectedValue(new Error('my work unavailable'))
    const listExecutions = vi.fn().mockRejectedValue(new Error('runs unavailable'))
    api.myWork = { list: listMyWork }
    api.executions.list = listExecutions

    await render(<PlatformControllerHarness api={api} location={initialLocation} />)

    const state = JSON.parse(byTestId('platform-controller-state').textContent ?? '{}')
    expect(listMyWork).not.toHaveBeenCalled()
    expect(listExecutions).not.toHaveBeenCalled()
    expect(state).toEqual({
      loading: false,
      error: null,
      navigationIncomplete: false,
      workspaceIds: [workspace.id],
      projectIds: [project.id],
      myWork: [],
    })
  })

  it('keeps unread assigned tasks in the inbox', async () => {
    const { api } = createApi()
    const humanIssue = {
      ...issue,
      id: 'human-work-1',
      project_key: project.project_key,
      project_name: project.name,
      is_unread: true,
    }
    api.myWork = {
      list: emptyAsync([
        humanIssue,
        {
          ...issue,
          id: 'ordinary-work-1',
          project_key: project.project_key,
          project_name: project.name,
        },
      ]),
    }

    await renderPlatform(api, { start: { rootView: 'inbox' } })
    expect(byTestId('collaboration-home-work-human-work-1')).toBeTruthy()
    expect(container.querySelector('[data-testid="collaboration-my-work-human-filter"]')).toBeNull()
    expect(byTestId('collaboration-work-group-assigned')).toBeTruthy()
    expect(byTestId('collaboration-home-work-human-work-1')).toBeTruthy()
    expect(
      container.querySelector('[data-testid="collaboration-home-work-ordinary-work-1"]')
    ).toBeNull()
  })

  it('reports readiness only after the initial platform data is loaded', async () => {
    const { api } = createApi()
    const onReady = vi.fn()
    await renderPlatform(api, { onReady })

    expect(api.workspaces?.list).toHaveBeenCalledOnce()
    expect(onReady).toHaveBeenCalledOnce()
  })

  it('lists projects directly under their workspace on the spaces page', async () => {
    const { api } = createApi()
    await renderPlatform(api)

    expect(api.projects.list).toHaveBeenCalledWith()
    expect(byTestId(`collaboration-workspace-${workspace.id}`)).toBeTruthy()
    expect(byTestId('collaboration-issue-home')).toBeTruthy()
    expect(byTestId(`collaboration-workspace-tree-${workspace.id}`)).toBeTruthy()
    expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
    expect(container.querySelector('.collaboration-workspace-card')).toBeNull()

    const navigationTree = byTestId('collaboration-platform-sidebar').querySelector(
      '.collaboration-workspace-tree'
    )
    await click(byTestId(`collaboration-workspace-project-${project.id}`))
    expect(
      byTestId('collaboration-platform-sidebar').querySelector('.collaboration-workspace-tree')
    ).toBe(navigationTree)
    expect(byTestId('test-location').textContent).toContain(`"workspaceId":"${workspace.id}"`)
    expect(byTestId('test-location').textContent).toContain(`"projectId":"${project.id}"`)
    expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
  })

  it('opens the project board and settings without a trailing conversation action', async () => {
    const { api } = createApi()
    const openProjectConversation = vi.fn()
    await renderPlatform(api, { openProjectConversation })
    const projectButton = byTestId(`collaboration-workspace-project-${project.id}`)
    expect(projectButton.querySelector('svg')).toBeNull()
    expect(
      container.querySelector(
        `[data-testid="collaboration-project-new-conversation-${project.id}"]`
      )
    ).toBeNull()
    await click(projectButton)
    expect(JSON.parse(byTestId('test-location').textContent!)).toMatchObject({
      projectId: project.id,
      projectView: 'board',
    })
    expect(openProjectConversation).not.toHaveBeenCalled()
    expect(api.issues.create).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'starts an independent Issue without a project, empty workspace catalog: %s',
    async emptyWorkspaces => {
      const { api } = createApi({
        initialProjects: [],
        ...(emptyWorkspaces ? { initialWorkspaces: [] } : {}),
      })
      const createIndependentIssue = vi.fn()
      await renderPlatform(api, { createIndependentIssue })
      expect(byTestId('collaboration-first-issue-starter').textContent).toContain('从第一件事开始')
      expect(
        container.querySelector('[data-testid="collaboration-first-project-create"]')
      ).toBeNull()
      await click(byTestId('collaboration-first-issue-create'))
      expect(createIndependentIssue).toHaveBeenCalledOnce()
      expect(api.projects.create).not.toHaveBeenCalled()
      expect(api.workspaces!.create).not.toHaveBeenCalled()
    }
  )

  it('starts the first project from collaboration home and preserves its workspace', async () => {
    const { api } = createApi({ initialProjects: [] })
    await renderPlatform(api)

    expect(byTestId('collaboration-first-project-starter')).toBeTruthy()
    await chooseBlankProjectCreation()
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: project.name,
        workspaceId: workspace.id,
      })
    )
    expect(byTestId('test-location').textContent).toContain(`"workspaceId":"${workspace.id}"`)
    expect(byTestId('test-location').textContent).toContain(`"projectId":"${project.id}"`)
  })

  it('selects workspace people and searched people before creating a project', async () => {
    const { api } = createApi({ initialProjects: [] })
    await renderPlatform(api, { currentUser: { id: 1, name: '我' } })
    await chooseBlankProjectCreation()
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-member-' + member.user_id))
    expect(container.querySelector('[aria-label="取消 ' + member.user_name + '"]')).toBeTruthy()
    expect(
      document.body.querySelector(
        '[data-testid="collaboration-project-create-member-' + member.user_id + '"]'
      )
    ).toBeNull()
    await change(
      portalByTestId('collaboration-project-create-people-search') as HTMLInputElement,
      '王芳'
    )
    await act(async () => {
      await vi.waitFor(() => expect(api.members.searchUsers).toHaveBeenCalledWith('王芳'))
    })
    await click(portalByTestId('collaboration-project-create-member-8'))
    expect(container.querySelector('[aria-label="取消 王芳"]')).toBeTruthy()
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.members.add).toHaveBeenCalledWith(project.id, 8, 'Developer')
    expect(api.members.add).not.toHaveBeenCalledWith(project.id, 1, 'Developer')
  })

  it('removes a selected person before project creation', async () => {
    const { api } = createApi({ initialProjects: [] })
    await renderPlatform(api, { currentUser: { id: 1, name: '我' } })
    await chooseBlankProjectCreation()
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-member-' + member.user_id))
    await click(container.querySelector('[aria-label="取消 ' + member.user_name + '"]')!)
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.members.add).not.toHaveBeenCalled()
  })

  it('shows people search failures and recovers on the next query', async () => {
    const { api } = createApi({ initialProjects: [] })
    vi.mocked(api.members.searchUsers).mockRejectedValueOnce(new Error('offline'))
    await renderPlatform(api)
    await chooseBlankProjectCreation()
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await change(
      portalByTestId('collaboration-project-create-people-search') as HTMLInputElement,
      '王'
    )
    await act(async () => {
      await vi.waitFor(() => expect(api.members.searchUsers).toHaveBeenCalledWith('王'))
    })
    expect(document.body.textContent).toContain('人员搜索失败')
    await change(
      portalByTestId('collaboration-project-create-people-search') as HTMLInputElement,
      '王芳'
    )
    await act(async () => {
      await vi.waitFor(() => expect(api.members.searchUsers).toHaveBeenCalledWith('王芳'))
    })
    expect(document.body.textContent).not.toContain('人员搜索失败')
  })

  it('locks collaborator edits while project creation is pending and restores them after failure', async () => {
    const { api } = createApi({ initialProjects: [] })
    const pending = deferred<CollaborationProject>()
    api.projects.create = vi.fn(() => pending.promise)
    await renderPlatform(api, { currentUser: { id: 1, name: '我' } })
    await chooseBlankProjectCreation()
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-member-' + member.user_id))
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    expect(portalByTestId('collaboration-project-create-collaborator-menu')).toBeTruthy()
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledOnce()
    expect(byTestId('collaboration-project-create-add-collaborator').matches(':disabled')).toBe(
      true
    )
    expect(
      container.querySelector('[aria-label="取消 ' + member.user_name + '"]')!.matches(':disabled')
    ).toBe(true)
    expect(
      document.body.querySelector('[data-testid="collaboration-project-create-collaborator-menu"]')
    ).toBeNull()
    await act(async () => pending.reject(new Error('Project service unavailable')))
    expect(byTestId('collaboration-project-create-add-collaborator').matches(':disabled')).toBe(
      false
    )
    const remove = container.querySelector('[aria-label="取消 ' + member.user_name + '"]')!
    expect(remove.matches(':disabled')).toBe(false)
    await click(remove)
    expect(container.querySelector('[aria-label="取消 ' + member.user_name + '"]')).toBeNull()
  })

  it('keeps collaborator edits locked after project setup partially fails', async () => {
    const { api } = createApi({ initialProjects: [] })
    vi.mocked(api.members.add).mockRejectedValueOnce(new Error('Member service unavailable'))
    await renderPlatform(api, { currentUser: { id: 1, name: '我' } })
    await chooseBlankProjectCreation()
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await change(
      portalByTestId('collaboration-project-create-people-search') as HTMLInputElement,
      '王芳'
    )
    await act(async () => {
      await vi.waitFor(() => expect(api.members.searchUsers).toHaveBeenCalledWith('王芳'))
    })
    await click(portalByTestId('collaboration-project-create-member-8'))
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.members.add).toHaveBeenCalledWith(project.id, 8, 'Developer')
    expect(byTestId('collaboration-project-create-add-collaborator').matches(':disabled')).toBe(
      true
    )
    expect(container.querySelector('[aria-label="取消 王芳"]')!.matches(':disabled')).toBe(true)
  })

  it('starts without Agents and lets the user add the local Agent manually', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
      initialResources: {
        agents: [],
        execution_environments: [environment],
      },
    })
    const localAgent: CollaborationOwnedAgent = {
      ...agent,
      id: 'local-agent-1',
      team_id: undefined,
      name: '当前设备智能体',
      location: 'local',
      owner_id: localWorkspace.id,
      owner_name: localWorkspace.name,
      project_binding_input: {
        name: 'current-device-agent',
        displayName: '当前设备智能体',
        runtime: 'codex',
        model: null,
      },
    }
    api.resources!.list = vi.fn(async () => ({
      agents: [localAgent],
      execution_environments: [environment],
    }))
    api.agents.create = vi.fn(async () => localAgent)

    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['local'],
      },
      start: { collaborationDomain: 'local' },
    })

    expect(container.textContent).not.toContain('下一步再选择保存在本地或云端')
    await chooseBlankProjectCreation()
    expect(container.textContent).toContain('项目协作者')
    expect(container.textContent).toContain('我')
    expect(container.textContent).not.toContain('当前设备智能体')
    expect(container.querySelector('[aria-label="取消 当前设备智能体"]')).toBeNull()
    expect(container.textContent).not.toContain('小组负责人')
    expect(
      container.querySelector('[data-testid="collaboration-project-create-leader"]')
    ).toBeNull()
    expect(
      byTestId('template-environment-selection-toggle').getAttribute('aria-expanded') === 'true'
    ).toBe(false)
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-collaborator-tab-agents'))
    expect(
      document.body.querySelector('[data-testid="collaboration-project-create-default-agent"]')
    ).toBeNull()
    expect(document.body.textContent).toContain('当前设备智能体')
    await click(portalByTestId(`collaboration-project-create-agent-${localAgent.id}`))
    expect(container.textContent).toContain('当前设备智能体')

    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({ includeDefaultAgent: true })
    )
    expect(api.agents.create).toHaveBeenCalledWith(project.id, {
      name: 'current-device-agent',
      displayName: '当前设备智能体',
      runtime: 'codex',
      model: null,
    })
  })

  it('creates a cloud project without automatically adding the current-device Agent', async () => {
    const currentDeviceAgent: CollaborationOwnedAgent = {
      ...agent,
      id: 'cloud-workspace-current-device-agent',
      team_id: undefined,
      name: '当前设备智能体',
      location: 'local',
      owner_id: workspace.id,
      owner_name: workspace.name,
      project_binding_input: {
        name: 'current-device-agent',
        displayName: '当前设备智能体',
        runtime: 'codex',
        model: null,
      },
    }
    const { api } = createApi({
      initialProjects: [],
      initialResources: {
        agents: [currentDeviceAgent],
        execution_environments: [],
      },
    })
    api.resources!.list = vi.fn(async () => ({
      agents: [currentDeviceAgent],
      execution_environments: [],
    }))
    api.agents.list = emptyAsync([])
    api.agents.create = vi.fn(async () => currentDeviceAgent)

    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    expect(container.textContent).not.toContain('当前设备智能体')
    expect(container.querySelector('[aria-label="取消 当前设备智能体"]')).toBeNull()

    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.agents.create).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'does not include an unselected local Agent (removed after selection: %s)',
    async removeAfterSelection => {
      const defaultAgent: CollaborationOwnedAgent = {
        ...agent,
        id: 'default-local-agent',
        team_id: undefined,
        name: '当前设备智能体',
        location: 'local',
        owner_id: localWorkspace.id,
        owner_name: localWorkspace.name,
        project_binding_input: {
          name: 'current-device-agent',
          displayName: '当前设备智能体',
          runtime: 'codex',
          model: null,
        },
      }
      const { api } = createApi({
        initialWorkspaces: [localWorkspace],
        initialProjects: [],
        initialResources: {
          agents: [defaultAgent],
          execution_environments: [],
        },
      })
      api.resources!.list = vi.fn(async () => ({
        agents: [defaultAgent],
        execution_environments: [],
      }))

      await renderPlatform(api, {
        capabilities: {
          workspaceLocations: ['local'],
        },
        start: { collaborationDomain: 'local' },
      })
      await chooseBlankProjectCreation()
      if (removeAfterSelection) {
        await click(byTestId('collaboration-project-create-add-collaborator'))
        await click(portalByTestId('collaboration-project-create-collaborator-tab-agents'))
        await click(portalByTestId(`collaboration-project-create-agent-${defaultAgent.id}`))
        await click(
          container.querySelector<HTMLButtonElement>('[aria-label="取消 当前设备智能体"]')!
        )
      }
      await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
      await click(byTestId('collaboration-project-create-confirm'))

      expect(api.projects.create).toHaveBeenCalledWith(
        expect.objectContaining({ includeDefaultAgent: false })
      )
      expect(api.agents.create).not.toHaveBeenCalled()
    }
  )

  it('recommends a group for two Agents and shows the working lead after applying AI division', async () => {
    vi.useFakeTimers()
    const agents = [agent, { ...agent, id: 'agent-2', team_id: 12, name: '设计智能体' }]
    const generateProjectCollaborationGroupDraft = vi.fn(
      async (
        input,
        onProgress?: (phase: 'preparing' | 'generating') => void,
        onEvent?: (event: ProjectCreateCollaborationGroupGenerationEvent) => void
      ) => {
        onProgress?.('generating')
        onEvent?.({
          type: 'participant_started',
          kind: 'agent',
          id: input.agents[0]!.id,
          leader: true,
        })
        await new Promise(resolve => window.setTimeout(resolve, 100))
        onEvent?.({
          type: 'participant_responsibility',
          kind: 'agent',
          id: input.agents[0]!.id,
          text: '拆解任务并综合验收',
        })
        await new Promise(resolve => window.setTimeout(resolve, 200))
        onEvent?.({
          type: 'participant_started',
          kind: 'agent',
          id: input.agents[1]!.id,
          leader: false,
        })
        onEvent?.({
          type: 'participant_responsibility',
          kind: 'agent',
          id: input.agents[1]!.id,
          text: '负责交互设计',
        })
        for (const text of ['确认目标与验收条件', '处理阻塞并反馈决策']) {
          onEvent?.({
            type: 'participant_responsibility',
            kind: 'human',
            id: String(input.currentUser.id),
            text,
          })
        }
        onEvent?.({
          type: 'principle',
          text: '负责人拆解、分派、验收并汇总',
        })
        onEvent?.({
          type: 'stage',
          id: 'planning',
          name: '目标澄清与任务拆解',
        })
        await new Promise(resolve => window.setTimeout(resolve, 300))
        return {
          name: '产品交付小组',
          description: '协调产品交付',
          instructions: '负责人拆解、分派、验收并汇总',
          leader: {
            kind: 'agent' as const,
            id: input.agents[0]!.id,
            responsibility: '',
          },
          members: [
            {
              kind: 'human' as const,
              id: String(input.currentUser.id),
              responsibility: '确认目标与验收条件\n处理阻塞并反馈决策',
            },
            ...input.agents.slice(1).map(candidate => ({
              kind: 'agent' as const,
              id: candidate.id,
              responsibility: '专项执行',
            })),
          ],
          stages: [
            {
              id: 'delivery',
              name: '协同交付',
              description: '完成实现和验收',
              assignee: {
                kind: 'agent' as const,
                id: input.agents[1]!.id,
                responsibility: '专项执行',
              },
            },
          ],
          executionRequirements: { requiredTags: [] },
        }
      }
    )
    const { api } = createApi({
      initialProjects: [],
      initialResources: {
        agents,
        execution_environments: [],
      },
    })

    await renderPlatform(api, {
      start: { workspaceId: workspace.id },
      generateProjectCollaborationGroupDraft,
      loadProjectCollaborationGroupGenerationModels: async () => ({
        models: [
          {
            modelName: 'gpt-5.6-sol',
            modelType: 'runtime',
            displayName: 'GPT-5.6 Sol',
          },
        ],
        defaultSelection: {
          modelName: 'gpt-5.6-sol',
          modelType: 'runtime',
        },
      }),
    })
    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    for (const candidate of agents) {
      await click(byTestId('collaboration-project-create-add-collaborator'))
      await click(portalByTestId('collaboration-project-create-collaborator-tab-agents'))
      await click(portalByTestId(`collaboration-project-create-agent-${candidate.id}`))
    }

    expect(byTestId('collaboration-project-create-group-recommendation').textContent).toContain(
      '建议由一个智能体带队'
    )
    await click(byTestId('collaboration-project-create-organize-group'))
    expect(
      container.querySelector('[data-testid="collaboration-project-create-model-picker"]')
    ).toBe(portalByTestId('collaboration-project-create-model-picker'))
    expect(
      portalByTestId('collaboration-project-create-model-picker')
        .closest('[role="dialog"]')
        ?.querySelector('h2')?.textContent
    ).toBe('安排智能体分工')
    expect(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(1)
    expect(byTestId('collaboration-project-name-input').closest('form')?.hidden).toBe(true)
    expect(
      portalByTestId('collaboration-project-create-generation-agent-attachments').textContent
    ).toContain('设计智能体')
    expect(
      portalByTestId('collaboration-project-create-generation-agent-attachments').textContent
    ).toContain('我')
    expect(portalByTestId('model-selector-button').textContent).toContain('GPT-5.6 Sol')
    await click(portalByTestId('model-selector-button'))
    expect(
      portalByTestId('model-selector-menu').parentElement?.classList.contains('z-system-popover')
    ).toBe(true)
    await click(portalByTestId('model-selector-button'))
    await click(portalByTestId('collaboration-project-create-generate-group'))
    expect(
      document.body.querySelector(
        '[data-testid="collaboration-project-create-generation-instructions"]'
      )
    ).toBeNull()
    expect(
      portalByTestId('collaboration-project-create-generation-progress').textContent
    ).toContain('AI 正在分析项目并生成分工')
    const generationStatus = portalByTestId('collaboration-project-create-generation-status')
    expect(generationStatus.getAttribute('role')).toBe('status')
    expect(generationStatus.getAttribute('aria-live')).toBe('polite')
    expect(generationStatus.getAttribute('aria-atomic')).toBe('true')
    expect(generationStatus.textContent).toBe('AI 正在分析项目并生成分工')
    expect(portalByTestId('collaboration-project-create-assignment-queue').textContent).toContain(
      'AI 正在自动安排'
    )
    expect(portalByTestId('collaboration-project-create-assignment-queue').textContent).toContain(
      '完成后会显示在下方'
    )
    expect(
      portalByTestId('collaboration-project-create-generation-workflow').textContent
    ).toContain('正在形成执行流程')
    expect(document.body.querySelectorAll('.is-excited')).toHaveLength(0)
    expect(document.body.querySelector('.is-human-standing')?.textContent).toContain('我')
    await waitForUi(500)
    expect(
      portalByTestId('collaboration-project-create-generation-progress').textContent
    ).toContain('负责人拆解、分派、验收并汇总')
    expect(
      portalByTestId('collaboration-project-create-generation-workflow').textContent
    ).toContain('目标澄清与任务拆解')
    expect(document.body.querySelectorAll('.is-excited')).toHaveLength(1)
    expect(document.body.querySelector('.is-excited')?.textContent).toContain('负责人')
    expect(document.body.querySelector('.is-excited')?.textContent).not.toContain(
      '拆解任务并综合验收'
    )
    expect(
      document.body.querySelector('.is-human-standing .collaboration-project-create-responsibility')
        ?.textContent
    ).toBe('确认目标与验收条件\n处理阻塞并反馈决策')
    await waitForUi(300)
    expect(portalByTestId('collaboration-project-create-group-editor').textContent).toContain(
      'AI 分工建议'
    )
    expect(generationStatus.textContent).toBe('分工已生成，可编辑并保存。')
    expect(
      document.body.querySelector(
        '[data-testid="collaboration-project-create-generation-progress"]'
      )
    ).toBeNull()
    expect(
      document.body
        .querySelector('[aria-label="编辑分工 分工名称"]')
        ?.closest('.collaboration-project-create-hover-editable')
        ?.classList.contains('is-edit-affordance-visible')
    ).toBe(true)
    await click(portalByTestId('collaboration-project-create-group-name'))
    expect(document.body.querySelector('input[aria-label="编辑分工 分工名称"]')).not.toBeNull()
    expect(portalByTestId('collaboration-project-create-model-picker').textContent).toContain(
      '负责人按分配原则安排协作成员的工作'
    )
    expect(document.body.querySelector('.is-result')).toBeNull()
    expect(document.body.querySelector('[aria-label="Codex 产品工程师 编辑分工"]')).toBeNull()
    const roster = portalByTestId('collaboration-project-create-group-roster')
    expect(
      roster.querySelector('.collaboration-group-roster-item:first-child')?.textContent
    ).toContain('负责人')
    expect(
      roster.querySelector('.collaboration-group-roster-item:first-child')?.textContent
    ).toContain('Codex 产品工程师')
    await click(document.body.querySelector<HTMLButtonElement>('[aria-label="编辑分工 分配原则"]')!)
    await change(
      document.body.querySelector<HTMLTextAreaElement>('[aria-label="编辑分工 分配原则"]')!,
      '负责人参与实现，成员及时反馈阻塞'
    )
    expect(portalByTestId('collaboration-project-create-group-instructions').textContent).toContain(
      '负责人参与实现，成员及时反馈阻塞'
    )
    expect(generateProjectCollaborationGroupDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        generationInstructions: expect.stringContaining('负责人只负责拆解、分派、验收和状态决策'),
      }),
      expect.any(Function),
      expect.any(Function)
    )
    await click(
      portalByTestId('collaboration-project-create-model-picker').querySelector<HTMLButtonElement>(
        '[data-testid="collaboration-project-create-configuration-back"]'
      )!
    )
    const discard = portalByTestId('collaboration-project-create-discard')
    expect(discard.textContent).toContain('本次未保存的分工和生成结果将丢失')
    await click(
      discard.querySelector<HTMLButtonElement>(
        '[data-testid="collaboration-project-create-configuration-back"]'
      )!
    )
    expect(portalByTestId('collaboration-project-create-group-editor').textContent).toContain(
      '负责人参与实现，成员及时反馈阻塞'
    )
    await click(portalByTestId('collaboration-project-create-apply-group'))

    expect(byTestId('collaboration-project-create-group-summary').textContent).toContain(
      '产品交付小组'
    )
    expect(byTestId('collaboration-project-create-group-summary').textContent).toContain(
      '负责人 · 仅协调'
    )
    expect(
      Array.from(
        byTestId('collaboration-project-create-group-summary').querySelectorAll('small')
      ).map(element => element.textContent)
    ).toContain('确认目标与验收条件\n处理阻塞并反馈决策')
    await click(portalByTestId('collaboration-project-create-edit-group'))
    await click(
      portalByTestId('collaboration-project-create-model-picker').querySelector<HTMLButtonElement>(
        '[data-testid="collaboration-project-create-configuration-back"]'
      )!
    )
    expect(
      document.querySelector('[data-testid="collaboration-project-create-discard"]')
    ).toBeNull()
    expect(byTestId('collaboration-project-create-group-summary').textContent).toContain(
      '产品交付小组'
    )
  })

  it('keeps Agents unselected when project resources finish loading', async () => {
    const existingAgent: CollaborationOwnedAgent = {
      ...agent,
      id: 'existing-local-agent',
      team_id: undefined,
      name: '已有智能体',
      location: 'local',
      owner_id: localWorkspace.id,
      owner_name: localWorkspace.name,
    }
    const defaultAgent: CollaborationOwnedAgent = {
      ...existingAgent,
      id: 'default-local-agent',
      name: '当前设备智能体',
      project_binding_input: {
        name: 'current-device-agent',
        displayName: '当前设备智能体',
        runtime: 'codex',
        model: null,
      },
    }
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
      initialResources: {
        agents: [],
        execution_environments: [],
      },
    })
    let exposeExistingAgent = false
    api.resources!.list = vi.fn(async () => ({
      agents: exposeExistingAgent ? [existingAgent, defaultAgent] : [],
      execution_environments: [],
    }))

    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['local'],
      },
      start: { collaborationDomain: 'local' },
    })

    exposeExistingAgent = true
    await chooseBlankProjectCreation()
    await flush()

    expect(container.textContent).not.toContain(existingAgent.name)
    expect(container.textContent).not.toContain(defaultAgent.name)
    expect(container.querySelector(`[aria-label="取消 ${defaultAgent.name}"]`)).toBeNull()
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-collaborator-tab-agents'))
    expect(document.body.textContent).toContain(existingAgent.name)
    expect(
      document.body.querySelector(
        `[data-testid="collaboration-project-create-agent-${existingAgent.id}"]`
      )
    ).not.toBeNull()
    expect(
      document.body.querySelector('[data-testid="collaboration-project-create-default-agent"]')
    ).toBeNull()
  })

  it('asks for the owning workspace before creating a project from a multi-space home', async () => {
    const designWorkspace: CollaborationWorkspace = {
      ...workspace,
      id: 'workspace-design',
      name: '设计协作空间',
      namespace: 'design',
      project_count: 0,
    }
    const { api } = createApi({
      initialWorkspaces: [workspace, designWorkspace],
      initialProjects: [],
    })
    await renderPlatform(api, {
      workspaceOwnerOptions: [
        { label: '个人', namespace: 'default' },
        { label: '设计团队', namespace: 'design' },
      ],
    })

    await chooseBlankProjectCreation()
    await click(byTestId(`collaboration-project-workspace-${designWorkspace.id}`))
    expect(container.textContent).not.toContain('保存位置')
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: project.name,
        workspaceId: designWorkspace.id,
      })
    )
  })

  it('uses the selected workspace location in the project creation dialog', async () => {
    const { api } = createApi({
      initialWorkspaces: [workspace, localWorkspace],
      initialProjects: [],
    })
    await renderPlatform(api, {
      capabilities: {
        projectLocation: 'cloud',
      },
      start: { collaborationDomain: 'local' },
    })

    await chooseBlankProjectCreation()

    expect(container.querySelector('[data-testid^="cloud-project-location-"]')).toBeNull()
    expect(container.textContent).not.toContain('保存位置')
    expect(container.textContent).not.toContain('项目可见性')
  })

  it('keeps every workspace visible in the unified workspace list', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
    })
    await renderPlatform(api, {
      cloudAccess: { authenticated: false, requestLogin: vi.fn() },
      capabilities: {
        projectLocation: 'cloud',
        workspaceLocations: ['local', 'cloud'],
      },
    })

    expect(
      container.querySelector(`[data-testid="collaboration-workspace-${localWorkspace.id}"]`)
    ).not.toBeNull()
    await click(byTestId('collaboration-workspace-create'))
    expect(container.querySelector('.collaboration-workspace-create-dialog')).not.toBeNull()
  })

  it('continues cloud project creation after creating its workspace', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
    })
    await renderPlatform(api, {
      cloudAccess: { authenticated: true, requestLogin: vi.fn() },
      capabilities: {
        projectLocation: 'cloud',
        workspaceLocations: ['local', 'cloud'],
      },
    })

    await click(byTestId('collaboration-workspace-create'))
    await change(byTestId('collaboration-workspace-name-input') as HTMLInputElement, '云端研发空间')
    await click(byTestId('collaboration-workspace-create-confirm'))

    expect(byTestId('test-location').textContent).toContain(`"workspaceId":"${workspace.id}"`)
  })

  it('preserves workspace creation DOM and drafts while templates initialize and refresh in the same account scope', async () => {
    const { api } = createApi()
    await renderPlatform(api)
    await click(byTestId('collaboration-workspace-create'))
    const name = byTestId('collaboration-workspace-name-input') as HTMLInputElement
    const description = byTestId('collaboration-workspace-description-input') as HTMLTextAreaElement
    await change(name, 'Unsaved workspace')
    await change(description, 'Keep this draft while optional templates initialize')

    for (const refreshKey of ['templates-ready', 'templates-refreshed']) {
      const templateStore = new CollaborationTemplateStore({
        scope: 'backend:7',
        ownerId: 7,
        persistence: { read: async () => [], write: async () => {} },
      })
      await renderPlatform(api, { templateStore, refreshKey })
      expect(byTestId('collaboration-workspace-name-input')).toBe(name)
      expect(byTestId('collaboration-workspace-description-input')).toBe(description)
      expect(name.value).toBe('Unsaved workspace')
      expect(description.value).toBe('Keep this draft while optional templates initialize')
      expect(name.closest('[role="dialog"][aria-modal="true"]')?.hasAttribute('data-open')).toBe(
        true
      )
    }
  })

  it.each(['backend:account-8', 'other-backend:account-7'])(
    'clears workspace drafts when the account scope changes to %s before templates are ready',
    async accountScope => {
      const { api } = createApi()
      await renderPlatform(api)
      await click(byTestId('collaboration-workspace-create'))
      const oldName = byTestId('collaboration-workspace-name-input') as HTMLInputElement
      await change(oldName, 'Previous account draft')

      await renderPlatform(api, { accountScope })
      expect(
        container.querySelector('[data-testid="collaboration-workspace-name-input"]')
      ).toBeNull()
      expect(oldName.isConnected).toBe(false)
      await click(byTestId('collaboration-workspace-create'))
      expect((byTestId('collaboration-workspace-name-input') as HTMLInputElement).value).toBe('')
    }
  )

  it("clears the previous account's selected template and project draft when its scope changes", async () => {
    const { api } = createApi({ initialProjects: [] })
    const templateStore = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: { read: async () => [], write: async () => {} },
    })
    const page = (accountScope: string) => (
      <PlatformHarness
        api={api}
        accountScope={accountScope}
        templateStore={templateStore}
        start={{ ...initialLocation, rootView: 'templates' }}
      />
    )
    await render(page('backend:account-7'))
    await click(byTestId('template-details-product-lifecycle'))
    await click(byTestId('template-use'))
    const name = byTestId('collaboration-project-name-input') as HTMLInputElement
    await change(name, "Previous account's template project")
    expect(byTestId('project-create-template-section')).toBeTruthy()

    await render(page('backend:account-8'))
    expect(name.isConnected).toBe(false)
    expect(container.querySelector('[data-testid="collaboration-project-name-input"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-create-template-section"]')).toBeNull()
    expect(container.querySelector('[data-testid="template-use"]')).toBeNull()
  })

  it('opens the host Stand-in settings page by an explicit route without a duplicate sidebar entry', async () => {
    const { api } = createApi()
    const renderStandInPage = vi.fn(({ projects, onClose }) => (
      <div data-testid="stand-in-settings-page">
        {projects[0]?.name}
        <button data-testid="stand-in-close-page" onClick={onClose}>
          Close
        </button>
      </div>
    ))
    await renderPlatform(api, { renderStandInPage, start: { rootView: 'stand-in' } })
    expect(container.querySelector('[data-testid="collaboration-primary-stand-in"]')).toBeNull()
    expect(byTestId('stand-in-settings-page').textContent).toContain(project.name)
    expect(renderStandInPage).toHaveBeenCalled()
  })

  it('passes accessible projects without workspace membership to personal Stand-in settings', async () => {
    const sharedProject = {
      ...project,
      id: 'shared-project',
      name: 'Shared review project',
      workspace_id: 'shared-workspace',
      workspace_context: {
        id: 'shared-workspace',
        public_id: 'shared-public',
        name: 'Shared workspace',
      },
    }
    const { api } = createApi({ initialProjects: [project, sharedProject] })
    const renderStandInPage = vi.fn(({ projects }) => (
      <div data-testid="stand-in-settings-page">{projects.map(row => row.name).join(', ')}</div>
    ))
    await renderPlatform(api, { renderStandInPage, start: { rootView: 'stand-in' } })
    expect(container.querySelector('[data-testid="collaboration-primary-stand-in"]')).toBeNull()
    expect(byTestId('stand-in-settings-page').textContent).toContain(project.name)
    expect(byTestId('stand-in-settings-page').textContent).toContain(sharedProject.name)
  })

  it('keeps the personal Stand-in editor mounted while navigation refreshes', async () => {
    const { api } = createApi()
    const renderStandInPage = () => <input data-testid="stand-in-draft" defaultValue="saved" />
    await renderPlatform(api, {
      refreshKey: 'active',
      start: { rootView: 'stand-in' },
      renderStandInPage,
    })
    expect(container.querySelector('[data-testid="collaboration-primary-stand-in"]')).toBeNull()
    const editor = byTestId('stand-in-draft') as HTMLInputElement
    editor.value = 'unsaved'
    let finishRefresh!: (value: CollaborationWorkspace[]) => void
    vi.mocked(api.workspaces!.list).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishRefresh = resolve
        })
    )
    await renderPlatform(api, {
      refreshKey: 'inactive',
      start: { rootView: 'stand-in' },
      renderStandInPage,
    })
    expect(byTestId('stand-in-draft')).toBe(editor)
    expect(editor.value).toBe('unsaved')
    await act(async () => {
      finishRefresh([workspace])
    })
    await flush()
    expect(byTestId('stand-in-draft')).toBe(editor)
    expect(editor.value).toBe('unsaved')
  })

  it.each(['self', 'agent'])(
    'records a new %s-owned Issue in the personal home without implicitly starting a task',
    async target => {
      const { api } = createApi()
      vi.mocked(api.issues.create).mockResolvedValue({
        ...issue,
        description: 'Ship the change',
        assignee_user_id: target === 'self' ? 7 : null,
        assignee_agent_id: target === 'agent' ? agent.id : null,
      })
      await renderPlatform(api, {
        currentUser: { id: 7, name: '李明' },
        renderPersonalHome: ({ createIssue, createdIssue }) => (
          <div>
            {createIssue}
            <output
              data-testid="created-home-issue"
              data-start={String(Boolean(createdIssue?.task))}
            >
              {createdIssue?.issue.description}
            </output>
          </div>
        ),
        renderIssueComposer: props => (
          <div>
            {props.ownerControl}
            <button
              data-testid="submit-home-work"
              onClick={() => props.onSubmit('Ship the change')}
            >
              Create
            </button>
          </div>
        ),
      })
      await click(byTestId('collaboration-issue-owner'))
      await click(
        document.querySelector<HTMLElement>(
          target === 'self'
            ? '[data-testid="collaboration-issue-owner-7"]'
            : '[data-testid="collaboration-issue-owner-agent:' + agent.id + '"]'
        )!
      )
      await click(byTestId('submit-home-work'))
      expect(byTestId('created-home-issue').textContent).toBe('Ship the change')
      expect(byTestId('created-home-issue').getAttribute('data-start')).toBe('false')
      expect(api.issues.create).toHaveBeenCalledTimes(1)
    }
  )

  it.each([false, true])(
    'clears a recovered Issue reference error while preserving member failure=%s',
    async memberFailure => {
      const { api } = createApi()
      if (memberFailure)
        vi.mocked(api.members.list).mockRejectedValueOnce(new Error('member load failed'))
      await renderPlatform(api, {
        renderPersonalHome: ({ createIssue }) => <>{createIssue}</>,
        renderIssueComposer: props => (
          <div>
            <output data-testid="reference-error">{props.error}</output>
            <button data-testid="reference-on" onClick={() => props.onChange('#')}>
              Reference
            </button>
            <button data-testid="reference-off" onClick={() => props.onChange('')}>
              Clear
            </button>
          </div>
        ),
      })
      const previous = byTestId('reference-error').textContent
      expect(Boolean(previous)).toBe(memberFailure)
      vi.mocked(api.issues.list).mockRejectedValueOnce(new Error('offline'))
      await click(byTestId('reference-on'))
      expect(byTestId('reference-error').textContent).not.toBe('')
      await click(byTestId('reference-off'))
      await click(byTestId('reference-on'))
      expect(byTestId('reference-error').textContent).toBe(previous)
    }
  )

  it('creates a personal Issue and retries Stand-in without creating it again', async () => {
    const { api } = createApi()
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('Executor offline'))
      .mockResolvedValue({ deviceId: 'mac', taskId: 'stand-in-human' })
    api.standIn = { get: vi.fn(), save: vi.fn(), run }
    await renderPlatform(api, {
      currentUser: { id: 7, name: '李明' },
      renderIssueComposer: props => (
        <button
          data-testid="manual-stand-in"
          onClick={() => props.onSubmit('Handle this Issue', 'mac', 'review')}
        >
          Create
        </button>
      ),
    })
    await click(byTestId('manual-stand-in'))
    expect(api.issues.create).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ description: 'Handle this Issue' })
    )
    expect(run).toHaveBeenCalledWith(project.id, expect.any(String), 'mac', 'review')
    expect(byTestId('stand-in-run-error').textContent).toContain('Executor offline')
    await click(byTestId('stand-in-run-retry'))
    expect(api.issues.create).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-testid="stand-in-run-error"]')).toBeNull()
  })

  it('preserves mention candidates when reselecting the current Issue project', async () => {
    const { api } = createApi()
    await renderPlatform(api, {
      renderIssueComposer: props => (
        <button
          data-testid="reselect-issue-project"
          onClick={() => props.onSelectProject(props.projectId)}
        >
          {props.members.map(candidate => candidate.id).join(',')}
        </button>
      ),
    })
    const candidates = byTestId('reselect-issue-project').textContent
    expect(candidates).not.toBe('')
    await click(byTestId('reselect-issue-project'))
    expect(byTestId('reselect-issue-project').textContent).toBe(candidates)
    await click(byTestId('reselect-issue-project'))
    expect(byTestId('reselect-issue-project').textContent).toBe(candidates)
  })

  it('uses collaboration home as a guided new Issue entry', async () => {
    const { api } = createApi()
    api.projects.listExecutionEnvironments = vi.fn(async () => [])
    await renderPlatform(api)

    expect(byTestId('collaboration-issue-home')).toBeTruthy()
    expect(
      byTestId('collaboration-issue-home').getAttribute('data-execution-environment-readiness')
    ).toBe('unassigned')
    expect(container.querySelector('[data-testid="issue-execution-environment-notice"]')).toBeNull()
    expect(byTestId('collaboration-issue-guide-1').textContent).toContain('拆解一个新需求')
    expect(byTestId('collaboration-issue-guide-1').querySelectorAll('svg')).toHaveLength(2)
    expect(byTestId('collaboration-issue-guide-2').textContent).toContain('修复一个问题')
    const projectSelect = byTestId('collaboration-issue-project') as HTMLSelectElement
    expect(await sdkSelectValue(projectSelect)).toBe(project.id)
    expect(byTestId('collaboration-issue-project-label').textContent).toBe(project.name)
    expect((byTestId('collaboration-home-create-issue') as HTMLButtonElement).disabled).toBe(true)
    await click(byTestId('collaboration-issue-guide-2'))
    expect(byTestId('collaboration-home-issue-content').textContent).toContain('修复一个问题')
    expect(document.activeElement).toBe(byTestId('collaboration-home-issue-content'))

    await click(byTestId('collaboration-home-create-issue'))

    expect(api.issues.create).toHaveBeenCalledWith(project.id, {
      title: '修复一个问题：记录现象、复现步骤、影响范围和期望结果。',
      description: '修复一个问题：记录现象、复现步骤、影响范围和期望结果。',
    })
    expect(document.querySelector('[data-testid="collaboration-issue-create-dialog"]')).toBeNull()
  })

  it("opens the selected project's execution environment settings from the offline notice", async () => {
    const { api } = createApi()
    api.projects.listExecutionEnvironments = vi.fn(async () => [
      { ...environment, status: 'offline' as const },
    ])
    await renderPlatform(api)

    await click(byTestId('issue-execution-environment-notice-action'))

    expect(byTestId('test-location').textContent).toContain(
      '"projectSettingsSection":"environments"'
    )
    expect(
      byTestId('collaboration-project-settings-environments').getAttribute('aria-current')
    ).toBe('page')

    await click(byTestId('collaboration-tab-board'))
    expect(byTestId('test-location').textContent).toContain('"projectSettingsSection":null')
  })

  it('hides the notice when an online environment is ready with a workspace path', async () => {
    const readyProject: CollaborationProject = {
      ...project,
      execution_environment: {
        repositories: [],
        setup_steps: [],
        fingerprint: 'environment-v1',
        devices: {
          'device-21': {
            status: 'ready',
            workspace_path: '/workspace/project-1',
          },
        },
      },
    }
    const { api } = createApi({ initialProjects: [readyProject] })

    await renderPlatform(api)

    expect(container.querySelector('[data-testid="issue-execution-environment-notice"]')).toBeNull()
  })

  it('keeps the initialized project ready after returning to the Issue home', async () => {
    const { api, projects } = createApi()
    api.projects.initializeExecutionEnvironment = vi.fn(async () => {
      const initializedProject: CollaborationProject = {
        ...projects[0],
        version: projects[0].version + 1,
        execution_environment: {
          repositories: [],
          setup_steps: [],
          fingerprint: 'environment-v1',
          devices: {
            'device-21': {
              status: 'ready',
              workspace_path: '/workspace/project-1',
              prepared_at: '2026-10-08T00:00:00Z',
              error: '',
            },
          },
        },
      }
      return initializedProject
    })

    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        workspaceView: 'projects',
        projectId: project.id,
        projectView: 'manage',
        projectSettingsSection: 'environments',
      },
    })
    await waitForUi(0)
    await click(byTestId('collaboration-project-execution-environment-actions-toggle-21'))
    await click(portalByTestId('collaboration-project-execution-environment-initialize-21'))
    expect(
      byTestId('collaboration-project-execution-environment-21').getAttribute(
        'data-preparation-state'
      )
    ).toBe('ready')

    await click(byTestId('collaboration-primary-home'))

    expect(container.querySelector('[data-testid="issue-execution-environment-notice"]')).toBeNull()
  })

  it('does not show an unassigned environment notice to read-only members', async () => {
    const { api } = createApi({
      initialProjects: [{ ...project, access_role: 'Viewer' }],
    })
    api.projects.listExecutionEnvironments = vi.fn(async () => [])
    await renderPlatform(api)

    expect(container.querySelector('[data-testid="issue-execution-environment-notice"]')).toBeNull()
  })

  it('lets read-only members view offline environment details and contact a manager', async () => {
    const { api } = createApi({
      initialProjects: [{ ...project, access_role: 'Viewer' }],
    })
    api.projects.listExecutionEnvironments = vi.fn(async () => [
      { ...environment, status: 'offline' as const },
    ])
    await renderPlatform(api)

    expect(byTestId('issue-execution-environment-notice').textContent).toContain(
      '请联系项目 Owner 或 Maintainer'
    )
    expect(byTestId('issue-execution-environment-notice-action').textContent).toContain(
      '查看执行环境'
    )
  })

  it('submits a human owner atomically with the create request', async () => {
    const { api } = createApi()
    await renderPlatform(api)
    await click(byTestId('collaboration-issue-owner'))
    await click(portalByTestId('collaboration-issue-owner-7'))
    await click(byTestId('collaboration-issue-guide-2'))

    await click(byTestId('collaboration-home-create-issue'))

    expect(api.issues.create).toHaveBeenCalledWith(project.id, {
      title: '修复一个问题：记录现象、复现步骤、影响范围和期望结果。',
      description: '修复一个问题：记录现象、复现步骤、影响范围和期望结果。',
      assigneeUserId: 7,
      notifyAssignee: true,
    })
    expect(api.issues.update).not.toHaveBeenCalled()
  })

  it('keeps a rejected creation on its draft without leaving a workspace error after retry', async () => {
    const { api } = createApi()
    vi.mocked(api.issues.create).mockRejectedValueOnce(new Error('Assignee unavailable'))
    await renderPlatform(api, {
      start: { workspaceId: workspace.id, workspaceView: 'projects', projectId: project.id },
    })
    await click(byTestId('collaboration-issue-create'))
    await change(byTestId('cloud-todo-title') as HTMLInputElement, '重新指派')
    await click(byTestId('cloud-todo-create-confirm'))
    expect(byTestId('cloud-todo-save-error').textContent).toContain('Assignee unavailable')
    expect((byTestId('cloud-todo-title') as HTMLInputElement).value).toBe('重新指派')

    await click(byTestId('cloud-todo-create-confirm'))
    expect(document.querySelector('[data-testid="collaboration-issue-create-dialog"]')).toBeNull()
    expect(document.querySelector('[data-testid="collaboration-error"]')).toBeNull()
  })

  it.each(['unassigned', 'uninitialized', 'offline'] as const)(
    'creates a human Issue without redirecting when the environment is %s',
    async environmentState => {
      const selectedProject: CollaborationProject = {
        ...project,
        ...(environmentState === 'offline'
          ? {
              execution_environment: {
                repositories: [],
                setup_steps: [],
                devices: {
                  'device-21': {
                    status: 'ready',
                    workspace_path: '/workspace/project-1',
                  },
                },
              },
            }
          : {}),
      }
      const { api } = createApi({ initialProjects: [selectedProject] })
      api.projects.listExecutionEnvironments = emptyAsync(
        environmentState === 'unassigned'
          ? []
          : [
              {
                ...environment,
                status: environmentState === 'offline' ? 'offline' : 'online',
              },
            ]
      )
      await renderPlatform(api, {
        start: {
          workspaceId: workspace.id,
          workspaceView: 'projects',
          projectId: project.id,
        },
      })

      await click(byTestId('collaboration-issue-create'))

      expect(byTestId('collaboration-issue-create-dialog')).toBeTruthy()
      expect(byTestId('test-location').textContent).not.toContain(
        '"projectSettingsSection":"environments"'
      )
      await change(byTestId('cloud-todo-title') as HTMLInputElement, '人工处理事项')
      await click(byTestId('cloud-todo-create-assignee'))
      await click(portalByTestId('cloud-todo-create-assignee-option-user:7'))
      expect((byTestId('cloud-todo-create-confirm') as HTMLButtonElement).disabled).toBe(false)
      await click(byTestId('cloud-todo-create-confirm'))
      expect(api.issues.create).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({ title: '人工处理事项', assigneeUserId: 7 })
      )
    }
  )

  it('shows the project leader once and preserves its coordinated dispatch target', async () => {
    const { api } = createApi()
    api.projects.listCollaborationGroups = vi.fn(async () => [
      {
        ...collaborationGroup,
        id: 'squad-1',
        owner_type: 'project' as const,
        owner_id: project.id,
        name: '交付小队',
        leader: {
          kind: 'agent' as const,
          id: agent.id,
          responsibility: 'Review',
        },
      },
    ])
    await renderPlatform(api)
    await click(byTestId('collaboration-issue-owner'))
    expect(
      document.querySelector(`[data-testid="collaboration-issue-owner-agent:${agent.id}"]`)
    ).toBeNull()
    await click(portalByTestId('collaboration-issue-owner-group:squad-1'))
    expect(byTestId('collaboration-issue-owner').textContent).toContain(agent.name)
    await click(byTestId('collaboration-issue-guide-2'))
    await click(byTestId('collaboration-home-create-issue'))
    expect(api.issues.create).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ assigneeGroupId: 'squad-1' })
    )
    expect(api.issues.update).not.toHaveBeenCalled()
  })

  it('saves a selected project agent as the Issue owner', async () => {
    const { api } = createApi()
    await renderPlatform(api)
    await click(byTestId('collaboration-issue-owner'))
    await click(
      document.querySelector<HTMLElement>(
        `[data-testid="collaboration-issue-owner-agent:${agent.id}"]`
      )!
    )
    expect(byTestId('collaboration-issue-owner').textContent).toContain(agent.name)
    await click(byTestId('collaboration-issue-guide-2'))
    await click(byTestId('collaboration-home-create-issue'))
    expect(api.issues.create).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ assigneeAgentId: agent.id })
    )
    expect(api.issues.update).not.toHaveBeenCalled()
  })

  it('shows local and cloud backed workspaces in one navigation tree', async () => {
    const localWorkspace: CollaborationWorkspace = {
      ...workspace,
      id: 'wework-local-workspace',
      location: 'local',
      name: '本地空间',
    }
    const cloudProject = {
      ...project,
      workspace_context: {
        id: workspace.id,
        public_id: 'cloud-workspace',
        location: 'cloud' as const,
        name: workspace.name,
      },
    }
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, workspace],
      initialProjects: [cloudProject],
    })

    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['local', 'cloud'],
        sidebarPresentation: 'full',
      },
    })

    expect(container.querySelector('.collaboration-workspace-location-heading')).toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-workspace-workspace-1"]')
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-workspace-wework-local-workspace"]')
    ).not.toBeNull()
    expect(container.querySelector('[data-testid="collaboration-domain-local"]')).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-domain-cloud"]')).toBeNull()
  })

  it('keeps local import actions out of the creation dialog before submission and after failure', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
    })
    const pending = deferred<CollaborationProject>()
    api.projects.create = vi.fn(() => pending.promise)
    await renderPlatform(api, {
      start: {
        collaborationDomain: 'local',
        workspaceId: localWorkspace.id,
      },
      capabilities: {
        workspaceLocations: ['local', 'cloud'],
        projectNavigation: 'projects',
        projectLocation: 'local',
      },
    })
    await createPersonalProject()
    const expectNoDialogImports = () => {
      const dialog = portalByTestId('collaboration-project-name-input').closest('[role="dialog"]')
      expect(dialog).not.toBeNull()
      expect(dialog!.textContent).not.toContain('从本地文件夹创建')
      expect(dialog!.textContent).not.toContain('导入已有项目')
    }
    expectNoDialogImports()
    await change(
      portalByTestId('collaboration-project-name-input') as HTMLInputElement,
      'Pending project'
    )
    await click(portalByTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledOnce()
    expectNoDialogImports()
    await act(async () => pending.reject(new Error('creation failed')))
    await flush()
    expectNoDialogImports()
    expect(portalByTestId('collaboration-project-name-input').getAttribute('value')).toBe(
      'Pending project'
    )
    expect(document.body.textContent).toContain('项目未能创建，请检查项目列表后再试')
  })

  it('creates a cloud project from an existing local workspace without importing directories', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, { ...workspace, is_system_default: true }],
      initialProjects: [],
    })
    await renderPlatform(api, {
      start: { workspaceId: localWorkspace.id, collaborationDomain: 'local' },
      capabilities: {
        projectNavigation: 'projects',
        projectLocation: 'cloud',
        workspaceLocations: ['local', 'cloud'],
      },
      cloudAccess: { authenticated: true, requestLogin: vi.fn() },
    })
    await click(byTestId('collaboration-workspace-project-create'))
    await change(portalByTestId('collaboration-project-name-input') as HTMLInputElement, 'Solo')
    await click(portalByTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Solo', workspaceId: workspace.id, visibility: 'private' })
    )
  })

  it.each([
    ['collaboration-workspace-project-create', 'collaboration-workspace-starter-create-project'],
    ['collaboration-workspace-starter-create-project', 'collaboration-workspace-project-create'],
  ])(
    'restores focus to the project creation button used to open it (%s)',
    async (triggerId, otherId) => {
      const { api } = createApi({
        initialWorkspaces: [{ ...workspace, project_count: 0 }],
        initialProjects: [],
        initialIssues: [],
      })
      await renderPlatform(api, { start: { workspaceId: workspace.id } })

      const trigger = byTestId(triggerId)
      const other = byTestId(otherId)
      other.focus()
      expect(document.activeElement).toBe(other)

      // Activating a button need not move document.activeElement before its click handler.
      await click(trigger)
      const name = portalByTestId('collaboration-project-name-input')
      expect(document.activeElement).toBe(name)
      await act(async () => {
        name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      await flush()
      expect(
        document.body.querySelector('[data-testid="collaboration-project-create-dialog"]')
      ).toBeNull()
      expect(document.activeElement).toBe(trigger)
    }
  )

  it('opens project creation directly when the local workspace is empty', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
      initialIssues: [],
    })
    await renderPlatform(api, { start: { workspaceId: localWorkspace.id } })

    expect(container.textContent).toContain('创建第一个协作项目')
    expect(container.textContent).not.toContain('选择当前设备上的项目文件夹')
    expect(byTestId('collaboration-workspace-starter-create-project').textContent).toContain(
      '新建项目'
    )
    await click(byTestId('collaboration-workspace-starter-create-project'))
    expect(portalByTestId('collaboration-project-name-input')).toBeTruthy()
  })

  it.each(['local', 'backend', 'invited'] as const)(
    'opens personal-home issues in their %s store without requiring workspace membership',
    async store => {
      const linkedProject = {
        ...project,
        project_store: store === 'invited' ? ('backend' as const) : store,
        workspace_id: null,
      }
      const { api } = createApi({
        initialProjects: store === 'invited' ? [] : [linkedProject],
      })
      await renderPlatform(api, {
        renderProject: () => <div />,
        renderPersonalHome: ({ onOpenIssue }) => (
          <button
            data-testid="test-my-home-open"
            onClick={() =>
              onOpenIssue({
                ...issue,
                invited_only: store === 'invited',
                project_key: project.project_key,
                project_name: project.name,
                has_active_task: false,
              })
            }
          >
            Open Issue
          </button>
        ),
      })
      expect(byTestId('collaboration-primary-home').textContent).toContain('首页')
      await click(byTestId('test-my-home-open'))
      expect(JSON.parse(byTestId('test-location').textContent!)).toMatchObject({
        collaborationDomain: store === 'local' ? 'local' : 'cloud',
        projectId: project.id,
        workspaceId: null,
        issueId: issue.id,
      })
    }
  )

  it('shows Wework primary navigation before the non-collapsible spaces section', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, workspace],
    })

    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['local', 'cloud'],
        sidebarPresentation: 'full',
      },
    })

    const sidebar = byTestId('collaboration-platform-sidebar')
    const brand = sidebar.querySelector('.collaboration-platform-brand')
    const navigation = sidebar.querySelector('.collaboration-primary-navigation')
    const spacesTitle = byTestId('collaboration-workspaces-section-title')

    expect(brand?.textContent).toBe('协作')
    expect(byTestId('collaboration-primary-home').textContent).toContain('新建事项')
    expect(byTestId('collaboration-primary-agents').textContent).toContain('智能体')
    expect(byTestId('collaboration-primary-teams').textContent).toContain('团队与分工')
    expect(byTestId('collaboration-primary-devices').textContent).toContain('设备')
    expect(spacesTitle.textContent).toBe('协作分组')
    expect(
      container.querySelector('[data-testid="collaboration-workspaces-section-toggle"]')
    ).toBeNull()
    expect(navigation?.compareDocumentPosition(spacesTitle)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

    await click(byTestId('collaboration-primary-teams'))
    expect(byTestId('collaboration-teams-page')).toBeTruthy()
    expect(byTestId('test-location').textContent).toContain('"rootView":"teams"')

    await click(byTestId('collaboration-primary-devices'))
    expect(byTestId('collaboration-devices-page')).toBeTruthy()
    expect(byTestId('test-location').textContent).toContain('"rootView":"devices"')

    await click(byTestId(`collaboration-workspace-home-${workspace.id}`))
    await click(byTestId('collaboration-primary-home'))
    expect(byTestId('test-location').textContent).toContain('"workspaceId":null')
    expect(byTestId('test-location').textContent).toContain('"rootView":"home"')
  })

  it('opens the Issue home from a project without reloading navigation', async () => {
    const { api } = createApi()
    const listNavigationProjects = vi.fn(async () => [project])
    const listNavigationWorkspaces = vi.fn(async () => [workspace])
    const navigationApi = {
      projects: {
        list: listNavigationProjects,
      },
      workspaces: {
        list: listNavigationWorkspaces,
        listCollaborationGroups: vi.fn(async () => []),
      },
    } as unknown as SharedWorkspaceApi

    await renderPlatform(api, {
      navigationApis: [navigationApi],
      start: {
        workspaceId: workspace.id,
        workspaceView: 'projects',
        projectId: project.id,
      },
    })

    expect(listNavigationProjects).toHaveBeenCalledOnce()
    expect(listNavigationWorkspaces).toHaveBeenCalledOnce()
    await click(byTestId('collaboration-primary-home'))
    await flush()

    expect(byTestId('collaboration-issue-home')).toBeTruthy()
    expect(container.querySelector('.collaboration-loading-skeleton')).toBeNull()
    expect(listNavigationProjects).toHaveBeenCalledOnce()
    expect(listNavigationWorkspaces).toHaveBeenCalledOnce()
    expect(api.agents.list).toHaveBeenCalledWith(project.id)
    await click(byTestId('collaboration-issue-owner'))
    expect(portalByTestId(`collaboration-issue-owner-agent:${agent.id}`).textContent).toContain(
      agent.name
    )
    expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
  })

  it('opens a project from cached navigation without listing navigation again', async () => {
    const { api } = createApi()

    await renderPlatform(api)

    expect(api.workspaces?.list).toHaveBeenCalledOnce()
    expect(api.projects.list).toHaveBeenCalledOnce()

    await click(byTestId(`collaboration-workspace-project-${project.id}`))

    expect(byTestId('test-location').textContent).toContain(`"projectId":"${project.id}"`)
    expect(api.workspaces?.list).toHaveBeenCalledOnce()
    expect(api.projects.list).toHaveBeenCalledOnce()
    expect(api.projects.get).not.toHaveBeenCalled()
    expect(api.issues.getBoardSnapshot).toHaveBeenCalledExactlyOnceWith(project.id)
    expect(api.assignments?.list).not.toHaveBeenCalled()
    await click(byTestId('collaboration-tab-table'))
    expect(api.assignments?.list).toHaveBeenCalledExactlyOnceWith(issue.id)
  })

  it('shows the parent layout toggle and groups child issues on the Web project board', async () => {
    const child = {
      ...issue,
      id: 'child-issue',
      sequence_number: 2,
      parent_id: issue.id,
      title: '实现子事项',
    }
    const { api } = createApi({ initialIssues: [issue, child] })

    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        projectId: project.id,
      },
    })

    const toggle = byTestId('cloud-board-parent-layout')
    expect(toggle.textContent).toContain('按父事项')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector(`[data-testid="cloud-todo-card-${child.id}"]`)).toBeNull()

    await click(toggle)

    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(byTestId(`cloud-board-parent-row-${issue.id}`).textContent).toContain(child.title)

    await click(toggle)

    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('[data-testid="cloud-board-parent-rows"]')).toBeNull()
    expect(byTestId(`cloud-todo-card-${issue.id}`)).toBeTruthy()
  })

  it('keeps the loaded board when its workspace catalog arrives later', async () => {
    const target = {
      ...project,
      workspace_context: {
        id: workspace.id,
        public_id: 'parent',
        name: workspace.name,
      },
    }
    const { api } = createApi({ initialProjects: [target] })
    const pending = deferred<CollaborationWorkspace[]>()
    vi.mocked(api.workspaces!.list).mockReturnValue(pending.promise)

    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        projectId: project.id,
      },
    })

    expect(byTestId(`cloud-todo-card-${issue.id}`)).toBeTruthy()
    expect(api.issues.getBoardSnapshot).toHaveBeenCalledExactlyOnceWith(project.id)
    await act(async () => pending.resolve([workspace]))
    await flush()
    expect(byTestId(`cloud-todo-card-${issue.id}`)).toBeTruthy()
    expect(api.issues.getBoardSnapshot).toHaveBeenCalledExactlyOnceWith(project.id)
    expect(api.assignments?.list).not.toHaveBeenCalled()
  })

  it.each(['board', 'table'] as const)(
    'shows a non-interactive skeleton while the %s snapshot loads, then replaces it',
    async projectView => {
      const { api } = createApi()
      const snapshot =
        deferred<Awaited<ReturnType<SharedWorkspaceApi['issues']['getBoardSnapshot']>>>()
      vi.mocked(api.issues.getBoardSnapshot).mockReturnValue(snapshot.promise)
      await renderPlatform(api, {
        start: {
          workspaceId: workspace.id,
          projectId: project.id,
          projectView,
        },
      })
      const skeleton = byTestId('collaboration-root')
      expect(skeleton.getAttribute('aria-busy')).toBe('true')
      expect(skeleton.getAttribute('role')).toBe('status')
      expect(skeleton.querySelectorAll('.collaboration-skeleton-column')).toHaveLength(
        projectView === 'board' ? 5 : 4
      )
      expect(skeleton.querySelector('button')).toBeNull()
      expect(skeleton.textContent).toBe('')
      expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()

      snapshot.resolve({
        items: [issue],
        members: [member],
        agents: [agent],
        taskBindings: [],
      })
      await flush()
      expect(container.querySelector('.collaboration-loading-skeleton')).toBeNull()
      expect(byTestId('collaboration-root').textContent).toContain(issue.title)
    }
  )

  it('expands the selected project workspace when its route omits the workspace id', async () => {
    const localProject = {
      ...project,
      id: 'local-project-1',
      workspace_id: localWorkspace.id,
      project_store: 'local' as const,
      name: '本地项目',
    }
    const { api } = createApi({
      initialWorkspaces: [workspace, localWorkspace],
      initialProjects: [project, localProject],
    })

    await renderPlatform(api, {
      start: {
        collaborationDomain: 'local',
        projectId: localProject.id,
      },
    })

    expect(
      byTestId(`collaboration-workspace-toggle-${localWorkspace.id}`).getAttribute('aria-expanded')
    ).toBe('true')
    expect(byTestId(`collaboration-workspace-project-${localProject.id}`)).toBeTruthy()
  })

  it('renders a workspace before project snapshots finish and skips unrelated workspace data', async () => {
    const { api } = createApi()
    const failedIssue = {
      ...issue,
      execution_state: 'failed',
    }
    const projectSnapshot = deferred<{
      items: CollaborationIssue[]
      members: CollaborationMember[]
      agents: CollaborationOwnedAgent[]
      taskBindings: []
    }>()
    api.issues.getBoardSnapshot = vi.fn(() => projectSnapshot.promise)

    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    expect(byTestId('collaboration-workspace-home')).toBeTruthy()
    expect(api.issues.getBoardSnapshot).toHaveBeenCalledWith(project.id)
    expect(api.workspaces?.listAgents).not.toHaveBeenCalled()
    expect(api.workspaces?.listCollaborationGroups).not.toHaveBeenCalled()
    expect(api.workspaces?.listExecutionEnvironments).not.toHaveBeenCalled()

    projectSnapshot.resolve({
      items: [failedIssue],
      members: [member],
      agents: [agent],
      taskBindings: [],
    })
    await flush()

    expect(container.textContent).toContain(failedIssue.title)
  })

  it.each([2, 4])(
    'renders %i real team participants without double-counting the leader',
    async count => {
      const { api } = createApi()
      const leader = {
        kind: 'human' as const,
        id: String(member.user_id),
        responsibility: '',
      }
      vi.mocked(api.workspaces!.listCollaborationGroups).mockResolvedValue([
        {
          id: 'group-display',
          workspace_id: workspace.id,
          owner_type: 'workspace',
          owner_id: workspace.id,
          description: '',
          stages: [],
          version: 1,
          created_by_user_id: member.user_id,
          created_at: '2026-09-19T00:00:00Z',
          updated_at: '2026-09-19T00:00:00Z',
          name: 'Member display regression',
          leader,
          coordination_mode: 'manager',
          members: [
            leader,
            ...Array.from({ length: count - 1 }, (_, index) => ({
              kind: 'agent' as const,
              id: index === 0 ? leader.id : `agent-${index}`,
              name: 'Newly created Agent',
              responsibility: '',
            })),
          ],
        },
      ])
      await renderPlatform(api, {
        capabilities: {
          workspaceLocations: ['local', 'cloud'],
          sidebarPresentation: 'full',
        },
      })
      await click(byTestId('collaboration-primary-teams'))
      const page = byTestId('collaboration-teams-page')
      expect(page.textContent).toContain(`${count} 成员`)
      const avatars = page.querySelector('.collaboration-resource-row-members')!
      expect(avatars.querySelectorAll(':scope > span')).toHaveLength(Math.min(count, 3))
      expect(avatars.querySelectorAll('svg')).toHaveLength(Math.min(count, 3))
      expect(avatars.querySelector('[aria-label="Newly created Agent"]')).toBeTruthy()
      expect(avatars.querySelector('em')?.textContent ?? '').toBe(count > 3 ? '+1' : '')
      expect(page.querySelector('.collaboration-resource-row-leader')?.textContent).toBe(
        member.user_name
      )
      const locationBefore = byTestId('test-location').textContent
      await click(byTestId('collaboration-teams-settings-group-display'))
      expect(byTestId('collaboration-team-settings-dialog')).toBeTruthy()
      expect(byTestId('collaboration-group-detail-group-display')).toBeTruthy()
      expect(byTestId('test-location').textContent).toBe(locationBefore)
      expect(container.querySelector('[data-testid="collaboration-group-detail-back"]')).toBeNull()
      await click(byTestId('collaboration-team-settings-close'))
      expect(
        container.querySelector('[data-testid="collaboration-team-settings-dialog"]')
      ).toBeNull()
      expect(byTestId('collaboration-teams-page')).toBeTruthy()
      expect(byTestId('test-location').textContent).toBe(locationBefore)
    }
  )

  it('deletes a collaboration group from the root team list', async () => {
    const { api } = createApi({
      initialGroups: [collaborationGroup],
    })
    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['local', 'cloud'],
        sidebarPresentation: 'full',
      },
    })

    await click(byTestId('collaboration-primary-teams'))
    await click(byTestId(`collaboration-teams-delete-${collaborationGroup.id}`))

    expect(byTestId('collaboration-delete-team-dialog').textContent).toContain(
      collaborationGroup.name
    )
    await click(byTestId('collaboration-delete-team-confirm'))
    await flush()
    await flush()

    expect(api.workspaces!.removeCollaborationGroup).toHaveBeenCalledWith(
      workspace.id,
      collaborationGroup.id
    )
    expect(container.querySelector('[data-testid="collaboration-delete-team-dialog"]')).toBeNull()
  })

  it('loads team participant names for every workspace in the unified view', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, workspace, groupWorkspace],
    })

    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['local', 'cloud'],
        sidebarPresentation: 'full',
      },
    })
    vi.mocked(api.workspaces!.listMembers).mockClear()

    await click(byTestId('collaboration-primary-teams'))
    await flush()

    expect(api.workspaces!.listMembers).toHaveBeenCalledWith(workspace.id)
    expect(api.workspaces!.listMembers).toHaveBeenCalledWith(groupWorkspace.id)
    expect(api.workspaces!.listMembers).toHaveBeenCalledWith(localWorkspace.id)
  })

  it('localizes the team leader column and never exposes unresolved participant ids', async () => {
    const unresolvedAgentId = 'LA-8e9651421d3c4d038f73339515c96f1a'
    const { api } = createApi()
    let failDirectory!: () => void
    vi.mocked(api.resources!.list).mockReturnValueOnce(
      new Promise((_, reject) => {
        failDirectory = () => reject(new Error('offline'))
      })
    )
    vi.mocked(api.workspaces!.listCollaborationGroups).mockResolvedValue([
      {
        ...collaborationGroup,
        id: 'group-unresolved-agent',
        leader: {
          kind: 'agent',
          id: unresolvedAgentId,
          responsibility: '',
        },
        members: [
          {
            kind: 'agent',
            id: unresolvedAgentId,
            responsibility: '',
          },
          {
            kind: 'human',
            id: String(member.user_id),
            responsibility: '',
          },
        ],
      },
    ])

    await renderPlatform(api)
    await click(byTestId('collaboration-primary-teams'))

    const page = byTestId('collaboration-teams-page')
    const header = page.querySelector('.collaboration-resource-catalog-list-header')
    const leader = page.querySelector('.collaboration-resource-row-leader')

    expect(header?.textContent).toContain('负责人')
    expect(header?.textContent).not.toContain('Leader')
    expect(leader?.textContent).toBe('智能体')
    expect(leader?.textContent).not.toContain(unresolvedAgentId)
    expect(leader?.querySelector('span')?.getAttribute('data-tooltip-label')).toBe('智能体')

    await act(async () => failDirectory())
    expect(byTestId('collaboration-teams-settings-group-unresolved-agent')).toBeTruthy()
    vi.mocked(api.resources!.list).mockResolvedValueOnce({
      agents: [],
      execution_environments: [],
      unavailableSource: 'cloud',
    })
    await click(byTestId('collaboration-teams-agents-retry'))
    expect(byTestId('collaboration-teams-settings-group-unresolved-agent')).toBeTruthy()
    vi.mocked(api.resources!.list).mockResolvedValueOnce({
      agents: [{ ...agent, id: unresolvedAgentId }],
      execution_environments: [],
    })
    await click(byTestId('collaboration-teams-agents-retry'))
    expect(container.querySelector('[data-testid="collaboration-teams-agents-error"]')).toBeNull()
    expect(page.querySelector('.collaboration-resource-row-leader')?.textContent).toBe(agent.name)
  })

  it('lists project-owned teams with an explicit ownership column', async () => {
    const projectGroup: CollaborationGroup = {
      ...collaborationGroup,
      id: 'project-group-1',
      owner_type: 'project',
      owner_id: project.id,
      name: '新产品研发团队',
    }
    const { api } = createApi({ initialGroups: [collaborationGroup] })
    api.projects.listCollaborationGroups = vi.fn(async () => [projectGroup])

    await renderPlatform(api)
    await click(byTestId('collaboration-primary-teams'))
    await flush()
    await flush()
    await flush()

    const page = byTestId('collaboration-teams-page')
    expect(
      page.querySelector('.collaboration-resource-catalog-list-header')?.textContent
    ).toContain('归属')
    expect(byTestId('collaboration-team-owner-group-1').textContent).toBe(
      `分组 · ${workspace.name}`
    )
    expect(byTestId('collaboration-team-owner-project-group-1').textContent).toBe(
      `项目 · ${project.name}`
    )
    expect(api.projects.listCollaborationGroups).toHaveBeenCalledWith(project.id)
  })

  it('resolves a team leader through the agent team id', async () => {
    const { api } = createApi()
    vi.mocked(api.workspaces!.listCollaborationGroups).mockResolvedValue([
      {
        ...collaborationGroup,
        id: 'group-agent-team-id',
        leader: {
          kind: 'agent',
          id: String(agent.team_id),
          responsibility: '',
        },
        members: [
          {
            kind: 'agent',
            id: String(agent.team_id),
            responsibility: '',
          },
        ],
      },
    ])

    await renderPlatform(api)
    await click(byTestId('collaboration-primary-teams'))

    const leader = byTestId('collaboration-teams-row-group-agent-team-id').querySelector(
      '.collaboration-resource-row-leader'
    )
    expect(leader?.textContent).toBe(agent.name)
  })

  it('opens project creation with a requested marketplace template only once', async () => {
    const { api } = createApi({ initialProjects: [] })
    const templateStore = new CollaborationTemplateStore({
      scope: 'marketplace-request',
      ownerId: 7,
      persistence: { read: async () => [], write: async () => {} },
    })
    const document = builtinCollaborationTemplates()[0].document
    const onHandled = vi.fn()
    await renderPlatform(api, {
      templateStore,
      projectTemplateRequest: { key: 'requested', document, onHandled },
    })
    expect(onHandled).toHaveBeenCalledOnce()
    expect((byTestId('collaboration-project-name-input') as HTMLInputElement).value).toBe(
      document.spec.resources.collaboration.project.name
    )
    expect(container.textContent).toContain(document.spec.displayName)
    await click(
      container.querySelector<HTMLButtonElement>(
        '.collaboration-project-create-footer-actions button'
      )!
    )
    expect(onHandled).toHaveBeenCalledOnce()
    const discard = byTestId('collaboration-project-create-discard')
    expect(discard).toBeTruthy()
    expect(byTestId<HTMLInputElement>('collaboration-project-name-input').value).toBe(
      document.spec.resources.collaboration.project.name
    )
    await click(
      discard.querySelector<HTMLButtonElement>(
        '[data-testid="collaboration-project-create-discard-confirm"]'
      )!
    )
    expect(onHandled).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-testid="collaboration-project-name-input"]')).toBeNull()
  })

  it('uses the template chosen inside the project dialog without a live model preflight', async () => {
    const { api } = createApi({ initialProjects: [] })
    const templateStore = new CollaborationTemplateStore({
      scope: 'switch-template',
      ownerId: 7,
      persistence: { read: async () => [], write: async () => {} },
    })
    const document = structuredClone(builtinCollaborationTemplates()[0].document)
    document.metadata = { name: 'missing-default', namespace: 'default' }
    document.spec.displayName = '尚未配置模型的模板'
    document.spec.resources.collaboration.agents![0].runtime = 'claude_code'
    await templateStore.save(document, 7)
    api.agents.create = vi.fn(async (_projectId, input) => ({
      ...agent,
      id: `template-${input.name}`,
      team_id: undefined,
      name: input.name,
    }))
    await renderPlatform(api, { templateStore, start: { rootView: 'templates' } })
    await click(byTestId('template-details-product-lifecycle'))
    await click(byTestId('template-use'))
    await click(byTestId('project-create-choose-template'))
    const dialog = byTestId('collaboration-project-create-dialog')
    const mine = dialog.querySelector('[data-testid="template-tab-mine"]')!
    expect(container.querySelectorAll('[data-testid="template-tab-mine"]').length).toBe(2)
    expect(byTestId('template-tab-mine')).not.toBe(mine)
    await click(mine)
    await click(dialog.querySelector('[data-testid="template-details-missing-default"]')!)
    await click(dialog.querySelector('[data-testid="template-use"]')!)
    expect(byTestId('project-create-template-section').textContent).toContain(
      document.spec.displayName
    )
    expect(dialog.querySelector('[data-testid="collaboration-template-dialog"]')).toBeNull()
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledOnce()
    expect(api.agents.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        runtime: 'claude_code',
        executionPolicy: { mode: 'user_select' },
        modelPolicy: { mode: 'user_select' },
      })
    )
  })

  it('creates a local template project without invoking cloud environment grants', async () => {
    const { api } = createApi({
      initialProjects: [],
      initialWorkspaces: [localWorkspace],
      initialResources: {
        agents: [],
        execution_environments: [{ ...environment, is_current_device: true }],
      },
    })
    api.projects.addExecutionEnvironment = vi.fn(async () => {
      throw new Error('Local space does not support cloud grants')
    })
    api.automations!.create = vi.fn().mockResolvedValue({ enabled: false })
    api.agents.create = vi.fn(async (_projectId, input) => ({
      ...agent,
      executionPolicy: { mode: 'fixed', environment_id: environment.id },
      modelPolicy: {
        mode: 'fixed',
        model: { runtime: 'codex', provider: 'openai', model_id: 'default' },
      },
      id: `template-agent-${input.name}`,
      team_id: undefined,
      name: input.name,
    }))
    api.agents.list = vi.fn(async () =>
      Promise.all(vi.mocked(api.agents.create).mock.results.map(result => result.value))
    )
    const onProjectCreationStep = vi.fn()
    const templateStore = new CollaborationTemplateStore({
      scope: 'local-template',
      ownerId: 7,
      persistence: { read: async () => [], write: async () => {} },
    })
    await renderPlatform(api, {
      templateStore,
      onProjectCreationStep,
      start: {
        collaborationDomain: 'local',
        rootView: 'templates',
      },
      projectAgentConfiguration: {
        resolveTemplateAgentRouting: async () => ({
          executionPolicy: { mode: 'fixed', environment_id: environment.id },
          modelPolicy: {
            mode: 'fixed',
            model: {
              runtime: 'codex',
              provider: 'openai',
              model_id: 'default',
            },
          },
        }),
      },
    })
    await click(byTestId('template-details-product-lifecycle'))
    await click(byTestId('template-use'))
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledOnce()
    expect(api.automations!.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ enabled: true })
    )
    expect(onProjectCreationStep.mock.calls).toEqual([
      ['local', 'project_started'],
      ['local', 'template_selected'],
      ['local', 'template_configured'],
      ['local', 'routing_disabled'],
    ])
    expect(api.projects.addExecutionEnvironment).not.toHaveBeenCalled()
    expect(api.workspaces!.addExecutionEnvironment).not.toHaveBeenCalled()
    expect(api.agents.create).toHaveBeenCalledTimes(6)
    expect(api.projects.createCollaborationGroup).toHaveBeenCalledOnce()
    expect(container.querySelector('.collaboration-project-create-error')).toBeNull()
  })

  it('creates a template project without runtime setup and keeps authorization optional', async () => {
    const { api } = createApi({ initialProjects: [] })
    api.agents.create = vi.fn(async (_projectId, input) => ({
      ...agent,
      id: `template-${input.name}`,
      team_id: undefined,
      name: input.name,
    }))
    const templateStore = new CollaborationTemplateStore({
      scope: 'web-environment',
      ownerId: 7,
      persistence: { read: async () => [], write: async () => {} },
    })
    await renderPlatform(api, { templateStore, start: { rootView: 'templates' } })
    await click(byTestId('template-details-product-lifecycle'))
    await click(byTestId('template-use'))
    const disclosure = byTestId('template-environment-selection') as HTMLDetailsElement
    expect(
      disclosure.querySelector('[data-slot=collapsible-trigger]')?.getAttribute('aria-expanded')
    ).toBe('false')
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledOnce()
    expect(api.projects.addExecutionEnvironment).not.toHaveBeenCalled()
    expect(api.agents.create).toHaveBeenCalledTimes(6)
    for (const [, input] of vi.mocked(api.agents.create).mock.calls) {
      expect(input.executionPolicy).toEqual({ mode: 'user_select' })
      expect(input.modelPolicy).toEqual({ mode: 'user_select' })
    }
  })

  it('locks template selection after a project has been partially configured', async () => {
    const { api } = createApi({ initialProjects: [] })
    api.automations!.list = vi.fn().mockRejectedValue(new Error('Configuration unavailable'))
    const templateStore = new CollaborationTemplateStore({
      scope: 'partial-template',
      ownerId: 7,
      persistence: { read: async () => [], write: async () => {} },
    })
    await renderPlatform(api, { templateStore, start: { rootView: 'templates' } })
    await click(byTestId('template-details-product-lifecycle'))
    await click(byTestId('template-use'))
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.projects.create).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('项目已创建')
    expect(container.textContent).toContain('检查项目设置和当前账号的配置权限')
    expect(
      container.querySelector('[role="alert"]')!.closest('.collaboration-project-create-footer')
    ).not.toBeNull()
    const choose = byTestId('project-create-choose-template') as HTMLButtonElement
    expect(choose.disabled).toBe(true)
    expect((byTestId('project-create-clear-template') as HTMLButtonElement).disabled).toBe(true)
    await click(choose)
    expect(container.textContent).toContain('项目已创建')
    expect(byTestId('collaboration-project-create-confirm').textContent).toContain('打开已创建项目')
  })

  it.each([true, false])(
    'preserves available templates through navigation refresh (failure: %s)',
    async failNavigation => {
      const { api } = createApi()
      const onReady = vi.fn()
      const record = {
        ...builtinCollaborationTemplates()[0],
        id: 70,
        ownerId: 8,
        source: 'downloaded' as const,
      }
      const remote: CollaborationTemplateRemote = {
        discover: vi.fn(async () => ({
          items: [],
          hasMore: false,
          nextCursor: null,
        })),
        list: vi.fn(async () => [
          {
            id: 70,
            ownerId: 8,
            name: 'account-template',
            namespace: 'default',
            displayName: 'Account template',
            description: 'Installed account template',
            version: '1.0.0',
            revision: '1',
          },
        ]),
        get: vi.fn(async () => record),
        save: vi.fn(),
        install: vi.fn(),
        getPublication: vi.fn(async () => 'available' as const),
        publish: vi.fn(),
        delete: vi.fn(),
      }
      const templateStore = new CollaborationTemplateStore({
        scope: 'backend:7',
        ownerId: 7,
        remote,
        persistence: { read: async () => [], write: async () => {} },
      })
      const page = (refreshKey: string) => (
        <PlatformHarness
          api={api}
          onReady={onReady}
          templateStore={templateStore}
          refreshKey={refreshKey}
          start={{ ...initialLocation, rootView: 'templates' }}
        />
      )
      await render(page('initial'))
      await waitForUi(200)
      await click(byTestId('template-tab-available'))
      const details = byTestId('template-details-70')
      const pendingProjects = deferred<CollaborationProject[]>()
      const pendingWorkspaces = deferred<CollaborationWorkspace[]>()
      vi.mocked(api.projects.list).mockReturnValue(pendingProjects.promise)
      vi.mocked(api.workspaces!.list).mockReturnValue(pendingWorkspaces.promise)

      onReady.mockClear()
      await render(page('refresh'))
      expect(byTestId('template-details-70')).toBe(details)
      expect(onReady).toHaveBeenCalled()
      await act(async () => {
        if (failNavigation) {
          pendingProjects.reject(new Error('Project navigation unavailable'))
          pendingWorkspaces.reject(new Error('Workspace navigation unavailable'))
        } else {
          pendingProjects.resolve([project])
          pendingWorkspaces.resolve([workspace])
        }
      })
      await flush()
      expect(byTestId('template-details-70')).toBe(details)

      vi.mocked(api.projects.list).mockResolvedValue([project])
      vi.mocked(api.workspaces!.list).mockResolvedValue([workspace])
      if (failNavigation) {
        expect(byTestId('collaboration-navigation-error')).toBeTruthy()
        await click(byTestId('collaboration-navigation-retry'))
      } else {
        await render(page('recovered'))
      }
      await waitForUi(200)
      expect(byTestId('template-details-70')).toBe(details)
      expect(container.querySelector('[data-testid="collaboration-navigation-error"]')).toBeNull()
      expect(remote.list).toHaveBeenCalledOnce()
      expect(remote.discover).toHaveBeenCalledOnce()
      await click(details)
      expect(remote.get).toHaveBeenCalledExactlyOnceWith(70)
      expect(byTestId('template-use')).toBeTruthy()
    }
  )

  it.each([true, false])(
    'finishes root group creation before navigation refresh (partial failure: %s)',
    async failLater => {
      const templateStore = new CollaborationTemplateStore({
        scope: 'test:7',
        ownerId: member.user_id,
        persistence: { read: async () => [], write: async () => {} },
      })
      const document = structuredClone(builtinCollaborationTemplates()[0].document)
      document.metadata = { name: 'three-groups', namespace: 'default' }
      const base = document.spec.resources.collaboration.groups[0]
      document.spec.resources.collaboration.groups = [0, 1, 2].map(index => ({
        ...structuredClone(base),
        key: `group-${index}`,
        name: `Group ${index}`,
      }))
      document.spec.resources.collaboration.project.taskAssignment!.groupKey = 'group-0'
      for (const group of document.spec.resources.collaboration.groups) {
        const leader = group.roles.find(role => role.key === group.leaderRole)!
        leader.defaultKind = 'human'
        delete leader.agentKey
        // One bound agent per group exercises the same three create requests.
        const contributor = group.roles.find(role => role.key !== group.leaderRole)!
        group.roles = [leader, contributor]
        group.stages = group.stages.filter(stage => stage.ownerRole === contributor.key)
      }
      await templateStore.save(document, member.user_id)
      const { api } = createApi({
        initialWorkspaces: [localWorkspace, workspace, groupWorkspace],
      })
      const createGroup = vi
        .mocked(api.workspaces!.createCollaborationGroup)
        .mockResolvedValue(collaborationGroup)
      if (failLater)
        createGroup
          .mockResolvedValueOnce(collaborationGroup)
          .mockRejectedValueOnce(new Error('Second group unavailable'))
      await renderPlatform(api, {
        templateStore,
        currentUser: { id: member.user_id, name: member.user_name },
        capabilities: {
          workspaceLocations: ['local', 'cloud'],
          sidebarPresentation: 'full',
        },
      })
      await click(byTestId('collaboration-primary-teams'))
      await click(byTestId('collaboration-teams-create'))
      await click(byTestId('collaboration-teams-create-cloud-groups'))
      await click(byTestId(`collaboration-teams-create-workspace-${groupWorkspace.id}`))
      await click(byTestId('group-template-create'))
      await click(byTestId('template-tab-mine'))
      await click(byTestId('template-details-three-groups'))
      await click(byTestId('template-use'))
      for (const group of document.spec.resources.collaboration.groups) {
        expect(
          byTestId(`template-customize-${group.key}`).getAttribute('aria-expanded') === 'true'
        ).toBe(true)
        for (const role of group.roles.filter(role => role.key !== group.leaderRole)) {
          await change(
            byTestId(`template-role-${group.key}-${role.key}`) as HTMLSelectElement,
            `agent:${agent.team_id}`
          )
        }
      }
      const listWorkspaces = vi.mocked(api.workspaces!.list)
      const navigationReads = listWorkspaces.mock.calls.length
      listWorkspaces.mockImplementation(() => new Promise(() => {}))
      await click(byTestId('template-bindings-apply'))
      await flush()
      expect(createGroup).toHaveBeenCalledTimes(failLater ? 2 : 3)
      if (failLater) {
        expect(listWorkspaces).toHaveBeenCalledTimes(navigationReads)
        expect(byTestId('collaboration-template-dialog').textContent).toContain(
          '部分智能体或分工已添加'
        )
        expect((byTestId('template-bindings-apply') as HTMLButtonElement).disabled).toBe(true)
        await click(byTestId('template-bindings-cancel'))
        await click(byTestId('collaboration-group-create-cancel'))
      }
      expect(listWorkspaces).toHaveBeenCalledTimes(navigationReads + 1)
      expect(container.querySelector('[data-testid="collaboration-template-dialog"]')).toBeNull()
    }
  )

  it('creates a team in the workspace selected from the unified view', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, workspace, groupWorkspace],
    })

    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['local', 'cloud'],
        sidebarPresentation: 'full',
      },
    })

    await click(byTestId('collaboration-primary-teams'))
    await click(byTestId('collaboration-primary-teams'))
    await click(byTestId('collaboration-teams-create'))
    await click(byTestId('collaboration-teams-create-cloud-groups'))
    await click(byTestId(`collaboration-teams-create-workspace-${groupWorkspace.id}`))

    expect(byTestId('test-location').textContent).toContain('"rootView":"teams"')
    expect(byTestId('collaboration-group-form')).toBeTruthy()
  })

  it('uses the canonical resource catalog instead of combining navigation device aliases', async () => {
    const localDevice = {
      ...environment,
      id: 'device:current-runtime',
      device_id: 0,
      device_key: 'current-runtime',
      name: 'Local Executor',
      owner_type: 'workspace' as const,
      owner_id: localWorkspace.id,
      coding_tools: ['codex'],
    }
    const registeredDevice = {
      ...environment,
      id: '1876',
      device_id: 1876,
      device_key: 'app-record-1876',
      name: 'APB22015038',
      coding_tools: ['claude_code', 'codex'],
    }
    const historicalDevice = {
      ...registeredDevice,
      id: '1839',
      device_id: 1839,
      device_key: 'app-record-1839',
      status: 'offline' as const,
    }
    const registeredResources = {
      agents: [],
      execution_environments: [registeredDevice, historicalDevice, availableEnvironment],
    }
    const { api } = createApi({ initialResources: registeredResources })
    const { api: localApi } = createApi({
      initialResources: { agents: [], execution_environments: [localDevice] },
    })
    const { api: cloudApi } = createApi({
      initialResources: registeredResources,
    })

    await renderPlatform(api, {
      navigationApis: [localApi, cloudApi],
      start: { rootView: 'devices' },
    })

    expect(api.resources!.devices.cloud).toHaveBeenCalledTimes(1)
    expect(api.resources!.list).not.toHaveBeenCalled()
    expect(localApi.resources!.list).not.toHaveBeenCalled()
    expect(cloudApi.resources!.list).not.toHaveBeenCalled()
    expect(
      container.querySelector('[data-testid="collaboration-devices-row-device:current-runtime"]')
    ).toBeNull()
    expect(byTestId('collaboration-devices-row-1876').textContent).toContain('Claude Code')
    expect(container.querySelector('[data-testid="collaboration-devices-row-1839"]')).toBeNull()
    expect(byTestId(`collaboration-devices-row-${availableEnvironment.id}`)).toBeTruthy()
  })

  it('keeps the canonical local device when cloud navigation fails', async () => {
    const { api } = createApi({
      initialResources: { agents: [], execution_environments: [environment] },
    })
    const { api: localApi } = createApi()
    const { api: cloudApi } = createApi()
    cloudApi.projects.list = vi.fn(async () => {
      throw new Error('Cloud unavailable')
    })
    cloudApi.workspaces!.list = vi.fn(async () => {
      throw new Error('Cloud unavailable')
    })

    await renderPlatform(api, {
      navigationApis: [localApi, cloudApi],
      start: { rootView: 'devices' },
    })

    expect(api.resources!.devices.cloud).toHaveBeenCalledTimes(1)
    expect(api.resources!.list).not.toHaveBeenCalled()
    expect(byTestId(`collaboration-devices-row-${environment.id}`)).toBeTruthy()
  })

  it('renders devices before navigation and cloud discovery complete without loading agents', async () => {
    const { api } = createApi()
    let resolveCloud!: (devices: CollaborationExecutionEnvironment[]) => void
    const pending = new Promise<CollaborationExecutionEnvironment[]>(resolve => {
      resolveCloud = resolve
    })
    api.resources!.devices = {
      local: vi.fn(async () => [environment]),
      cloud: vi.fn(() => pending),
    }
    api.projects.list = vi.fn(() => new Promise(() => {}))
    api.workspaces!.list = vi.fn(() => new Promise(() => {}))
    await renderPlatform(api, { start: { rootView: 'devices' } })
    expect(byTestId(`collaboration-devices-row-${environment.id}`)).toBeTruthy()
    expect(byTestId('collaboration-devices-loading')).toBeTruthy()
    expect(container.textContent).not.toContain('尚未添加设备')
    expect(api.resources!.list).not.toHaveBeenCalled()
    await act(async () => resolveCloud([availableEnvironment]))
    expect(byTestId(`collaboration-devices-row-${availableEnvironment.id}`)).toBeTruthy()
    expect(container.querySelector('[data-testid="collaboration-devices-loading"]')).toBeNull()
  })

  it('retains each source snapshot on reopening and failed refresh, and accepts empty retry results', async () => {
    const { api } = createApi()
    const cloud = vi.fn(async () => [availableEnvironment])
    const local = vi.fn(async () => [environment])
    api.resources!.devices = { local, cloud }
    await renderPlatform(api, { start: { rootView: 'devices' } })
    await click(byTestId('collaboration-primary-agents'))
    cloud.mockRejectedValueOnce(new Error('Cloud connection lost'))
    local.mockResolvedValue([])
    await click(byTestId('collaboration-primary-devices'))
    expect(byTestId(`collaboration-devices-row-${availableEnvironment.id}`)).toBeTruthy()
    expect(
      container.querySelector(`[data-testid="collaboration-devices-row-${environment.id}"]`)
    ).toBeNull()
    expect(byTestId('collaboration-devices-error-cloud').textContent).toContain('云端设备加载失败')
    cloud.mockResolvedValue([])
    await click(byTestId('collaboration-devices-retry-cloud'))
    expect(
      container.querySelector(
        `[data-testid="collaboration-devices-row-${availableEnvironment.id}"]`
      )
    ).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-devices-error-cloud"]')).toBeNull()
    expect(container.textContent).toContain('尚未添加设备')
  })

  it('does not turn an initial device failure into an empty result', async () => {
    const { api } = createApi()
    api.resources!.devices.cloud = vi.fn().mockRejectedValue(new Error('Access denied'))
    await renderPlatform(api, { start: { rootView: 'devices' } })
    expect(byTestId('collaboration-devices-error-cloud').textContent).toContain('云端设备加载失败')
    expect(container.textContent).not.toContain('尚未添加设备')
    expect(
      container.querySelector('.collaboration-resource-collection-header')?.textContent
    ).toContain('设备—')
  })

  it('joins local and registered views by persistent runtime even when their APP aliases differ', async () => {
    const { api } = createApi()
    api.resources!.devices = {
      local: vi.fn(async () => [
        {
          ...environment,
          id: 'local-entry',
          device_key: 'ipc-alias',
          runtime_instance_id: 'installation-current',
        },
      ]),
      cloud: vi.fn(async () => [
        {
          ...environment,
          id: 'registered',
          device_key: 'registered-route',
          app_device_id: 'app-alias',
          runtime_instance_id: 'installation-current',
        },
        {
          ...environment,
          id: 'different-installation',
          device_key: 'registered-route-2',
          app_device_id: 'app-alias',
          runtime_instance_id: 'installation-other',
        },
      ]),
    }
    await renderPlatform(api, { start: { rootView: 'devices' } })
    expect(
      container.querySelector('[data-testid="collaboration-devices-row-local-entry"]')
    ).toBeNull()
    expect(byTestId('collaboration-devices-row-registered').textContent).toContain('当前设备')
    expect(byTestId('collaboration-devices-row-different-installation').textContent).not.toContain(
      '当前设备'
    )
  })

  it('marks only the current runtime and sorts devices consistently across response order changes', async () => {
    const current = {
      ...environment,
      id: 'current',
      device_key: 'app-record-42',
      app_device_id: 'current-runtime',
      name: 'Z current',
    }
    const other = (id: string, name: string, status: 'online' | 'offline') => ({
      ...environment,
      id,
      name,
      device_key: `runtime-${id}`,
      status,
    })
    const catalog = [
      other('old-10', 'Same MacBook', 'offline'),
      other('runner-10', 'Runner 10', 'online'),
      other('old-2', 'Same MacBook', 'offline'),
      current,
      other('runner-2', 'Runner 2', 'online'),
    ]
    const { api } = createApi({
      initialResources: { agents: [], execution_environments: catalog },
    })
    api.resources!.devices.local = vi.fn(async () => [
      {
        ...current,
        id: 'local-placeholder',
        device_key: 'current-runtime',
        is_current_device: true,
      },
    ])
    const manageResource = vi.fn()
    await renderPlatform(api, { manageResource, start: { rootView: 'devices' } })
    expect(container.querySelector('[data-testid="collaboration-devices-row-old-2"]')).toBeNull()
    const rows = () => [
      ...container.querySelectorAll<HTMLElement>('[data-testid^="collaboration-devices-row-"]'),
    ]
    const order = () =>
      rows().map(row => row.dataset.testid?.replace('collaboration-devices-row-', ''))
    expect(order()).toEqual(['current', 'runner-2', 'runner-10'])
    expect(rows().filter(row => row.textContent?.includes('当前设备'))).toEqual([
      byTestId('collaboration-devices-row-current'),
    ])
    await click(byTestId('collaboration-devices-settings-current'))
    expect(manageResource).toHaveBeenLastCalledWith('environments', 'current', 'local')
    await click(byTestId('collaboration-primary-agents'))
    vi.mocked(api.resources!.devices.cloud!).mockResolvedValue([...catalog].reverse())
    await click(byTestId('collaboration-primary-devices'))
    expect(order()).toEqual(['current', 'runner-2', 'runner-10'])
  })

  it('shows local and cloud device resources inside collaboration', async () => {
    const { api } = createApi({
      initialWorkspaces: [localWorkspace, workspace, groupWorkspace],
    })
    api.resources!.devices.local = vi.fn(async () => [{ ...environment, is_current_device: true }])
    const manageResource = vi.fn()
    const renderDeviceCreator = vi.fn(
      ({
        source,
        onCreated,
      }: {
        source: 'local' | 'cloud'
        onCreated(deviceId?: number): Promise<void>
      }) => (
        <div data-testid="test-device-creator">
          {source}
          <button
            data-testid="test-device-created"
            onClick={() => void onCreated(availableEnvironment.device_id)}
            type="button"
          >
            created
          </button>
        </div>
      )
    )

    await renderPlatform(api, {
      manageResource,
      renderDeviceCreator,
      capabilities: {
        workspaceLocations: ['local', 'cloud'],
        sidebarPresentation: 'full',
      },
    })

    await click(byTestId('collaboration-primary-devices'))

    expect(
      container.querySelector('.collaboration-resource-collection-header')?.textContent
    ).toContain('设备2')
    expect(
      container.querySelector('.collaboration-resource-catalog-list-header')?.textContent
    ).toContain('运行状态')
    expect(
      container.querySelector('.collaboration-resource-catalog-list-header')?.textContent
    ).toContain('运行能力')
    expect(
      container.querySelector('.collaboration-resource-catalog-list-header')?.textContent
    ).not.toContain('资源来源')
    expect(byTestId('collaboration-devices-row-environment-2')).toBeTruthy()
    expect(byTestId('collaboration-devices-row-environment-2').textContent).toContain('Claude Code')
    expect(byTestId('collaboration-devices-row-environment-2').textContent).toContain('Codex')
    expect(byTestId('collaboration-devices-row-environment-2').textContent).not.toContain(
      'claude_code'
    )
    expect(byTestId('collaboration-devices-row-environment-1')).toBeTruthy()
    expect(
      container.querySelector('[data-testid="collaboration-devices-scope-all"]')
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-devices-bind-environment-1"]')
    ).toBeNull()
    await click(byTestId('collaboration-devices-settings-environment-1'))
    expect(manageResource).toHaveBeenLastCalledWith('environments', 'environment-1', 'local')
    expect(byTestId('collaboration-devices-row-environment-2')).toBeTruthy()

    await click(byTestId('collaboration-devices-create'))
    await click(byTestId('collaboration-devices-create-cloud-personal'))
    expect(renderDeviceCreator).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'cloud',
        hasCloudDevice: true,
      })
    )
    expect(byTestId('test-device-creator').textContent).toContain('cloud')

    await click(byTestId('collaboration-devices-create'))
    await click(byTestId('collaboration-devices-create-cloud-groups'))
    await click(byTestId(`collaboration-devices-create-workspace-${groupWorkspace.id}`))
    await click(byTestId('test-device-created'))
    expect(api.workspaces?.addExecutionEnvironment).toHaveBeenCalledWith(groupWorkspace.id, {
      deviceId: availableEnvironment.device_id,
    })

    await click(byTestId('collaboration-devices-bind-environment-2'))
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('分组只引用资源')
    await click(byTestId(`collaboration-devices-space-${workspace.id}`))
    expect(api.workspaces?.addExecutionEnvironment).toHaveBeenCalledWith(workspace.id, {
      deviceId: availableEnvironment.device_id,
    })
  })

  it('uses context navigation without exposing storage location in the Web host', async () => {
    const { api } = createApi()
    await renderPlatform(api, {
      capabilities: {
        workspaceLocations: ['cloud'],
        sidebarPresentation: 'context',
      },
    })

    expect(container.querySelector('.collaboration-platform-brand')).toBeNull()
    expect(container.textContent).not.toContain('当前设备')
    expect(byTestId('collaboration-workspace-workspace-1').getAttribute('data-location')).toBeNull()
  })

  it('creates the first workspace and exposes platform and workspace navigation', async () => {
    const { api } = createApi({ initialWorkspaces: [], initialProjects: [] })
    await renderPlatform(api, {
      workspaceOwnerOptions: [
        { label: '个人', namespace: 'default' },
        { label: '研发团队', namespace: 'engineering' },
      ],
    })

    expect(container.textContent).toContain('还没有协作分组')
    expect(container.querySelector('[data-testid="collaboration-nav-resources"]')).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-nav-all-spaces"]')).toBeNull()
    await click(byTestId('collaboration-workspace-sidebar-create'))
    await change(byTestId('collaboration-workspace-name-input') as HTMLInputElement, workspace.name)
    await change(
      byTestId('collaboration-workspace-description-input') as HTMLTextAreaElement,
      workspace.description
    )
    await change(
      byTestId('collaboration-workspace-owner-select') as HTMLSelectElement,
      'engineering'
    )
    await click(byTestId('collaboration-workspace-create-confirm'))
    expect(api.workspaces?.create).toHaveBeenCalledWith({
      name: workspace.name,
      description: workspace.description,
      namespace: 'engineering',
    })

    expect(container.querySelector('[data-testid="collaboration-workspace-back"]')).toBeNull()
    expect(byTestId('collaboration-workspace-nav-projects')).toBeTruthy()
    const sidebar = byTestId('collaboration-platform-sidebar')
    const workspaceTree = sidebar.querySelector('.collaboration-workspace-tree')
    const workspaceGroup = workspaceTree?.children[0]
    expect(workspaceGroup?.classList).toContain('collaboration-workspace-group')
    expect(workspaceGroup?.children[0]?.classList).toContain('collaboration-workspace-row')
    const workspaceActions = byTestId('collaboration-workspace-actions')
    const workspaceRow = workspaceActions.closest('.collaboration-workspace-row')
    expect(workspaceActions.closest('.collaboration-workspace-actions')?.nextElementSibling).toBe(
      workspaceRow?.querySelector('.collaboration-workspace-toggle')
    )
    expect(workspaceGroup?.children[1]?.classList).toContain('collaboration-workspace-project-list')
    expect(sidebar.querySelector('.collaboration-workspace-home')).toBeNull()
    expect(sidebar.querySelector('.collaboration-platform-project-mark')).toBeNull()
    expect(sidebar.textContent).not.toContain('云端 · 可跨设备协作')
    expect(sidebar.textContent).not.toContain('全部项目')
    expect(
      container.querySelector('[data-testid="collaboration-workspace-nav-members"]')
    ).toBeNull()
    expect(byTestId('collaboration-workspace-starter-configure-agents').textContent).toContain(
      '配置智能体'
    )
    expect(container.textContent).toContain(
      '项目负责组织 Issue、成员和分配方式；智能体与执行环境可以稍后配置。'
    )
    await click(byTestId('collaboration-workspace-starter-configure-agents'))
    expect(byTestId('collaboration-workspace-participants-tab-agents')).toBeTruthy()
    expect(container.textContent).toContain(agent.name)
    await click(byTestId(`collaboration-workspace-${workspace.id}`))

    await click(byTestId('collaboration-workspace-starter-invite-members'))
    expect(container.textContent).toContain(member.user_name)
    await click(byTestId('collaboration-workspace-participants-tab-groups'))
    expect(byTestId('project-leader-configure-agent:' + agent.team_id)).toBeTruthy()
    expect(container.querySelector('[data-testid="collaboration-group-open-create"]')).toBeNull()
    await click(byTestId('collaboration-workspace-nav-execution-environments'))
    expect(container.textContent).toContain(environment.name)
    await click(byTestId('collaboration-workspace-actions'))
    await click(portalByTestId('collaboration-workspace-nav-settings'))
    expect(byTestId('collaboration-workspace-settings-save')).toBeTruthy()
  })

  it('keeps only workspace creation in the spaces section header', async () => {
    const { api } = createApi()
    const manageResource = vi.fn()
    await renderPlatform(api, { manageResource })

    expect(byTestId('collaboration-workspace-sidebar-create')).toBeTruthy()
    expect(
      container.querySelector('[data-testid="collaboration-workspace-section-actions"]')
    ).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-manage-agents"]')).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-manage-environments"]')).toBeNull()
    expect(manageResource).not.toHaveBeenCalled()
  })

  it('summarizes cross-project operations and opens items that need attention', async () => {
    const runningIssue = {
      ...issue,
      id: 'issue-running',
      status: 'in_progress',
      execution_state: 'running',
    }
    const failedIssue = {
      ...issue,
      id: 'issue-failed',
      title: '发布流水线失败',
      execution_state: 'failed',
    }
    const { api } = createApi({
      initialIssues: [runningIssue, failedIssue],
    })
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    expect(byTestId('collaboration-workspace-home')).toBeTruthy()
    expect(byTestId(`collaboration-workspace-operation-project-${project.id}`)).toBeTruthy()
    expect(container.textContent).toContain('运行中')
    expect(container.textContent).toContain('发布流水线失败')

    await click(byTestId(`collaboration-workspace-attention-${failedIssue.id}`))
    const location = JSON.parse(byTestId('test-location').textContent ?? '{}')
    expect(location).toMatchObject({
      workspaceView: 'projects',
      projectId: project.id,
      issueId: failedIssue.id,
    })
  })

  it('opens workspace settings directly from the workspace home', async () => {
    const { api } = createApi()
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await click(byTestId('collaboration-workspace-home-settings'))

    expect(byTestId('workspace-settings-shell')).toBeTruthy()
    expect(byTestId('collaboration-workspace-settings-save')).toBeTruthy()
  })

  it.each([
    'collaboration-workspace-project-create',
    'collaboration-workspace-starter-create-project',
  ])('opens the cloud project form directly from %s', async testId => {
    const { api } = createApi({ initialProjects: [] })
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    const trigger = byTestId(testId)
    expect(trigger.getAttribute('aria-haspopup')).toBeNull()
    expect(trigger.querySelector('.lucide-chevron-down')).toBeNull()
    await click(trigger)
    expect(portalByTestId('collaboration-project-create-dialog')).toBeTruthy()
    expect(document.body.querySelector(`[data-testid="${testId}-menu"]`)).toBeNull()
    expect(api.projects.create).not.toHaveBeenCalled()
  })

  it('keeps the workspace overview available when one project snapshot fails', async () => {
    const unavailableProject = {
      ...project,
      id: 'project-2',
      public_id: 'project-public-2',
      project_key: 'OPS',
      name: '发布运维',
    }
    const { api } = createApi({
      initialProjects: [project, unavailableProject],
    })
    api.issues.getBoardSnapshot = vi.fn(async (projectId: string) => {
      if (projectId === unavailableProject.id) {
        throw new Error('snapshot unavailable')
      }
      return {
        items: [issue],
        members: [member],
        agents: [agent],
        taskBindings: [],
      }
    })

    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    expect(byTestId('collaboration-workspace-home')).toBeTruthy()
    expect(
      byTestId(`collaboration-workspace-operation-project-${unavailableProject.id}`)
    ).toBeTruthy()
    expect(byTestId(`collaboration-workspace-unavailable-${unavailableProject.id}`)).toBeTruthy()
    expect(container.textContent).toContain('状态不可用')
    expect(
      container.querySelector(
        '.collaboration-workspace-operation-metrics [data-tone="failed"] strong'
      )?.textContent
    ).toBe('0')
  })

  it('formats workspace operation times with the selected locale', async () => {
    const { api } = createApi()
    await renderPlatform(api, { locale: 'en', start: { workspaceId: workspace.id } })

    expect(container.textContent).toContain('Sep')
  })

  it('waits for the required local group before enabling offline project creation', async () => {
    const { api } = createApi({ initialWorkspaces: [], initialProjects: [] })
    const ready = deferred<CollaborationWorkspace[]>()
    api.workspaces!.list = vi.fn(() => ready.promise)
    await renderPlatform(api, {
      capabilities: {
        projectNavigation: 'projects',
        projectLocation: 'local',
      },
      start: { collaborationDomain: 'local' },
    })
    await click(byTestId('collaboration-workspace-actions-collaboration-default-workspace'))
    expect(
      portalByTestId('collaboration-workspace-nav-create-project').getAttribute('aria-disabled')
    ).toBe('true')
    await act(async () => ready.resolve([localWorkspace]))
    expect(
      portalByTestId('collaboration-workspace-nav-create-project').getAttribute('aria-disabled')
    ).toBeNull()
  })

  it('preserves the stored personal group name when saving its description', async () => {
    const personal = {
      ...workspace,
      is_system_default: true,
      name: 'Stored personal identity',
    }
    const { api } = createApi({ initialWorkspaces: [personal] })
    await renderPlatform(api, {
      start: {
        workspaceId: personal.id,
        workspaceView: 'settings',
      },
    })
    expect(
      (container.querySelector('.collaboration-workspace-settings input') as HTMLInputElement).value
    ).toBe('个人分组')
    await change(
      container.querySelector('.collaboration-workspace-settings textarea') as HTMLTextAreaElement,
      'Updated description'
    )
    await click(byTestId('collaboration-workspace-settings-save'))
    expect(api.workspaces?.update).toHaveBeenCalledWith(personal.id, {
      version: personal.version,
      name: personal.name,
      description: 'Updated description',
    })
  })

  it.each(['Owner', 'Maintainer'] as const)(
    'allows %s to view and save workspace settings',
    async role => {
      const managedWorkspace = { ...workspace, access_role: role }
      const { api } = createApi({ initialWorkspaces: [managedWorkspace] })
      await renderPlatform(api, {
        start: {
          workspaceId: workspace.id,
          workspaceView: 'settings',
        },
      })

      expect(byTestId('collaboration-workspace-nav-settings')).toBeTruthy()
      await change(
        container.querySelector('.collaboration-workspace-settings input') as HTMLInputElement,
        '更新后的空间'
      )
      await click(byTestId('collaboration-workspace-settings-save'))
      expect(api.workspaces?.update).toHaveBeenCalledWith(workspace.id, {
        version: workspace.version,
        name: '更新后的空间',
        description: workspace.description,
      })
    }
  )

  it('keeps workspace settings mounted while refreshing another workspace section', async () => {
    const { api } = createApi()
    await renderPlatform(api, { start: { workspaceId: workspace.id } })
    const pendingWorkspaces = deferred<CollaborationWorkspace[]>()
    api.workspaces!.list = vi.fn(() => pendingWorkspaces.promise)

    await click(byTestId('collaboration-workspace-actions'))
    await click(portalByTestId('collaboration-workspace-nav-settings'))

    expect(byTestId('workspace-settings-shell')).toBeTruthy()
    expect(byTestId('collaboration-workspace-nav-participants')).toBeTruthy()

    pendingWorkspaces.resolve([workspace])
  })

  it.each(['Developer', 'Viewer', 'Member'] as const)(
    'hides workspace settings from %s even for a direct settings location',
    async role => {
      const restrictedWorkspace = { ...workspace, access_role: role }
      const { api } = createApi({ initialWorkspaces: [restrictedWorkspace] })
      await renderPlatform(api, {
        start: {
          workspaceId: workspace.id,
          workspaceView: 'settings',
        },
      })

      expect(
        container.querySelector('[data-testid="collaboration-workspace-nav-settings"]')
      ).toBeNull()
      expect(
        container.querySelector('[data-testid="collaboration-workspace-settings-save"]')
      ).toBeNull()
      expect(api.workspaces?.update).not.toHaveBeenCalled()
    }
  )

  it.each(['Viewer', 'RestrictedAnalyst'] as const)(
    'discovers a %s project from home without workspace membership or extra requests',
    async role => {
      const visibleProject = {
        ...project,
        access_role: role,
        workspace_context: {
          id: workspace.id,
          public_id: 'parent-public',
          name: workspace.name,
        },
      }
      const { api } = createApi({
        initialWorkspaces: [],
        initialProjects: [visibleProject],
      })
      api.workspaces!.getNavigationContext = vi.fn(async () => {
        throw new Error('Parent context must come from the project list')
      })
      const renderProject = vi.fn(() => <div data-testid="accessible-project">Project content</div>)
      await renderPlatform(api, { renderProject })

      const parent = byTestId(`collaboration-workspace-${workspace.id}`)
      expect(parent.textContent).toContain(workspace.name)
      expect(container.querySelector('[data-testid="collaboration-workspace-actions"]')).toBeNull()
      await click(byTestId(`collaboration-workspace-project-${project.id}`))
      expect(byTestId('accessible-project')).toBeTruthy()
      expect(api.workspaces!.getNavigationContext).not.toHaveBeenCalled()
      expect(api.workspaces!.get).not.toHaveBeenCalled()
      expect(api.workspaces!.listMembers).not.toHaveBeenCalled()
      expect(api.workspaces!.listAgents).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')).toBeNull()
    }
  )

  it.each(['pending', 'denied'])(
    'opens an invited Issue while project navigation is %s',
    async mode => {
      const onInvitedIssueViewed = vi.fn()
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      const intersections = new Map<Element, IntersectionObserverCallback>()
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(private callback: IntersectionObserverCallback) {}
          observe(element: Element) {
            intersections.set(element, this.callback)
          }
          unobserve(element: Element) {
            intersections.delete(element)
          }
          disconnect() {}
        }
      )
      const invited = { ...issue, invited_only: true, can_edit: true }
      const { api } = createApi({
        initialWorkspaces: [],
        initialProjects: [],
        initialIssues: [invited],
      })
      api.issues.get = vi.fn().mockResolvedValue(invited)
      api.issues.markRead = vi.fn().mockResolvedValue(invited)
      api.workspaces!.get = vi.fn(() =>
        mode === 'pending'
          ? new Promise<CollaborationWorkspace>(() => {})
          : Promise.reject(new Error('Workspace access denied'))
      )
      api.projects.get = vi.fn().mockRejectedValue(new Error('Project access denied'))
      await renderPlatform(api, {
        onInvitedIssueViewed,
        start: {
          workspaceId: workspace.id,
          projectId: project.id,
          issueId: issue.id,
        },
      })
      await click(byTestId('cloud-todo-collaborators'))
      expect(portalByTestId('cloud-todo-add-collaborator').hasAttribute('disabled')).toBe(false)
      expect(byTestId('collaboration-issue-comment')).toBeTruthy()
      expect(api.issues.get).toHaveBeenCalledWith(issue.id)
      const panel = byTestId('collaboration-root')
      const intersect = intersections.get(panel)
      expect(intersect).toBeDefined()
      expect(onInvitedIssueViewed).not.toHaveBeenCalled()
      const entry = {
        isIntersecting: true,
        intersectionRatio: 1,
      } as IntersectionObserverEntry
      intersect!([entry], {} as IntersectionObserver)
      intersect!([entry], {} as IntersectionObserver)
      expect(onInvitedIssueViewed).toHaveBeenCalledExactlyOnceWith()
      visibility.mockRestore()
      expect(api.executions.list).not.toHaveBeenCalled()
    }
  )

  it('waits for host project metadata instead of mounting a temporary web editor', async () => {
    const { api } = createApi()
    const pending = deferred<CollaborationProject>()
    api.projects.get = vi.fn(() => pending.promise)
    api.projects.list = vi.fn(async () => [])
    const renderProject = vi.fn(() => <input data-testid="host-issue-draft" />)
    await renderPlatform(api, {
      renderProject,
      start: {
        projectId: project.id,
        issueId: issue.id,
      },
    })
    expect(container.querySelector('[data-testid="collaboration-issue-comment"]')).toBeNull()
    expect(renderProject).not.toHaveBeenCalled()
    pending.resolve(project)
    await flush()
    const input = byTestId('host-issue-draft') as HTMLInputElement
    input.value = 'Unsaved host draft'
    await flush()
    expect(byTestId('host-issue-draft')).toBe(input)
    expect(input.value).toBe('Unsaved host draft')
  })

  it('uses the Issue editor for a confirmed invitation when a host renderer needs project access', async () => {
    const invited = { ...issue, invited_only: true, can_edit: true }
    const { api } = createApi({
      initialWorkspaces: [],
      initialProjects: [],
      initialIssues: [invited],
    })
    api.issues.get = vi.fn().mockResolvedValue(invited)
    api.issues.markRead = vi.fn().mockResolvedValue(invited)
    api.projects.get = vi.fn().mockRejectedValue(new Error('Project access denied'))
    const renderProject = vi.fn(() => <div>Host project</div>)
    await renderPlatform(api, {
      renderProject,
      start: {
        projectId: project.id,
        issueId: issue.id,
      },
    })
    expect(byTestId('collaboration-issue-comment')).toBeTruthy()
    expect(renderProject).not.toHaveBeenCalled()
  })

  it('reports and retries an invited Issue probe while project metadata stays pending', async () => {
    const invited = { ...issue, invited_only: true, can_edit: true }
    const { api } = createApi({
      initialWorkspaces: [],
      initialProjects: [],
      initialIssues: [invited],
    })
    api.issues.get = vi
      .fn()
      .mockRejectedValueOnce(new Error('Issue temporarily unavailable'))
      .mockResolvedValue(invited)
    api.issues.markRead = vi.fn().mockResolvedValue(invited)
    api.projects.get = vi.fn(() => new Promise(() => {}))
    await renderPlatform(api, {
      renderProject: () => <div>Host project</div>,
      start: {
        projectId: project.id,
        issueId: issue.id,
      },
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Issue temporarily unavailable'
    )
    await click(byTestId('collaboration-issue-access-retry'))
    expect(byTestId('collaboration-issue-comment')).toBeTruthy()
  })

  it.each([
    { role: 'Viewer' as const, visibility: 'public' as const },
    { role: 'Viewer' as const, visibility: 'private' as const },
    { role: 'Developer' as const, visibility: 'private' as const },
    { role: 'Maintainer' as const, visibility: 'private' as const },
    { role: 'RestrictedAnalyst' as const, visibility: 'private' as const },
  ])(
    'preserves $visibility project-only $role navigation across workspace switching',
    async ({ role, visibility }) => {
      const guestProject = {
        ...project,
        access_role: role,
        visibility,
        workspace_context: {
          id: workspace.id,
          public_id: 'parent-public',
          name: workspace.name,
        },
      }
      const { api } = createApi({
        initialWorkspaces: [localWorkspace, groupWorkspace],
        initialProjects: [guestProject],
      })
      api.workspaces!.get = vi.fn(async id => {
        const accessible = [localWorkspace, groupWorkspace].find(candidate => candidate.id === id)
        if (!accessible) throw new Error('Parent workspace access denied')
        return accessible
      })
      const renderProject = vi.fn((context: CollaborationProjectRendererContext) => (
        <div data-testid="project-only-content" data-role={context.project.access_role}>
          Project content
        </div>
      ))
      await renderPlatform(api, { start: { workspaceId: groupWorkspace.id }, renderProject })
      await click(byTestId(`collaboration-workspace-toggle-${workspace.id}`))
      const assertGuestNavigation = () => {
        const parent = byTestId(`collaboration-workspace-tree-${workspace.id}`)
        expect(parent.textContent).toContain(workspace.name)
        expect(
          parent.querySelector('[data-testid="collaboration-project-parent-workspace-context"]')
            ?.tagName
        ).toBe('DIV')
        expect(parent.querySelector('.collaboration-workspace-actions')).toBeNull()
        expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
      }
      assertGuestNavigation()
      await click(byTestId(`collaboration-workspace-home-${localWorkspace.id}`))
      assertGuestNavigation()
      await click(byTestId('collaboration-workspace-nav-projects'))
      assertGuestNavigation()
      await click(byTestId(`collaboration-workspace-home-${groupWorkspace.id}`))
      assertGuestNavigation()
      await click(byTestId(`collaboration-workspace-home-${localWorkspace.id}`))
      await click(byTestId(`collaboration-workspace-project-${project.id}`))
      expect(byTestId('project-only-content')).toBeTruthy()
      expect(renderProject.mock.calls.at(-1)?.[0].project.access_role).toBe(role)
      expect(api.workspaces!.get).not.toHaveBeenCalledWith(workspace.id)
      expect(api.workspaces!.listMembers).not.toHaveBeenCalledWith(workspace.id)
      expect(api.workspaces!.listAgents).not.toHaveBeenCalledWith(workspace.id)
      expect(api.workspaces!.listExecutionEnvironments).not.toHaveBeenCalledWith(workspace.id)
      expect(api.workspaces!.addMember).not.toHaveBeenCalled()
    }
  )

  it('passes the minimal parent context to a custom restricted project renderer', async () => {
    const restrictedProject = {
      ...project,
      access_role: 'RestrictedAnalyst' as const,
    }
    const { api } = createApi({
      initialWorkspaces: [],
      initialProjects: [restrictedProject],
    })
    api.workspaces!.getNavigationContext = vi.fn(async () => ({
      id: workspace.id,
      public_id: 'workspace-public',
      location: 'cloud',
      name: workspace.name,
    }))
    api.workspaces!.listMembers = vi.fn(async () => {
      throw new Error('Workspace not found')
    })
    api.workspaces!.listAgents = vi.fn(async () => {
      throw new Error('Workspace not found')
    })
    api.workspaces!.listExecutionEnvironments = vi.fn(async () => {
      throw new Error('Workspace not found')
    })
    const renderProject = vi.fn(({ project: renderedProject, workspace: workspaceContext }) => (
      <div data-testid="restricted-custom-project">
        {renderedProject.name}:{workspaceContext.name}
      </div>
    ))

    await renderPlatform(api, {
      renderProject,
      start: {
        workspaceId: workspace.id,
        workspaceView: 'projects',
        projectId: restrictedProject.id,
        projectView: 'board',
      },
    })

    expect(byTestId('restricted-custom-project').textContent).toBe(
      `${restrictedProject.name}:${workspace.name}`
    )
    expect(renderProject).toHaveBeenCalledOnce()
    expect(renderProject).toHaveBeenCalledWith({
      project: restrictedProject,
      workspace: {
        id: workspace.id,
        public_id: 'workspace-public',
        location: 'cloud',
        name: workspace.name,
      },
    })
    expect(container.querySelector('[data-testid="collaboration-board"]')).toBeNull()
    expect(byTestId(`collaboration-workspace-project-${project.id}`)).toBeTruthy()
    expect(api.workspaces!.get).not.toHaveBeenCalled()
    expect(api.workspaces!.getNavigationContext).toHaveBeenCalledWith(workspace.id)
    expect(api.workspaces!.listMembers).not.toHaveBeenCalled()
    expect(api.workspaces!.listAgents).not.toHaveBeenCalled()
    expect(api.workspaces!.listExecutionEnvironments).not.toHaveBeenCalled()
    expect(api.resources!.list).not.toHaveBeenCalled()

    const parentContext = byTestId('collaboration-project-parent-workspace-context')
    expect(parentContext.tagName).toBe('DIV')
    const locationBeforeClick = byTestId('test-location').textContent
    await click(parentContext)
    expect(byTestId('test-location').textContent).toBe(locationBeforeClick)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(api.workspaces!.listMembers).not.toHaveBeenCalled()
  })

  it('keeps the default restricted project renderer and management tabs hidden', async () => {
    const restrictedProject = {
      ...project,
      access_role: 'RestrictedAnalyst' as const,
    }
    const otherProject = {
      ...project,
      id: 'project-2',
      public_id: 'project-public-2',
      project_key: 'OTHER',
      name: '其他已授权项目',
    }
    const { api } = createApi({
      initialWorkspaces: [],
      initialProjects: [restrictedProject, otherProject],
      initialIssues: [],
    })
    api.workspaces!.getNavigationContext = vi.fn(async () => ({
      id: workspace.id,
      public_id: 'workspace-public',
      location: 'cloud',
      name: workspace.name,
    }))
    api.projects.list = vi.fn(async (workspaceId?: string) => {
      if (workspaceId) throw new Error('Workspace not found')
      return [restrictedProject, otherProject]
    })

    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        workspaceView: 'projects',
        projectId: restrictedProject.id,
        projectView: 'board',
      },
    })

    expect(byTestId('collaboration-board')).toBeTruthy()
    expect(byTestId('collaboration-empty-project')).toBeTruthy()
    expect(container.querySelector('[data-testid="collaboration-tab-files"]')).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-tab-automation"]')).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-tab-manage"]')).toBeNull()
    expect(byTestId('collaboration-project-parent-workspace-context').tagName).toBe('DIV')
    expect(api.projects.list).not.toHaveBeenCalledWith(workspace.id)
    expect(api.projects.list).toHaveBeenCalledOnce()
    expect(api.projects.list).toHaveBeenCalledWith()
    expect(api.projects.get).not.toHaveBeenCalledWith(otherProject.id)
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('does not let an older location request overwrite a newer workspace', async () => {
    const oldWorkspace = { ...workspace, id: 'workspace-old', name: '旧空间' }
    const newWorkspace = { ...workspace, id: 'workspace-new', name: '新空间' }
    const oldList = deferred<CollaborationWorkspace[]>()
    const { api } = createApi({
      initialWorkspaces: [oldWorkspace, newWorkspace],
    })
    api.workspaces!.list = vi
      .fn()
      .mockImplementationOnce(() => oldList.promise)
      .mockResolvedValue([oldWorkspace, newWorkspace])
    api.workspaces!.get = vi.fn(async workspaceId =>
      workspaceId === newWorkspace.id ? newWorkspace : oldWorkspace
    )

    function RaceHarness() {
      const [location, setLocation] = useState<CollaborationPlatformLocation>({
        ...initialLocation,
        workspaceId: oldWorkspace.id,
      })
      return (
        <>
          <button
            data-testid="switch-workspace"
            onClick={() =>
              setLocation(current => ({
                ...current,
                workspaceId: newWorkspace.id,
              }))
            }
            type="button"
          >
            Switch
          </button>
          <CollaborationPlatformApp
            api={api}
            host={{
              accountScope: 'backend:account-7',
              location,
              capabilities: {
                automation: false,
                dingtalkAitable: false,
              },
              navigate: setLocation,
            }}
          />
        </>
      )
    }

    await render(<RaceHarness />)
    await click(byTestId('switch-workspace'))
    expect(container.textContent).toContain(newWorkspace.name)

    await act(async () => {
      oldList.resolve([oldWorkspace, newWorkspace])
      await oldList.promise
    })
    await flush()

    expect(byTestId('collaboration-workspace-nav-projects').textContent).toContain(
      newWorkspace.name
    )
  })

  it('configures workspace members, agents, and execution environments through shared UI', async () => {
    vi.useFakeTimers()
    const { api } = createApi()
    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        workspaceView: 'members',
      },
    })

    await click(byTestId('collaboration-workspace-member-invite'))
    await change(byTestId('collaboration-workspace-member-search') as HTMLInputElement, '王芳')
    await act(async () => {
      vi.advanceTimersByTime(200)
      await Promise.resolve()
    })
    await flush()
    await click(byTestId('collaboration-workspace-member-result-8'))
    expect(api.workspaces?.addMember).toHaveBeenCalledWith(workspace.id, {
      userId: 8,
      role: 'Developer',
    })

    await change(byTestId('collaboration-workspace-member-role-8') as HTMLSelectElement, 'Viewer')
    expect(api.workspaces?.updateMember).toHaveBeenCalledWith(workspace.id, 8, {
      role: 'Viewer',
    })
    await click(byTestId('collaboration-workspace-member-remove-8'))
    expect(api.workspaces?.removeMember).toHaveBeenCalledWith(workspace.id, 8)

    await click(byTestId('collaboration-workspace-participants-tab-agents'))
    await click(byTestId('project-agent-add'))
    expect(container.querySelector('[data-testid="project-agent-mode-create"]')).toBeNull()
    await click(byTestId('project-agent-option-12'))
    await click(byTestId('project-agent-wegent-create'))
    expect(api.workspaces?.addAgent).toHaveBeenCalledWith(workspace.id, {
      teamId: 12,
    })
    await click(byTestId('project-agent-archive-12'))
    expect(api.workspaces?.removeAgent).toHaveBeenCalledWith(workspace.id, 12)

    await click(byTestId('collaboration-workspace-participants-tab-groups'))
    expect(byTestId('project-leader-configure-agent:' + agent.team_id)).toBeTruthy()
    expect(container.querySelector('[data-testid="collaboration-group-open-create"]')).toBeNull()

    await click(byTestId('collaboration-workspace-nav-execution-environments'))
    await click(byTestId('collaboration-workspace-execution-environment-add'))
    await click(byTestId('collaboration-workspace-execution-environment-candidate-22'))
    expect(api.workspaces?.addExecutionEnvironment).toHaveBeenCalledWith(workspace.id, {
      deviceId: 22,
    })
    await click(byTestId('collaboration-workspace-execution-environment-remove-22'))
    expect(api.workspaces?.removeExecutionEnvironment).toHaveBeenCalledWith(workspace.id, 22)
    vi.useRealTimers()
  })

  it('keeps member invitations out of local workspace onboarding and settings', async () => {
    const localAgent: CollaborationOwnedAgent = {
      ...agent,
      id: 'local-default-agent',
      team_id: undefined,
      name: '当前设备智能体',
      location: 'local',
      owner_id: localWorkspace.id,
      owner_name: localWorkspace.name,
      deletable: false,
      runtime: 'codex',
      version: 1,
    }
    const { api } = createApi({
      initialWorkspaces: [localWorkspace],
      initialProjects: [],
      initialIssues: [],
    })
    vi.mocked(api.workspaces!.listAgents).mockResolvedValue([localAgent])
    await renderPlatform(api, {
      start: {
        workspaceId: localWorkspace.id,
        workspaceView: 'home',
      },
    })

    expect(byTestId('collaboration-workspace-starter')).toBeTruthy()
    expect(
      container.querySelector('[data-testid="collaboration-workspace-starter-invite-members"]')
    ).toBeNull()

    await click(byTestId('collaboration-workspace-starter-configure-agents'))

    expect(
      byTestId('collaboration-workspace-participants-tab-agents').getAttribute('aria-selected')
    ).toBe('true')
    expect(
      container.querySelector('[data-testid="collaboration-workspace-participants-tab-members"]')
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="collaboration-workspace-member-invite"]')
    ).toBeNull()
    expect(byTestId(`project-agent-row-${localAgent.id}`).textContent).toContain('当前设备智能体')
    expect(
      container.querySelector(`[data-testid="project-agent-archive-${localAgent.id}"]`)
    ).toBeNull()

    await click(byTestId('collaboration-workspace-participants-tab-groups'))
    expect(byTestId(`project-leader-agent:${localAgent.id}`).textContent).toContain(localAgent.name)
    expect(container.querySelector('[data-testid="collaboration-group-open-create"]')).toBeNull()
    await click(byTestId(`project-leader-configure-agent:${localAgent.id}`))
    expect(byTestId('collaboration-group-form').textContent).toContain(localAgent.name)
  })

  it('creates and re-enters a project, then switches between board, table, and issue activity', async () => {
    const { api } = createApi({
      initialProjects: [],
      initialGroups: [collaborationGroup],
    })
    api.projects.listCollaborationGroups = vi.fn(async () => [collaborationGroup])
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(byTestId('collaboration-tab-board')).toBeTruthy()
    expect(container.textContent).toContain(issue.title)
    await click(byTestId('collaboration-workspace-nav-projects'))
    expect(
      container.querySelector(`[data-testid="collaboration-project-card-${project.id}"]`)
    ).toBeNull()
    await click(byTestId(`collaboration-workspace-project-${project.id}`))
    expect(byTestId('collaboration-tab-board')).toBeTruthy()

    await click(byTestId('collaboration-tab-table'))
    expect(byTestId('collaboration-issue-table')).toBeTruthy()
    await click(
      byTestId(`collaboration-issue-table-row-${issue.id}`).querySelector(
        'button[data-tooltip-label]'
      )!
    )
    expect(byTestId('collaboration-issue-activity')).toBeTruthy()

    const comment = byTestId('collaboration-issue-comment') as HTMLTextAreaElement
    await change(comment, '请先确认接口契约')
    await click(byTestId('collaboration-issue-comment-submit'))
    expect(api.comments.create).toHaveBeenCalledWith(issue.id, '请先确认接口契约')
  })

  it('mentions and assigns the signed-in project member with collaboration groups listed first', async () => {
    const api = await renderIssueWithCollaborationGroup()
    const comment = byTestId('collaboration-issue-comment') as HTMLTextAreaElement
    await change(comment, '@')
    await click(byTestId(`collaboration-issue-mention-member-${member.user_id}`))
    await change(comment, `@${member.user_name} 请处理交互设计`)
    await click(byTestId('collaboration-issue-comment-submit'))
    expect(api.comments.create).toHaveBeenLastCalledWith(
      issue.id,
      `@${member.user_name} 请处理交互设计`
    )
    await click(byTestId('cloud-todo-detail-assignee'))
    const groupOption = portalByTestId(
      `cloud-todo-detail-assignee-option-group:${collaborationGroup.id}`
    )
    const memberOption = portalByTestId(`cloud-todo-detail-assignee-option-user:${member.user_id}`)
    expect(
      groupOption.compareDocumentPosition(memberOption) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    await click(memberOption)
    expect(container.querySelector('[data-testid="wework-assignment-notify-confirm"]')).toBeNull()
    expect(api.issues.update).toHaveBeenLastCalledWith(issue.id, {
      version: issue.version,
      assigneeUserId: member.user_id,
      notifyAssignee: true,
    })
  })

  it('clears the assignment draft after the persisted Issue replaces its source', async () => {
    const api = await renderIssueWithCollaborationGroup()
    vi.mocked(api.issues.update).mockResolvedValue({
      ...issue,
      version: issue.version + 1,
      assignee_user_id: member.user_id,
      assignee_agent_id: null,
      assignee_team_id: null,
      assignee_group_id: null,
    })
    await click(byTestId('cloud-todo-detail-assignee'))
    await click(portalByTestId(`cloud-todo-detail-assignee-option-user:${member.user_id}`))
    expect(container.querySelector('[data-testid="cloud-todo-save"]')).toBeNull()
  })

  it.each(['property', 'comment'])(
    'refreshes stale assignees before letting the user reselect a redelivery from %s',
    async entry => {
      const assignee = { ...member, user_name: 'User 7', email: null }
      const assigned = {
        ...issue,
        assignee_user_id: assignee.user_id,
        assignee_name: assignee.user_name,
      }
      const moved = {
        ...assigned,
        assignee_user_id: null,
        assignee_name: null,
        version: assigned.version + 1,
      }
      const { api } = createApi({ initialIssues: [assigned] })
      vi.mocked(api.members.list).mockResolvedValue([assignee])
      vi.mocked(api.issues.get).mockResolvedValue(assigned)
      await renderPlatform(api, {
        start: {
          workspaceId: workspace.id,
          workspaceView: 'projects',
          projectId: project.id,
          issueId: issue.id,
        },
      })
      const picker =
        entry === 'property'
          ? 'cloud-todo-detail-assignee'
          : 'collaboration-issue-comment-form-assignee'
      await click(byTestId(picker))
      const redeliver = portalByTestId(`${picker}-redeliver`)
      vi.mocked(api.issues.get).mockClear().mockResolvedValue(moved)
      if (entry === 'property') {
        vi.mocked(api.issues.update).mockRejectedValueOnce(
          Object.assign(new Error('TODO changed'), { status: 409 })
        )
        await click(redeliver)
        expect(api.issues.update).toHaveBeenCalledExactlyOnceWith(issue.id, {
          version: issue.version,
          assigneeUserId: assignee.user_id,
          notifyAssignee: true,
          redeliver: true,
        })
        expect(byTestId('cloud-todo-save-error').textContent).toContain(
          '事项已更新，请重新选择负责人'
        )
        expect(container.querySelector('[data-testid="cloud-todo-field-retry"]')).toBeNull()
      } else {
        await click(redeliver)
        await click(byTestId('collaboration-issue-comment-submit'))
        expect(api.issues.update).not.toHaveBeenCalled()
        expect(container.textContent).toContain('负责人已变化，请重新选择')
      }
      expect(api.issues.get).toHaveBeenCalledExactlyOnceWith(issue.id)
      expect(byTestId('cloud-todo-state-assignee').textContent).toBe('负责人')
      expect(byTestId('cloud-todo-state-assignee').textContent).not.toContain(assignee.user_name)
      await click(byTestId(picker))
      expect(document.body.querySelector(`[data-testid="${picker}-redeliver"]`)).toBeNull()
    }
  )

  it('keeps a failed field edit retryable after a redelivery failure', async () => {
    const assignee = { ...member, user_name: 'User 7', email: null }
    const assigned = {
      ...issue,
      can_edit: true,
      assignee_user_id: assignee.user_id,
      assignee_name: assignee.user_name,
    }
    const { api } = createApi({ initialIssues: [assigned] })
    vi.mocked(api.members.list).mockResolvedValue([assignee])
    vi.mocked(api.issues.get).mockResolvedValue(assigned)
    vi.mocked(api.issues.update)
      .mockRejectedValueOnce(new Error('Field save failed'))
      .mockRejectedValueOnce(new Error('Redelivery failed'))
      .mockResolvedValueOnce({
        ...assigned,
        priority: 'urgent',
        version: assigned.version + 1,
      })
    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        workspaceView: 'projects',
        projectId: project.id,
        issueId: issue.id,
      },
    })
    const priorityPicker = byTestId('cloud-todo-detail-priority')
    expect(byTestId('issue-property-grid').contains(priorityPicker)).toBe(true)
    expect(priorityPicker.closest('[hidden]')).toBeNull()
    await sdkSelectValue(priorityPicker, 'urgent')
    await flush()
    expect(byTestId('cloud-todo-save-error').textContent).toContain('保存任务失败')
    expect(byTestId('cloud-todo-field-retry')).toBeTruthy()

    await click(byTestId('cloud-todo-detail-assignee'))
    await click(portalByTestId('cloud-todo-detail-assignee-redeliver'))
    expect(byTestId('cloud-todo-save-error').textContent).toContain('重新投递未完成')
    await click(byTestId('cloud-todo-field-retry'))

    expect(api.issues.update).toHaveBeenCalledTimes(3)
    expect(api.issues.update).toHaveBeenLastCalledWith(issue.id, {
      version: assigned.version,
      priority: 'urgent',
    })
    expect(byTestId('cloud-todo-save-error').textContent).toContain('重新投递未完成')
    expect(container.querySelector('[data-testid="cloud-todo-field-retry"]')).toBeNull()
  })

  it.each([
    { store: 'backend' as const, marked: true, confirmed: true },
    { store: 'backend' as const, marked: false, confirmed: false },
    { store: 'local' as const, marked: false, confirmed: true },
  ])('confirms redelivery for $store with marker=$marked', async ({ store, marked, confirmed }) => {
    const assignee = { ...member, user_name: 'User 7', email: null }
    const selectedWorkspace = store === 'local' ? localWorkspace : workspace
    const selectedProject = {
      ...project,
      project_store: store,
      workspace_id: selectedWorkspace.id,
    }
    const assigned: CollaborationIssue = {
      ...issue,
      assignee_user_id: assignee.user_id,
      assignee_name: assignee.user_name,
      assignment_history: [
        {
          by_user_id: assignee.user_id,
          to_type: 'user',
          to_id: String(assignee.user_id),
          action: 'assign',
          at: '2026-09-12T01:00:00Z',
        },
      ],
    }
    const updated: CollaborationIssue = {
      ...assigned,
      version: assigned.version + 1,
      assignment_history: [
        ...assigned.assignment_history!,
        {
          ...assigned.assignment_history![0],
          action: 'reassign',
          ...(marked ? { redeliver: true } : {}),
          at: '2026-09-12T02:00:00Z',
        },
      ],
    }
    const { api } = createApi({
      initialWorkspaces: [selectedWorkspace],
      initialProjects: [selectedProject],
      initialIssues: [assigned],
    })
    vi.mocked(api.members.list).mockResolvedValue([assignee])
    vi.mocked(api.issues.get).mockResolvedValue(assigned)
    vi.mocked(api.issues.update).mockResolvedValueOnce(updated)
    await renderPlatform(api, {
      start: {
        collaborationDomain: store === 'local' ? 'local' : 'cloud',
        workspaceId: selectedWorkspace.id,
        workspaceView: 'projects',
        projectId: selectedProject.id,
        issueId: issue.id,
      },
    })
    vi.mocked(api.issues.get).mockClear()
    const picker = 'cloud-todo-detail-assignee'
    await click(byTestId(picker))
    await click(portalByTestId(`${picker}-redeliver`))
    expect(api.issues.update).toHaveBeenCalledExactlyOnceWith(issue.id, {
      version: assigned.version,
      assigneeUserId: assignee.user_id,
      notifyAssignee: true,
      redeliver: true,
    })
    expect(api.issues.get).not.toHaveBeenCalled()
    if (confirmed) {
      expect(container.querySelector('[data-testid="cloud-todo-save-error"]')).toBeNull()
    } else {
      expect(byTestId('cloud-todo-save-error').textContent).toContain('未能确认重新投递')
      expect(container.querySelector('[data-testid="cloud-todo-field-retry"]')).toBeNull()
      await click(byTestId(picker))
      await click(portalByTestId(`${picker}-option-empty`))
      expect(api.issues.update).toHaveBeenLastCalledWith(issue.id, {
        version: updated.version,
        assigneeUserId: null,
        assigneeAgentId: null,
        assigneeTeamId: null,
      })
    }
  })

  it.each([
    {
      label: 'transferred to another member',
      nextAssigneeId: 9,
      nextAssigneeName: 'User 9',
      extraHistory: [
        {
          by_user_id: 8,
          to_type: 'user' as const,
          to_id: '9',
          to_name: 'User 9',
          action: 'reassign',
          at: '2026-09-12T02:00:00Z',
        },
      ],
      expectedNextReturn: 'User 8',
      expectedNextReturnId: 8,
    },
    {
      label: 'transferred to a third member and back to current assignee',
      nextAssigneeId: 8,
      nextAssigneeName: 'User 8',
      extraHistory: [
        {
          by_user_id: 8,
          to_type: 'user' as const,
          to_id: '9',
          to_name: 'User 9',
          action: 'reassign',
          at: '2026-09-12T02:00:00Z',
        },
        {
          by_user_id: 9,
          to_type: 'user' as const,
          to_id: '8',
          to_name: 'User 8',
          action: 'reassign',
          at: '2026-09-12T02:05:00Z',
        },
      ],
      expectedNextReturn: 'User 9',
      expectedNextReturnId: 9,
    },
    {
      label: 'round-tripped back through the same previous assignee',
      nextAssigneeId: 8,
      nextAssigneeName: 'User 8',
      extraHistory: [
        {
          by_user_id: 8,
          to_type: 'user' as const,
          to_id: '7',
          to_name: 'User 7',
          action: 'reassign',
          at: '2026-09-12T02:00:00Z',
        },
        {
          by_user_id: 7,
          to_type: 'user' as const,
          to_id: '8',
          to_name: 'User 8',
          action: 'reassign',
          at: '2026-09-12T02:05:00Z',
        },
      ],
      expectedNextReturn: 'User 7',
      expectedNextReturnId: 7,
    },
  ])(
    'blocks returning to a stale previous assignee when the Issue was $label',
    async ({
      nextAssigneeId,
      nextAssigneeName,
      extraHistory,
      expectedNextReturn,
      expectedNextReturnId,
    }) => {
      const previous = { ...member, user_name: 'User 7', email: null }
      const reviewer: CollaborationMember = {
        id: 2,
        user_id: 8,
        user_name: 'User 8',
        email: null,
        role: 'Developer',
      }
      const third: CollaborationMember = {
        id: 3,
        user_id: 9,
        user_name: 'User 9',
        email: null,
        role: 'Developer',
      }
      const initial: CollaborationIssue = {
        ...issue,
        assignee_user_id: reviewer.user_id,
        assignee_name: reviewer.user_name,
        version: 2,
        assignment_history: [
          {
            by_user_id: previous.user_id,
            to_type: 'user',
            to_id: String(previous.user_id),
            to_name: previous.user_name,
            action: 'assign',
            at: '2026-09-12T01:00:00Z',
          },
          {
            by_user_id: previous.user_id,
            to_type: 'user',
            to_id: String(reviewer.user_id),
            to_name: reviewer.user_name,
            action: 'reassign',
            at: '2026-09-12T01:30:00Z',
          },
        ],
      }
      const updatedOnServer: CollaborationIssue = {
        ...initial,
        assignee_user_id: nextAssigneeId,
        assignee_name: nextAssigneeName,
        version: initial.version + extraHistory.length,
        assignment_history: [...(initial.assignment_history ?? []), ...extraHistory],
      }
      const { api } = createApi({ initialIssues: [initial] })
      vi.mocked(api.members.list).mockResolvedValue([previous, reviewer, third])
      vi.mocked(api.issues.get).mockResolvedValue(initial)
      await renderPlatform(api, {
        start: {
          workspaceId: workspace.id,
          workspaceView: 'projects',
          projectId: project.id,
          issueId: issue.id,
        },
      })
      const picker = 'collaboration-issue-comment-form-assignee'
      await click(byTestId(picker))
      const returnOption = portalByTestId(`${picker}-return`)
      expect(returnOption.textContent).toContain(previous.user_name)
      await click(returnOption)

      vi.mocked(api.issues.get).mockClear().mockResolvedValue(updatedOnServer)
      await click(byTestId('collaboration-issue-comment-submit'))

      expect(api.issues.update).not.toHaveBeenCalled()
      expect(container.textContent).toContain('负责人已变化，请重新选择')
      expect((byTestId('collaboration-issue-comment-submit') as HTMLButtonElement).disabled).toBe(
        true
      )
      await click(byTestId(picker))
      const refreshedReturn = portalByTestId(`${picker}-return`)
      expect(refreshedReturn.textContent).toContain(expectedNextReturn)
      await click(refreshedReturn)
      expect((byTestId('collaboration-issue-comment-submit') as HTMLButtonElement).disabled).toBe(
        false
      )
      await click(byTestId('collaboration-issue-comment-submit'))
      expect(api.issues.update).toHaveBeenCalledExactlyOnceWith(issue.id, {
        version: updatedOnServer.version,
        assigneeUserId: expectedNextReturnId,
        notifyAssignee: true,
      })
    }
  )

  it('mentions and assigns a project agent', async () => {
    const api = await renderIssueWithCollaborationGroup()
    const comment = byTestId('collaboration-issue-comment') as HTMLTextAreaElement
    await change(comment, '@')
    await click(byTestId(`collaboration-issue-mention-agent-${agent.id}`))
    await change(comment, `@${agent.name} 请开始实现`)
    await click(byTestId('collaboration-issue-comment-submit'))
    expect(api.comments.create).toHaveBeenLastCalledWith(issue.id, `@${agent.name} 请开始实现`)
    await click(byTestId('cloud-todo-detail-assignee'))
    await click(portalByTestId(`cloud-todo-detail-assignee-option-agent:${agent.id}`))
    expect(api.issues.update).toHaveBeenLastCalledWith(issue.id, {
      version: issue.version,
      assigneeAgentId: agent.id,
    })
  })

  it('assigns a collaboration group and displays its name', async () => {
    const api = await renderIssueWithCollaborationGroup()
    api.issues.update.mockResolvedValueOnce({
      ...issue,
      version: issue.version + 1,
      assignee_group_id: collaborationGroup.id,
      assignee_group_name: collaborationGroup.name,
    })
    await click(byTestId('cloud-todo-detail-assignee'))
    await click(portalByTestId(`cloud-todo-detail-assignee-option-group:${collaborationGroup.id}`))
    expect(byTestId('cloud-todo-state-assignee').textContent).toContain(collaborationGroup.name)
    expect(byTestId('cloud-todo-state-assignee').textContent).not.toContain('未指派')
    expect(api.issues.update).toHaveBeenLastCalledWith(issue.id, {
      version: issue.version,
      assigneeGroupId: collaborationGroup.id,
    })
  })

  it('keeps project collaboration groups assignable when the directory request fails', async () => {
    const projectWithGroup = {
      ...project,
      collaboration_groups: [collaborationGroup],
    }
    const { api } = createApi({
      initialProjects: [projectWithGroup],
      initialGroups: [],
    })
    api.projects.listCollaborationGroups = vi.fn(async () => {
      throw new Error('Directory unavailable')
    })
    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        workspaceView: 'projects',
        projectId: project.id,
        issueId: issue.id,
      },
    })

    await click(byTestId('cloud-todo-detail-assignee'))

    expect(
      portalByTestId(`cloud-todo-detail-assignee-option-group:${collaborationGroup.id}`).textContent
    ).toContain(collaborationGroup.name)
  })

  it('imports a collaboration group before creating project members and agents', async () => {
    const { api } = createApi({
      initialProjects: [],
      initialGroups: [collaborationGroup],
    })
    api.members.list = emptyAsync([])
    api.agents.create = vi.fn(async () => agent)
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-collaborator-tab-members'))
    await click(portalByTestId(`collaboration-project-create-group-${collaborationGroup.id}`))
    expect(container.textContent).toContain(member.user_name)
    expect(container.textContent).toContain(agent.name)
    expect(container.textContent).toContain(collaborationGroup.name)
    expect(container.textContent).toContain('负责人 · 仅协调')
    expect(container.textContent).not.toContain('undefined')
    await click(byTestId('collaboration-project-create-edit-group'))
    expect(portalByTestId('collaboration-project-create-model-picker').textContent).toContain(
      collaborationGroup.name
    )
    expect(portalByTestId('collaboration-project-create-group-roster').textContent).toContain(
      agent.name
    )
    await click(portalByTestId('collaboration-project-create-configuration-back'))
    expect(
      document.body.querySelector('[data-testid="collaboration-project-create-model-picker"]')
    ).toBeNull()
    expect(byTestId<HTMLButtonElement>('collaboration-project-create-confirm').disabled).toBe(false)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.members.add).toHaveBeenCalledWith(project.id, member.user_id, 'Developer')
    expect(api.agents.create).toHaveBeenCalledWith(project.id, createSharedAgentBindingInput(agent))
    expect(api.projects.createCollaborationGroup).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({
        name: collaborationGroup.name,
        leader: { kind: 'human', id: String(member.user_id) },
      })
    )
  })

  it('turns an imported group into custom collaboration after a participant is removed', async () => {
    const { api } = createApi({
      initialProjects: [],
      initialGroups: [collaborationGroup],
    })
    api.members.list = emptyAsync([])
    api.agents.create = vi.fn(async () => agent)
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-collaborator-tab-members'))
    await click(portalByTestId(`collaboration-project-create-group-${collaborationGroup.id}`))
    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        button => button.textContent === '恢复独立协作'
      )!
    )
    await click(
      container.querySelector<HTMLButtonElement>(`[aria-label="取消 ${member.user_name}"]`)!
    )
    expect(
      container.querySelector('.collaboration-project-create-collaborator-tokens')?.textContent
    ).not.toContain(member.user_name)
    expect(container.textContent).toContain(agent.name)
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.members.add).not.toHaveBeenCalled()
    expect(api.agents.create).toHaveBeenCalledWith(project.id, createSharedAgentBindingInput(agent))
    expect(api.projects.createCollaborationGroup).not.toHaveBeenCalled()
  })

  it('preselects the current online local device for a new cloud project', async () => {
    const currentEnvironment = {
      ...environment,
      is_current_device: true,
    }
    const { api } = createApi({
      initialProjects: [],
      initialResources: {
        agents: [],
        execution_environments: [currentEnvironment],
      },
    })
    api.members.list = emptyAsync([])
    api.workspaces!.listExecutionEnvironments = emptyAsync([])
    api.projects.addExecutionEnvironment = vi.fn(async () => currentEnvironment)
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.projects.addExecutionEnvironment).toHaveBeenCalledWith(
      project.id,
      currentEnvironment.device_id
    )
    expect(api.workspaces!.addExecutionEnvironment).toHaveBeenCalledWith(workspace.id, {
      deviceId: currentEnvironment.device_id,
    })
    expect(api.workspaces!.addExecutionEnvironment.mock.invocationCallOrder[0]).toBeLessThan(
      api.projects.addExecutionEnvironment.mock.invocationCallOrder[0]
    )
  })

  it('does not authorize an environment or create agents when workspace sharing fails', async () => {
    const { api } = createApi({
      initialProjects: [],
      initialResources: {
        agents: [agent],
        execution_environments: [{ ...environment, is_current_device: true }],
      },
    })
    api.workspaces!.listExecutionEnvironments = emptyAsync([])
    api.workspaces!.addExecutionEnvironment = vi.fn(async () => {
      throw new Error('Insufficient permission')
    })
    await renderPlatform(api, { start: { workspaceId: workspace.id } })
    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-confirm'))
    expect(api.projects.addExecutionEnvironment).not.toHaveBeenCalled()
    expect(api.agents.create).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '检查项目设置和当前账号的配置权限'
    )
  })

  it('does not create project agents when member or environment setup fails', async () => {
    const currentEnvironment = {
      ...environment,
      is_current_device: true,
    }
    const { api } = createApi({
      initialProjects: [],
      initialGroups: [collaborationGroup],
      initialResources: {
        agents: [agent],
        execution_environments: [currentEnvironment],
      },
    })
    api.projects.addExecutionEnvironment = vi.fn(async () => {
      throw new Error('environment setup failed')
    })
    api.agents.create = vi.fn(async () => agent)
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-collaborator-tab-members'))
    await click(portalByTestId(`collaboration-project-create-group-${collaborationGroup.id}`))
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.projects.addExecutionEnvironment).toHaveBeenCalledWith(
      project.id,
      currentEnvironment.device_id
    )
    expect(api.agents.create).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
  })

  it('does not create project agents when member setup fails', async () => {
    const { api } = createApi({
      initialProjects: [],
      initialGroups: [collaborationGroup],
    })
    api.members.list = emptyAsync([])
    api.members.add = vi.fn(async () => {
      throw new Error('member setup failed')
    })
    api.agents.create = vi.fn(async () => agent)
    await renderPlatform(api, { start: { workspaceId: workspace.id } })

    await chooseBlankProjectCreation('collaboration-workspace-project-create')
    await change(byTestId('collaboration-project-name-input') as HTMLInputElement, project.name)
    await click(byTestId('collaboration-project-create-add-collaborator'))
    await click(portalByTestId('collaboration-project-create-collaborator-tab-members'))
    await click(portalByTestId(`collaboration-project-create-group-${collaborationGroup.id}`))
    await click(byTestId('collaboration-project-create-confirm'))

    expect(api.agents.create).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
  })

  it('loads table assignments by issue id and renders the real target name', async () => {
    const { api, assignments } = createApi()
    assignments.push({
      id: 'assignment-table',
      issue_id: issue.id,
      target_type: 'agent',
      target_id: agent.id,
      target_name: '表格真实智能体',
      workflow_step: '实现',
      comment_id: null,
      created_by_user_id: 1,
      created_by_user_name: '项目经理',
      status: 'active',
      created_at: '2026-09-12T02:00:00Z',
      updated_at: '2026-09-12T02:00:00Z',
    })

    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        projectId: project.id,
        projectView: 'table',
      },
    })

    expect(api.assignments?.list).toHaveBeenCalledWith(issue.id)
    expect(byTestId(`collaboration-issue-table-row-${issue.id}`).textContent).toContain(
      '表格真实智能体'
    )
  })

  it('refreshes the current assignee name when returning to the table', async () => {
    const { api, assignments } = createApi()
    const humanAssignment: CollaborationAssignment = {
      id: 'table-human',
      issue_id: issue.id,
      target_type: 'human',
      target_id: '1',
      target_name: '当前负责人',
      workflow_step: '需求确认',
      comment_id: null,
      created_by_user_id: 1,
      created_by_user_name: '项目经理',
      status: 'active',
      created_at: '2026-09-12T02:00:00Z',
      updated_at: '2026-09-12T02:00:00Z',
    }
    assignments.push(humanAssignment)
    await renderPlatform(api, {
      start: {
        workspaceId: workspace.id,
        projectId: project.id,
      },
    })
    expect(api.assignments?.list).not.toHaveBeenCalled()

    await click(byTestId('collaboration-tab-table'))
    expect(byTestId(`collaboration-issue-table-row-${issue.id}`).textContent).toContain(
      humanAssignment.target_name
    )
    expect(api.assignments?.list).toHaveBeenCalledExactlyOnceWith(issue.id)

    await click(byTestId('collaboration-tab-board'))
    assignments.push({
      ...humanAssignment,
      id: 'table-agent',
      target_type: 'agent',
      target_id: agent.id,
      target_name: agent.name,
      workflow_step: '实现',
      created_at: '2026-09-12T03:00:00Z',
      updated_at: '2026-09-12T03:00:00Z',
    })
    await click(byTestId('collaboration-tab-table'))

    const rowText = byTestId(`collaboration-issue-table-row-${issue.id}`).textContent
    expect(rowText).toContain(agent.name)
    expect(rowText).not.toContain(humanAssignment.target_name)
    expect(api.assignments?.list).toHaveBeenCalledTimes(2)
  })
})

describe('Issue permission separation in the real shared editor', () => {
  it('keeps editing, commenting, assigning, and starting work independent', async () => {
    const titleScrollHeight = vi
      .spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(96)
    const { api } = createApi()
    const onCreateTask = vi.fn()
    await render(
      <IssueDetail
        api={api}
        project={{ ...project, access_role: 'Developer' }}
        issue={{ ...issue, can_edit: false, can_view_detail: true }}
        allIssues={[issue]}
        comments={[]}
        assignments={[]}
        executions={[]}
        members={[member]}
        agents={[agent]}
        messages={collaborationMessages['zh-CN']}
        onClose={vi.fn()}
        onChange={vi.fn()}
        onCommentsChange={vi.fn()}
        onAssignmentsChange={vi.fn()}
        onCreateTask={onCreateTask}
        onConflict={async () => undefined}
        onError={vi.fn()}
      />
    )

    expect((byTestId('cloud-todo-detail-title') as HTMLTextAreaElement).readOnly).toBe(true)
    expect((byTestId('cloud-todo-detail-title') as HTMLTextAreaElement).style.height).toBe('96px')
    expect(byTestId('collaboration-issue-comment').getAttribute('contenteditable')).toBe('true')
    expect(container.querySelector('[data-testid="collaboration-assignment-target"]')).toBeNull()
    await click(byTestId('cloud-todo-toggle-tasks'))
    expect(container.querySelectorAll('[data-testid="cloud-todo-create-task"]')).toHaveLength(1)
    expect(byTestId('cloud-todo-tasks').contains(byTestId('cloud-todo-create-task'))).toBe(true)
    await click(byTestId('cloud-todo-create-task'))
    expect(onCreateTask).toHaveBeenCalledOnce()
    titleScrollHeight.mockRestore()
  })
  it('retains pending files while the last writable project is read-only', async () => {
    const { api, projects } = createApi()
    let composer!: IssueHomeTaskComposerProps
    const home = (refreshKey: string, accountScope = 'first') => (
      <PlatformHarness
        api={api}
        accountScope={accountScope}
        refreshKey={refreshKey}
        capabilities={{ automation: false, dingtalkAitable: false, projectNavigation: 'projects' }}
        createIndependentIssue={vi.fn()}
        renderPersonalHome={({ createIssue }) => createIssue}
        renderIssueComposer={props => {
          composer = props
          return null
        }}
      />
    )
    projects[0] = { ...project, access_role: 'Developer' }
    await render(home('start'))
    const directory = deferred<CollaborationWorkspace[]>()
    vi.mocked(api.workspaces!.list).mockReturnValueOnce(directory.promise)
    const recheck = deferred<CollaborationProject[]>()
    vi.mocked(api.projects.list).mockReturnValueOnce(recheck.promise)
    await render(home('recheck'))
    expect(composer.selectedProject).toBeUndefined()
    expect(await composer.onSubmit('Work')).toBe(false)
    expect(api.issues.create).not.toHaveBeenCalled()
    await act(async () => {
      composer.onDraftChange?.('New draft')
      composer.onChange('New draft')
    })
    await act(async () => directory.resolve([workspace]))
    expect(await composer.onSubmit('New draft')).toBe(false)
    expect(api.issues.create).not.toHaveBeenCalled()
    await act(async () => recheck.resolve([...projects]))
    expect(composer.projectId).toBe(project.id)
    expect(composer.value).toBe('New draft')
    await act(async () => {
      composer.onDraftChange?.('')
      composer.onChange('')
    })
    expect(composer.projectId).toBe(project.id)
    const file = new File(['notes'], 'notes.txt')
    await act(async () => composer.onFileSelect(file))
    expect(composer.pendingFiles).toEqual([file])

    projects[0] = { ...project, access_role: 'Viewer' }
    const access = deferred<CollaborationProject[]>()
    const spaces = deferred<CollaborationWorkspace[]>()
    vi.mocked(api.projects.list).mockReturnValueOnce(access.promise)
    vi.mocked(api.workspaces!.list).mockReturnValueOnce(spaces.promise)
    await render(home('revoked'))
    expect(composer.selectedProject).toBeUndefined()
    expect(composer.pendingFiles).toEqual([file])
    await act(async () => access.resolve([...projects]))
    expect(composer.selectedProject).toBeUndefined()
    await act(async () => spaces.resolve([workspace]))
    expect(composer.projects).toEqual([])
    expect(composer.selectedProject).toBeUndefined()
    expect(composer.pendingFiles).toEqual([file])
    projects.push({ ...project, id: 'another' })
    await render(home('another-project'))
    expect(composer.projects.map(item => item.id)).toEqual(['another'])
    expect(composer.selectedProject).toBeUndefined()
    expect(await composer.onSubmit('Work')).toBe(false)
    expect(api.issues.create).not.toHaveBeenCalled()

    projects[0] = { ...project, access_role: 'Developer' }
    await render(home('restored'))
    expect(composer.projectId).toBe(project.id)
    expect(composer.pendingFiles).toEqual([file])
    await render(home('restored', 'second'))
    expect(composer.pendingFiles).toEqual([])
  })

  it('preserves a newer host draft when a submission finishes after remount', async () => {
    const { api } = createApi({ initialProjects: [project] })
    const pending = deferred<CollaborationIssue>()
    vi.mocked(api.issues.create).mockReturnValueOnce(pending.promise)
    function Host() {
      const [open, setOpen] = useState(true)
      const [value, setValue] = useState('Original submission')
      const revision = useRef(0)
      return (
        <>
          <button data-testid="toggle-collaboration" onClick={() => setOpen(current => !current)}>
            Settings
          </button>
          {open && (
            <PlatformHarness
              api={api}
              issueHomeDraft={{
                value,
                projectId: project.id,
                onSelectProject: vi.fn(),
                getRevision: () => revision.current,
                onChange: next => {
                  revision.current += 1
                  setValue(next)
                },
              }}
              renderPersonalHome={({ createIssue }) => createIssue}
              renderIssueComposer={props => (
                <>
                  <input
                    data-testid="host-home-draft"
                    value={props.value}
                    onChange={event => props.onChange(event.target.value)}
                  />
                  <button
                    data-testid="host-home-submit"
                    onClick={() => void props.onSubmit(props.value)}
                  >
                    Record
                  </button>
                </>
              )}
            />
          )}
        </>
      )
    }
    await render(<Host />)
    await click(byTestId('host-home-submit'))
    expect(api.issues.create).toHaveBeenCalledOnce()
    await click(byTestId('toggle-collaboration'))
    await click(byTestId('toggle-collaboration'))
    await change(byTestId('host-home-draft') as HTMLInputElement, 'New unfinished draft')
    await act(async () =>
      pending.resolve({
        id: 'created',
        title: 'Original submission',
        status: 'inbox',
        version: 1,
      } as CollaborationIssue)
    )
    expect((byTestId('host-home-draft') as HTMLInputElement).value).toBe('New unfinished draft')
  })

  it('restores the host-owned home draft after the collaboration page unmounts', async () => {
    const second = {
      ...project,
      id: 'draft-second',
      name: 'Second draft project',
    }
    const { api } = createApi({ initialProjects: [project, second] })
    function Host() {
      const [open, setOpen] = useState(true)
      const [value, setValue] = useState('')
      const revision = useRef(0)
      const onChange = (next: string) => {
        revision.current += 1
        setValue(next)
      }
      const [projectId, onSelectProject] = useState<string | null>(null)
      return (
        <>
          <button data-testid="toggle-collaboration" onClick={() => setOpen(current => !current)}>
            Settings
          </button>
          {open ? (
            <PlatformHarness
              api={api}
              issueHomeDraft={{
                value,
                onChange,
                projectId,
                onSelectProject,
                getRevision: () => revision.current,
              }}
              renderPersonalHome={({ createIssue }) => createIssue}
              renderIssueComposer={props => (
                <>
                  <select
                    data-testid="host-home-project"
                    value={props.projectId}
                    onChange={event => props.onSelectProject(event.target.value)}
                  >
                    {props.projects.map(item => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                  <input
                    data-testid="host-home-draft"
                    value={props.value}
                    onChange={event => props.onChange(event.target.value)}
                  />
                </>
              )}
            />
          ) : (
            <p>Settings</p>
          )}
        </>
      )
    }
    await render(<Host />)
    await change(byTestId('host-home-project') as HTMLSelectElement, second.id)
    await change(byTestId('host-home-draft') as HTMLInputElement, 'Keep the unfinished issue')
    await click(byTestId('toggle-collaboration'))
    expect(container.querySelector('[data-testid="host-home-draft"]')).toBeNull()
    await click(byTestId('toggle-collaboration'))
    expect((byTestId('host-home-project') as HTMLSelectElement).value).toBe(second.id)
    expect((byTestId('host-home-draft') as HTMLInputElement).value).toBe(
      'Keep the unfinished issue'
    )
  })

  it('keeps the Issue drawer open when the same board card is clicked during dismissal', async () => {
    const { api } = createApi()
    await renderPlatform(api, {
      start: {
        platformView: 'spaces',
        projectId: project.id,
        projectView: 'board',
        issueId: issue.id,
      },
    })
    expect(byTestId('collaboration-issue-detail')).not.toBeNull()

    const exit = Promise.withResolvers<void>()
    const animation = { playState: 'running', finished: exit.promise }
    Element.prototype.getAnimations = vi.fn(() => [animation] as unknown as Animation[])

    await click(byTestId('cloud-todo-detail-close'))
    expect(byTestId('issue-conversation-drawers').getAttribute('data-dismissing')).toBe('true')

    await click(byTestId(`cloud-todo-card-${issue.id}`))
    expect(byTestId('issue-conversation-drawers').getAttribute('data-dismissing')).toBe('false')

    await act(async () => {
      animation.playState = 'finished'
      exit.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-testid="collaboration-issue-detail"]')).not.toBeNull()
  })
})
