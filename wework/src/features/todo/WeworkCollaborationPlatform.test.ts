import { subscribeBusinessEvents } from '@/telemetry/businessEvents'
import { telemetryFeatureForLocation } from '@/telemetry/routes'
import type { PersonalIssuesApi } from '@/api/personalIssues'
import {
  createCollaborationVisit,
  observePersonalIssues,
  observeTaskSharing,
  observeWorkspace,
} from './collaborationTelemetry'
import { initialLocation } from './weworkCollaborationRuntime'
import { RunnerSelectionHost } from '@wegent/collaboration'
import { createScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { DEFAULT_WORK_ITEM_PROJECT_ID, type DeliveryApi } from '@/api/deliveries'
import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import { ApiError } from '@/api/http'
import { createLocalProjectChatAgentApi } from '@/api/local/localDelivery'
import { createLocalDeliveryApi, projectRecords } from './WeworkCollaborationPlatform.testFixtures'
import { createPersonalHomeTaskDraftStore } from './personalHomeTaskDrafts'
import { createWorkingMethodsRefresh } from './workingMethodsRefresh'
import { createWeworkProjectSession, type ProjectSessionInput } from './weworkProjectSession'
import {
  CloudConnectionContext,
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'
import { clearRuntimeConversationCacheForTests } from '@/features/workbench/runtimeConversationCache'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import type {
  LocalProjectSpaceApi,
  ProjectSpaceDetailServices,
} from '@/features/workbench/workbenchServices'
import i18n from '@/i18n'
import type { RuntimeTaskAddress, RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/api'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  cloudRunnerModels,
  runnerModelKey,
  runnerModelIdentity,
  createSharedWorkspaceHttpApi,
  mapCollaborationOwnedAgentDto,
  type CollaborationApp,
  type CollaborationPlatformLocation,
  type SharedWorkspaceApi,
} from '@wegent/collaboration'
import {
  createElement,
  useCallback,
  useMemo,
  useSyncExternalStore,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TodoEditor } from './TodoEditor'
import {
  createLocalWorkspaceApi,
  createWeworkPlatformApi,
  toWeworkIssueTaskBinding,
  WeworkCollaborationPlatform,
  WeworkSharedProject,
} from './WeworkCollaborationPlatform'
import { resolveDeviceResourceSettingsOptions } from './deviceResourceSettings'
import {
  projectSpaceForRuntimeTask,
  publishProjectSpaceTaskBindingChanged,
  publishProjectSpaceTaskContextChanged,
  rememberProjectSpaceTaskBinding,
} from './projectSpaceSelection'

type BoardIssueCardRenderer = NonNullable<
  ComponentProps<typeof CollaborationApp>['renderBoardIssueCard']
>

const renderedProjectApis = vi.hoisted(() => new Map<string, SharedWorkspaceApi>())
const renderedProjectControls = vi.hoisted(
  () =>
    new Map<
      string,
      {
        onCreateTask?: (project: unknown, issue: unknown) => Promise<void> | void
        onProjectChange?: (project: unknown) => void
        renderIssueDetail?: (context: unknown) => unknown
        renderBoardIssueCard?: BoardIssueCardRenderer
        navigate?: (next: {
          projectId: string | null
          issueId: string | null
          view: string
        }) => void
      }
    >()
)

vi.mock('@wegent/collaboration', async importOriginal => {
  const actual = await importOriginal<typeof import('@wegent/collaboration')>()
  return {
    ...actual,
    CollaborationApp: ({
      api,
      host,
      initialProject,
      onCreateTask,
      onProjectChange,
      refreshProjectRequestKey = 0,
      renderIssueDetail,
      renderBoardIssueCard,
    }: {
      api: SharedWorkspaceApi
      host: {
        location: { projectId: string | null }
        navigate?(next: { projectId: string | null; issueId: string | null; view: string }): void
        manageResource?(kind: 'agents' | 'environments', resourceId?: string): void
      }
      initialProject?: { id: string }
      onCreateTask?: (project: unknown, issue: unknown) => Promise<void> | void
      onProjectChange?: (project: unknown) => void
      refreshProjectRequestKey?: number
      renderIssueDetail?: (context: unknown) => unknown
      renderBoardIssueCard?: BoardIssueCardRenderer
    }) => {
      if (host.location.projectId) renderedProjectApis.set(host.location.projectId, api)
      if (initialProject) {
        renderedProjectControls.set(String(initialProject.id), {
          onCreateTask,
          onProjectChange,
          renderIssueDetail,
          renderBoardIssueCard,
          navigate: host.navigate,
        })
      }
      const renderCount = useRef(0)
      const [resourceNames, setResourceNames] = useState('')
      const [automationNames, setAutomationNames] = useState('')
      renderCount.current += 1
      const snapshotSource = useMemo(
        () =>
          createAsyncResource(String(host.location.projectId), async () => {
            const snapshot = await api.issues.getBoardSnapshot!(host.location.projectId!)
            return snapshot.items.map(item => item.status).join(',')
          }),
        [api.issues, host.location.projectId]
      )
      const snapshotState = useSyncExternalStore(
        useCallback(
          notify =>
            host.location.projectId && api.issues.getBoardSnapshot
              ? snapshotSource.subscribe(notify, refreshProjectRequestKey)
              : subscribeIdleResource(),
          [snapshotSource, refreshProjectRequestKey, host.location.projectId, api.issues]
        ),
        snapshotSource.getSnapshot
      )
      const snapshotStatuses = snapshotState.data ?? ''
      const loadSnapshot = () => void snapshotSource.reload()
      const projectsSource = useMemo(
        () =>
          createAsyncResource('projects', async () =>
            (await api.projects.list()).map(project => String(project.id)).join(',')
          ),
        [api]
      )
      const projectsState = useSyncExternalStore(
        typeof api.projects.list === 'function' ? projectsSource.subscribe : subscribeIdleResource,
        projectsSource.getSnapshot
      )
      const projectIds = projectsState.status === 'error' ? 'error' : (projectsState.data ?? '')
      const createAgent = () => {
        const projectId = host.location.projectId
        if (!projectId) return
        void api.agents
          .create(projectId, {
            name: 'Review Agent',
            runtime: 'codex',
            model: 'gpt-5.6-sol',
            systemPrompt: 'Review carefully.',
          })
          .catch(() => undefined)
      }
      const loadResources = () => {
        void api.resources
          ?.list()
          .then(resources => setResourceNames(resources.agents.map(agent => agent.name).join(',')))
          .catch(() => setResourceNames('error'))
      }
      const loadAutomations = () => {
        const projectId = host.location.projectId
        if (!projectId || !api.automations) {
          setAutomationNames('unavailable')
          return
        }
        void api.automations
          .list(projectId)
          .then(automations => setAutomationNames(automations.map(rule => rule.name).join(',')))
          .catch(() => setAutomationNames('error'))
      }
      return createElement(
        'div',
        {
          'data-testid': `collaboration-app-refresh-probe-${host.location.projectId}`,
          'data-refresh-key': refreshProjectRequestKey,
          'data-render-count': renderCount.current,
          'data-project-ids': projectIds,
          'data-snapshot-statuses': snapshotStatuses,
        },
        createElement(
          'button',
          {
            'data-testid': `collaboration-app-snapshot-reload-${host.location.projectId}`,
            onClick: loadSnapshot,
            type: 'button',
          },
          'Reload snapshot'
        ),
        createElement(
          'button',
          {
            'data-testid': `collaboration-app-create-agent-${host.location.projectId}`,
            onClick: createAgent,
            type: 'button',
          },
          'Create Agent'
        ),
        createElement(
          'button',
          {
            'data-testid': `collaboration-app-load-resources-${host.location.projectId}`,
            onClick: loadResources,
            type: 'button',
          },
          'Load resources'
        ),
        createElement(
          'span',
          {
            'data-testid': `collaboration-app-resource-names-${host.location.projectId}`,
          },
          resourceNames
        ),
        createElement(
          'button',
          {
            'data-testid': `collaboration-app-load-automations-${host.location.projectId}`,
            onClick: loadAutomations,
            type: 'button',
          },
          'Load automations'
        ),
        createElement(
          'span',
          {
            'data-testid': `collaboration-app-automation-names-${host.location.projectId}`,
          },
          automationNames
        ),
        createElement(
          'button',
          {
            'data-testid': `collaboration-app-manage-environments-${host.location.projectId}`,
            onClick: () => host.manageResource?.('environments'),
            type: 'button',
          },
          'Manage environments'
        )
      )
    },
    CollaborationPlatformApp: ({
      host,
      navigationApis,
      refreshKey,
      renderProject,
    }: {
      host: {
        accountScope: string
        location: CollaborationPlatformLocation
        capabilities: {
          workspaceLocations?: readonly ('local' | 'cloud')[]
        }
        navigate(next: CollaborationPlatformLocation): void
      }
      navigationApis?: SharedWorkspaceApi[]
      refreshKey?: string
      renderProject?(props: {
        project: Record<string, unknown>
        workspace: Record<string, unknown>
      }): ReactNode
    }) => {
      const [showLocalProject, setShowLocalProject] = useState(false)
      return createElement(
        'div',
        {
          'data-testid': 'collaboration-platform-root',
          'data-account-scope': host.accountScope,
          'data-navigation-source-count': navigationApis?.length ?? 0,
          'data-refresh-key': refreshKey ?? '',
          'data-workspace-locations': host.capabilities.workspaceLocations?.join(',') ?? '',
          'data-issue-id': host.location.issueId ?? '',
          'data-project-view': host.location.projectView,
          'data-project-settings-section': host.location.projectSettingsSection ?? '',
        },
        createElement(
          'span',
          {
            'data-testid': 'collaboration-platform-location',
            'data-workspace-id': host.location.workspaceId ?? '',
          },
          host.location.rootView ?? host.location.projectId ?? 'workspace'
        ),
        createElement(
          'button',
          {
            'data-testid': 'collaboration-platform-open-local-workspace',
            onClick: () =>
              host.navigate({
                platformView: 'spaces',
                workspaceId: 'wework-local-workspace',
                workspaceView: 'home',
                projectId: null,
                projectView: 'board',
                issueId: null,
              }),
            type: 'button',
          },
          'Open workspace'
        ),
        createElement(
          'button',
          {
            'data-testid': 'collaboration-platform-render-local-project',
            onClick: () => setShowLocalProject(true),
            type: 'button',
          },
          'Render local project'
        ),
        ...(['agents', 'teams', 'devices'] as const).map(destination =>
          createElement(
            'button',
            {
              'data-testid': `collaboration-platform-open-${destination}`,
              key: destination,
              onClick: () =>
                host.navigate({
                  platformView: 'spaces',
                  rootView: destination,
                  workspaceId: null,
                  workspaceView: 'home',
                  projectId: null,
                  projectView: 'board',
                  issueId: null,
                }),
              type: 'button',
            },
            destination
          )
        ),
        ...['project-a', 'project-b', 'project-missing'].map(projectId =>
          createElement(
            'button',
            {
              'data-testid': `collaboration-platform-open-${projectId}`,
              key: projectId,
              onClick: () =>
                host.navigate({
                  platformView: 'project',
                  workspaceId: 'cloud-workspace',
                  workspaceView: 'projects',
                  projectId,
                  projectView: 'board',
                  issueId: null,
                }),
              type: 'button',
            },
            projectId
          )
        ),
        createElement(
          'button',
          {
            'data-testid': 'collaboration-platform-open-issue',
            onClick: () => host.navigate({ ...host.location, issueId: 'issue-1' }),
            type: 'button',
          },
          'Open issue'
        ),
        createElement(
          'button',
          {
            'data-testid': 'collaboration-platform-manage-project',
            onClick: () =>
              host.navigate({
                ...host.location,
                projectView: 'manage',
                projectSettingsSection: 'environments',
              }),
            type: 'button',
          },
          'Manage project'
        ),
        showLocalProject
          ? renderProject?.({
              project: {
                id: 'local-project',
                name: 'Local project',
                project_store: 'local',
                workspace_id: 'wework-local-workspace',
              },
              workspace: {
                id: 'wework-local-workspace',
                location: 'local',
                name: 'Local workspace',
              },
            })
          : null
      )
    },
  }
})

afterEach(() => {
  vi.useRealTimers()
  clearRuntimeConversationCacheForTests()
  renderedProjectControls.clear()
  renderedProjectApis.clear()
  localStorage.clear()
})

function createLocalDetailServices() {
  return {
    deviceApi: {
      listDevices: vi.fn().mockResolvedValue([
        {
          id: 7,
          device_id: 'local-device',
          name: 'Local device',
          device_type: 'local',
          status: 'online',
          capabilities: ['runtime-work', 'device-commands'],
        },
      ]),
    },
  } as unknown as ProjectSpaceDetailServices
}

function runtimeTask(overrides: Partial<RuntimeTaskSummary> = {}): RuntimeTaskSummary {
  return {
    taskId: 'runtime-task',
    workspacePath: '/tmp/project',
    title: 'Runtime task',
    runtime: 'codex',
    ...overrides,
  }
}

function runtimeWork(
  tasks: RuntimeTaskSummary[],
  deviceId = 'local-device'
): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { id: 1, key: 'project', name: 'Project' },
        deviceWorkspaces: [
          {
            deviceId,
            workspacePath: '/tmp/project',
            available: true,
            tasks,
          },
        ],
      },
    ],
    chats: [],
    totalTasks: tasks.length,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

function createHomeDraft() {
  return {
    draftStore: createScopedDraftStore(),
    setInputForScope: vi.fn(),
    personalHomeTaskDraftStore: createPersonalHomeTaskDraftStore(),
  }
}

describe('Wework collaboration workspace API', () => {
  it('counts only visible Issue visits across deep-link hydration and keeps resource IDs local', () => {
    expect(telemetryFeatureForLocation('/todo', '')).toBe('collaboration')
    expect(
      telemetryFeatureForLocation('/todo', '?projectId=' + DEFAULT_WORK_ITEM_PROJECT_ID)
    ).not.toBe('collaboration')
    const events: unknown[] = []
    const unsubscribe = subscribeBusinessEvents(event => events.push(event))
    try {
      const visit = createCollaborationVisit()
      const issue = { ...initialLocation, projectId: 'private', issueId: 'first' }
      visit(issue, { workspaceActive: false })
      expect(events).toEqual([])
      visit(issue, {})
      visit({ ...issue, workspaceId: 'resolved' }, {})
      visit({ ...issue, issueId: 'second' }, {})
      expect(events).toEqual(
        Array(2).fill({
          name: 'collaboration_view_opened',
          properties: { source: 'local', view: 'issue' },
        })
      )
    } finally {
      unsubscribe()
    }
  })

  it('separates task share destinations without collecting content or identities', async () => {
    const events: unknown[] = []
    const unsubscribe = subscribeBusinessEvents(event => events.push(event))
    const api = observeTaskSharing({
      comment: async () => ({ id: 'comment' }),
      addCollaborator: vi.fn().mockResolvedValue({}),
      createShared: async () => ({
        id: 'private',
        title: 'private',
        project_id: null,
        restricted: false,
      }),
    } as unknown as PersonalIssuesApi)
    try {
      for (const [projectId, participants, action] of [
        [undefined, [], 'task_share_private'],
        [undefined, [2], 'task_share_invited'],
        ['project', [2], 'task_share_project'],
      ] as const) {
        await api.createShared(
          'request',
          { device_id: 'device', task_id: 'task', title: 'private' },
          {
            title: 'title',
            description: 'private',
            participants: [...participants],
            assignee_id: null,
            archived: false,
            status: 'pending',
            priority: 'medium',
            due_at: null,
          },
          [],
          projectId
        )
        await Promise.resolve()
        expect(events.splice(0)).toEqual(
          ['requested', 'succeeded'].map(stage => ({
            name: 'collaboration_action',
            properties: { source: 'cloud', action, stage },
          }))
        )
      }
      // The same dialog remains open on the new issue after a non-project share.
      await api.comment('private', 'private')
      await api.addCollaborator('private', 2)
      await Promise.resolve()
      expect(events).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it('distinguishes confirmed assignments, unverified shares and refused shares', async () => {
    const events: unknown[] = []
    const unsubscribe = subscribeBusinessEvents(event => {
      if (event.name === 'collaboration_funnel') events.push(event.properties)
    })
    const input = {
      title: 'private',
      description: 'private',
      participants: [] as number[],
      assignee_id: 1,
      archived: false,
      status: 'pending',
      priority: 'medium',
      due_at: null,
    } as const
    const source = { device_id: 'device', task_id: 'task', title: 'private' }
    const createShared = vi.fn().mockResolvedValue({
      id: 'private',
      title: 'private',
      project_id: null,
      restricted: false,
    })
    const api = observeTaskSharing({ createShared } as unknown as PersonalIssuesApi, 1)
    try {
      await api.createShared('key', source, input, [], 'project')
      await api.createShared(
        'key',
        source,
        {
          ...input,
          resource_participants: [{ kind: 'agent', id: 2 }],
        },
        []
      )
      const shared = { ...input, participants: [2] }
      await api.createShared('key', undefined, shared, [])
      await Promise.resolve()
      expect(events).toEqual([])
      await api.createShared('key', source, shared, [])
      createShared.mockRejectedValueOnce(new Error('private failure'))
      await expect(api.createShared('key', source, shared, [])).rejects.toThrow('private failure')
      const original = { id: 'issue', version: 2, assignee_user_id: 1, status: 'pending' }
      const stale = deferred<typeof original>()
      const saved = Promise.resolve({ id: 'issue', assignee_id: 2, status: 'pending' })
      const personal = observePersonalIssues(
        {
          issueDetail: () => stale.promise,
          updateDetail: async () => ({ detail: { ...original, version: 3 } }),
          updateWithParticipants: () => saved,
          create: async () => ({
            creator_id: 1,
            assignee_id: 1,
            people: { 1: 'Owner', 2: 'A', 3: 'B', 5: 'C' },
            metadata: { participants: [2, 3, 5], direct_participants: [5, 2, 3] },
          }),
        } as unknown as PersonalIssuesApi,
        1
      )
      // A detail read started before a save can resolve after the saved revision.
      const pendingRead = personal.issueDetail('issue')
      await personal.updateDetail('issue', { version: 2, title: 'edited' })
      stale.resolve(original)
      await pendingRead
      const update = personal.updateWithParticipants('issue', {
        ...shared,
        assignee_id: 2,
        version: 3,
      })
      expect(update).toBe(saved)
      await update
      await personal.create({ ...input, participants: [3, 5, 2] })
      await Promise.resolve()
      expect(events).toEqual(
        [
          'handoff_requested',
          'handoff_unconfirmed',
          'handoff_requested',
          'handoff_failed',
          'handoff_requested',
          'handoff_succeeded',
          'handoff_requested',
          'handoff_succeeded',
        ].map(step => ({ source: 'cloud', step }))
      )
    } finally {
      unsubscribe()
    }
  })

  it('separates successful handoffs from status changes on an incoming issue', async () => {
    const events: unknown[] = []
    const unsubscribe = subscribeBusinessEvents(event => {
      if (event.name === 'collaboration_funnel') events.push(event.properties)
    })
    const change = {
      by_user_id: 2,
      trigger: 'user_update',
      from_status: 'pending',
      to_status: 'completed',
    }
    const issue = {
      created_by_user_id: 1,
      status: 'completed',
      status_history: [change],
      assignee_user_id: 2,
    }
    const api = {
      projects: {},
      issues: { assign: async () => issue, update: async () => issue },
    } as unknown as SharedWorkspaceApi
    try {
      const sender = observeWorkspace(api, 'cloud', 1)
      const recipient = observeWorkspace(api, 'cloud', 2)
      const assign = { version: 1, assigneeType: 'user', assigneeId: '2' } as const
      await sender.issues.assign('project', 'issue', assign)
      await sender.issues.assign('project', 'issue', { ...assign, assigneeId: '3' })
      await recipient.issues.assign('project', 'issue', assign)
      await sender.issues.update('issue', { version: 2, status: 'completed' })
      await recipient.issues.update('issue', { version: 2, status: 'completed' })
      // A conflict retry can re-read a completion made in another window by the same user.
      const detail = { ...issue, id: 'personal', version: 3 }
      const personal = observePersonalIssues(
        {
          issueDetail: async () => detail,
          updateDetail: async () => ({ detail: { ...detail, version: 4 } }),
        } as unknown as PersonalIssuesApi,
        2
      )
      await personal.issueDetail('personal')
      await personal.updateDetail('personal', { version: 3, status: 'completed' })
      await Promise.resolve()
      expect(events).toEqual(
        [
          'handoff_requested',
          'handoff_succeeded',
          'handoff_requested',
          'handoff_unconfirmed',
          'peer_completed',
        ].map(step => ({
          source: 'cloud',
          step,
        }))
      )
    } finally {
      unsubscribe()
    }
  })

  it('keeps the rejected comment promise and reports no comment text or error details', async () => {
    const events: unknown[] = []
    const unsubscribe = subscribeBusinessEvents(event => events.push(event))
    try {
      const failure = new Error('private failure')
      const pending = Promise.reject(failure)
      const api = observeWorkspace(
        {
          projects: {},
          comments: { create: () => pending },
        } as unknown as SharedWorkspaceApi,
        'cloud'
      )
      const result = api.comments.create('private-id', 'private text')
      expect(result).toBe(pending)
      await expect(result).rejects.toBe(failure)
      expect(events).toEqual(
        ['requested', 'failed'].map(stage => ({
          name: 'collaboration_action',
          properties: { source: 'cloud', action: 'issue_comment', stage },
        }))
      )
    } finally {
      unsubscribe()
    }
  })

  it('opens the linked group execution with Issue scope when its device alias is unavailable', async () => {
    const project = { id: 'project', project_store: 'backend' } as ProjectSessionInput['project']
    const address = { deviceId: 'runtime-alias', taskId: 'group-member-task' }
    const issue = { id: 'issue' } as Parameters<
      ReturnType<typeof createWeworkProjectSession>['openBoundConversation']
    >[0]
    const deviceIdentity = vi.fn().mockRejectedValue(new Error('executor-not-found:runtime-alias'))
    const executionContext = { threadId: 'bound-thread', workspacePath: '/tmp/issue-worktree' }
    const bindings = [
      {
        ...address,
        id: 'binding',
        projectId: project.id,
        taskUserId: 52,
        dispatchId: 'group-dispatch',
        humanAssignmentId: null,
        executionContext,
      },
    ]
    const session = createWeworkProjectSession({ project, userId: 52 })
    const release = session.subscribe(vi.fn(), {
      project,
      api: {
        taskBindings: { list: async () => bindings },
      } as unknown as ProjectSessionInput['api'],
      projectChatClient: undefined,
      standInApi: { deviceIdentity } as ProjectSessionInput['standInApi'],
      runtimeAvailable: true,
      personalIssue: undefined,
      focusedItemId: issue.id,
      runtimeWork: runtimeWork(
        [runtimeTask({ taskId: address.taskId, threadId: 'catalog-thread' })],
        address.deviceId
      ),
      runtimeTaskLifecycle: undefined,
      detailExpanded: true,
      locationIssueId: issue.id,
      navigateIssue: vi.fn(),
      onOpenRuntimeTask: undefined,
      t: key => key,
    })

    try {
      await session.openBoundConversation(issue, address)

      expect(session.getSnapshot().taskComposer?.address).toMatchObject({
        ...address,
        ...executionContext,
        projectSession: { projectId: project.id, issueId: issue.id },
      })
      expect(deviceIdentity).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('keeps the cloud project choice available before cloud login', () => {
    render(
      createElement(WeworkCollaborationPlatform, {
        homeDraft: createHomeDraft(),
        user: {
          id: 1,
          user_name: 'admin',
          email: 'admin@example.com',
        } as never,
        localProjects: [],
        services: {
          projectSpaceApis: {
            local: createLocalDeliveryApi(),
          },
        } as never,
      })
    )

    expect(screen.getByTestId('collaboration-platform-root')).toHaveAttribute(
      'data-workspace-locations',
      'local,cloud'
    )
  })

  it.each([
    ['https://first.example/api', null, 'https://first.example/api:local:7'],
    ['https://first.example/api', 42, 'https://first.example/api:account:42'],
    ['https://first.example/api', 43, 'https://first.example/api:account:43'],
    ['https://second.example/api', 42, 'https://second.example/api:account:42'],
  ] as const)(
    'publishes the account scope for backend %s and cloud owner %s',
    async (backend, ownerId, scope) => {
      const cloudConnection: CloudConnectionContextValue = {
        ...DISCONNECTED_STATE,
        status: ownerId ? 'connected' : 'disconnected',
        apiBaseUrl: backend,
        token: ownerId ? 'synthetic-cloud-token' : null,
        user: ownerId ? { id: ownerId, user_name: 'cloud-owner', email: '' } : null,
        isConnected: Boolean(ownerId),
        serviceKey: scope,
        connectWithAuthorization: vi.fn(),
        refreshUser: vi.fn(),
        disconnect: vi.fn(),
      }
      await act(async () => {
        render(
          createElement(
            CloudConnectionContext.Provider,
            { value: cloudConnection },
            createElement(WeworkCollaborationPlatform, {
              homeDraft: createHomeDraft(),
              user: { id: 7, user_name: 'local-owner', email: '' } as never,
              localProjects: [],
              services: { projectSpaceApis: { local: createLocalDeliveryApi() } } as never,
            })
          )
        )
      })

      expect(screen.getByTestId('collaboration-platform-root')).toHaveAttribute(
        'data-account-scope',
        scope
      )
    }
  )

  it('keeps local project data and Agent configuration independent of cloud resources', async () => {
    const createLocalAgent = vi.fn(async (_projectId: string, input: Record<string, unknown>) => ({
      id: 'LA-1',
      projectId: 'local-project',
      status: 'active',
      version: 1,
      ...input,
    }))
    const localDetailServices = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: vi.fn(async () => []),
        listAvailableRuntimes: vi.fn().mockResolvedValue(['codex']),
        listEnvironments: vi.fn().mockResolvedValue([{ runtimes: ['codex'] }]),
        ensureDefault: vi.fn(async (_projectId: string, input: Record<string, unknown>) => ({
          id: 'LA-default',
          projectId: 'default-work-items',
          status: 'active',
          version: 1,
          ...input,
        })),
        create: createLocalAgent,
        update: vi.fn(),
      },
    } as unknown as ProjectSpaceDetailServices
    const listCloudResources = vi.fn(async () => ({
      agents: [
        {
          name: 'Review Agent',
          status: 'available',
          team_id: 91,
        },
      ],
      execution_environments: [],
    }))
    const listCloudAutomations = vi.fn().mockRejectedValue(new Error('Cloud project not found'))
    const localDeliveryApi = createLocalDeliveryApi()
    const issue = { id: 'LOCAL-1', cloud_project_id: 'local-project', title: '执行pwd', version: 1 }
    localDeliveryApi.createLoopItem = vi.fn().mockResolvedValue(issue)
    localDeliveryApi.getLoopItem = vi.fn().mockResolvedValue(issue)
    localDeliveryApi.updateLoopItem = vi.fn().mockResolvedValue({ ...issue, version: 2 })
    localDeliveryApi.archiveLoopItem = vi.fn().mockResolvedValue(undefined)
    const cloudIssues = {
      create: vi.fn().mockRejectedValue(new Error('Request parameter validation failed')),
      get: vi.fn().mockRejectedValue(new Error('Local Issue sent to cloud')),
      update: vi.fn().mockRejectedValue(new Error('Local Issue sent to cloud')),
      archive: vi.fn().mockRejectedValue(new Error('Local Issue sent to cloud')),
    }
    Object.assign(
      localDeliveryApi,
      projectRecords({
        items: [
          {
            id: 'local-project',
            name: 'Local project',
            project_store: 'local',
            automatic_processing_rules: [
              {
                id: 'local-automation',
                projectId: 'local-project',
                name: 'Local automation',
                enabled: true,
                version: 1,
              },
            ],
          },
        ],
      })
    )
    const getAgent = vi.fn(async () => ({
      teamId: 91,
      botId: 92,
      name: 'review-agent',
      displayName: 'Review Agent',
      namespace: 'default',
      runtime: 'Codex' as const,
      shellName: 'Codex',
      model: { name: 'gpt-5.6-sol', type: 'public' as const, namespace: 'default' },
      systemPrompt: 'Review carefully.',
      skills: [],
      mcpServers: {},
    }))

    render(
      createElement(WeworkCollaborationPlatform, {
        homeDraft: createHomeDraft(),
        user: {
          id: 1,
          user_name: 'admin',
          email: 'admin@example.com',
        } as never,
        localProjects: [],
        services: {
          sharedWorkspaceApi: {
            workspaces: {},
            projects: {},
            agents: { create: vi.fn() },
            resources: { list: listCloudResources },
            automations: { list: listCloudAutomations },
            issues: cloudIssues,
          },
          projectSpaceApis: {
            local: localDeliveryApi,
          },
          projectSpaceDetailServices: {
            local: localDetailServices,
          },
          agentResourceApi: { getAgent },
        } as never,
      })
    )

    await act(async () => {
      screen.getByTestId('collaboration-platform-render-local-project').click()
    })
    await act(async () => {
      screen.getByTestId('collaboration-app-create-agent-local-project').click()
    })

    await waitFor(() => expect(createLocalAgent).toHaveBeenCalledOnce())
    expect(getAgent).not.toHaveBeenCalled()
    expect(createLocalAgent).toHaveBeenCalledWith(
      'local-project',
      expect.objectContaining({
        runtime: 'codex',
        model: 'gpt-5.6-sol',
        systemPrompt: 'Review carefully.',
      })
    )

    await act(async () => {
      screen.getByTestId('collaboration-app-load-resources-local-project').click()
    })
    await waitFor(() =>
      expect(
        screen.getByTestId('collaboration-app-resource-names-local-project')
      ).toHaveTextContent('当前设备智能体')
    )
    expect(listCloudResources).not.toHaveBeenCalled()

    await act(async () => {
      screen.getByTestId('collaboration-app-load-automations-local-project').click()
    })
    await waitFor(() =>
      expect(
        screen.getByTestId('collaboration-app-automation-names-local-project')
      ).toHaveTextContent('Local automation')
    )
    expect(listCloudAutomations).not.toHaveBeenCalled()

    const projectApi = renderedProjectApis.get('local-project')!
    await expect(
      projectApi.issues.create('local-project', { title: '执行pwd' })
    ).resolves.toMatchObject(issue)
    await expect(projectApi.issues.get('LOCAL-1')).resolves.toMatchObject(issue)
    await projectApi.issues.update('LOCAL-1', { version: 1, title: '执行ls' })
    await projectApi.issues.archive('LOCAL-1')
    expect(localDeliveryApi.createLoopItem).toHaveBeenCalledWith('local-project', {
      title: '执行pwd',
    })
    expect(localDeliveryApi.getLoopItem).toHaveBeenCalledWith('LOCAL-1')
    expect(localDeliveryApi.updateLoopItem).toHaveBeenCalledWith('LOCAL-1', {
      version: 1,
      title: '执行ls',
    })
    expect(localDeliveryApi.archiveLoopItem).toHaveBeenCalledWith('LOCAL-1')
    for (const request of Object.values(cloudIssues)) expect(request).not.toHaveBeenCalled()
  })

  it('does not restore a stale controlled project while workspace navigation propagates', async () => {
    const getProject = vi.fn().mockResolvedValue({
      id: 'active-project',
      name: 'Active project',
      workspace_id: 'cloud-workspace',
      project_store: 'backend',
    })
    const onActiveProjectChange = vi.fn()

    render(
      createElement(WeworkCollaborationPlatform, {
        homeDraft: createHomeDraft(),
        user: {
          id: 1,
          user_name: 'admin',
          email: 'admin@example.com',
        } as never,
        localProjects: [],
        services: {
          sharedWorkspaceApi: {
            projects: {
              get: getProject,
            },
          },
        } as never,
        activeProjectRef: {
          projectStore: 'backend',
          projectId: 'active-project',
        },
        onActiveProjectChange,
      })
    )

    await screen.findByText('active-project')
    await act(async () => {
      screen.getByTestId('collaboration-platform-open-local-workspace').click()
    })

    expect(onActiveProjectChange).toHaveBeenCalledWith(
      null,
      '/todo?workspaceId=wework-local-workspace'
    )
    expect(getProject).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('collaboration-platform-location')).toHaveTextContent('workspace')
    fireEvent.click(screen.getByTestId('collaboration-platform-open-agents'))
    expect(onActiveProjectChange).toHaveBeenLastCalledWith(null, '/todo?rootView=agents')
  })

  it.each([
    [403, undefined, true],
    [404, undefined, true],
    [403, 'invited-issue', false],
    [500, undefined, false],
  ] as const)(
    'handles a restored board returning %s with focus %s',
    async (status, focusedItemId, reset) => {
      const onActiveProjectChange = vi.fn()
      const get = vi.fn().mockRejectedValue(new ApiError('Project lookup failed', status))
      render(
        createElement(WeworkCollaborationPlatform, {
          homeDraft: createHomeDraft(),
          user: { id: 2, user_name: 'member', email: 'member@example.org' } as never,
          localProjects: [],
          services: { sharedWorkspaceApi: { projects: { get } } } as never,
          activeProjectRef: { projectStore: 'backend', projectId: 'previous-project' },
          focusedItemId,
          onActiveProjectChange,
        })
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(get).toHaveBeenCalledWith('previous-project')
      if (reset) {
        expect(onActiveProjectChange).toHaveBeenCalledWith(null, '/todo')
        expect(screen.getByTestId('collaboration-platform-location')).not.toHaveTextContent(
          'previous-project'
        )
      } else {
        expect(onActiveProjectChange).not.toHaveBeenCalled()
        expect(screen.getByTestId('collaboration-platform-location')).toHaveTextContent(
          'previous-project'
        )
      }
    }
  )

  it('resumes controlled project synchronization after navigation loading fails', async () => {
    const getProject = vi.fn(async (projectId: string) => {
      if (projectId === 'project-missing') throw new Error('Project was not found')
      return {
        id: projectId,
        name: projectId,
        workspace_id: 'cloud-workspace',
        project_store: 'backend',
      }
    })

    render(
      createElement(WeworkCollaborationPlatform, {
        homeDraft: createHomeDraft(),
        user: {
          id: 1,
          user_name: 'admin',
          email: 'admin@example.com',
        } as never,
        localProjects: [],
        services: {
          sharedWorkspaceApi: {
            projects: {
              get: getProject,
            },
          },
        } as never,
        activeProjectRef: {
          projectStore: 'backend',
          projectId: 'active-project',
        },
        onActiveProjectChange: vi.fn(),
      })
    )

    await screen.findByText('active-project')
    await act(async () => {
      screen.getByTestId('collaboration-platform-open-project-missing').click()
    })

    await waitFor(() => {
      expect(screen.getByTestId('collaboration-platform-location')).toHaveTextContent(
        'active-project'
      )
    })
    expect(getProject).toHaveBeenCalledWith('project-missing')
    // The route already names the project the failed navigation fell back to,
    // so recovering it costs no second lookup of that project.
    expect(getProject).toHaveBeenCalledTimes(2)
  })

  it('ignores stale project navigation completions', async () => {
    const projectA = deferred<{
      id: string
      name: string
      workspace_id: string
      project_store: string
    }>()
    const projectB = deferred<{
      id: string
      name: string
      workspace_id: string
      project_store: string
    }>()
    const getProject = vi.fn((projectId: string) => {
      if (projectId === 'project-a') return projectA.promise
      if (projectId === 'project-b') return projectB.promise
      return Promise.resolve({
        id: projectId,
        name: projectId,
        workspace_id: 'cloud-workspace',
        project_store: 'backend',
      })
    })
    const onActiveProjectChange = vi.fn()

    render(
      createElement(WeworkCollaborationPlatform, {
        homeDraft: createHomeDraft(),
        user: {
          id: 1,
          user_name: 'admin',
          email: 'admin@example.com',
        } as never,
        localProjects: [],
        services: {
          sharedWorkspaceApi: {
            projects: {
              get: getProject,
            },
          },
        } as never,
        activeProjectRef: {
          projectStore: 'backend',
          projectId: 'active-project',
        },
        onActiveProjectChange,
      })
    )

    await screen.findByText('active-project')
    act(() => {
      screen.getByTestId('collaboration-platform-open-project-a').click()
      screen.getByTestId('collaboration-platform-open-project-b').click()
    })
    await act(async () => {
      projectA.resolve({
        id: 'project-a',
        name: 'Project A',
        workspace_id: 'cloud-workspace',
        project_store: 'backend',
      })
    })
    expect(onActiveProjectChange).not.toHaveBeenCalled()

    await act(async () => {
      projectB.resolve({
        id: 'project-b',
        name: 'Project B',
        workspace_id: 'cloud-workspace',
        project_store: 'backend',
      })
    })
    expect(onActiveProjectChange).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'project-b',
        location: 'cloud',
      }),
      '/todo?projectStore=backend&projectId=project-b'
    )
  })

  it('preserves project settings when changing locale without a routed Issue focus', async () => {
    const previousLanguage = i18n.language
    const project = {
      id: 'project-a',
      name: 'Project A',
      workspace_id: 'cloud-workspace',
      project_store: 'backend',
    }
    render(
      createElement(WeworkCollaborationPlatform, {
        homeDraft: createHomeDraft(),
        user: { id: 1, user_name: 'admin', email: 'admin@example.com' } as never,
        localProjects: [],
        services: {
          sharedWorkspaceApi: {
            workspaces: {},
            projects: { get: vi.fn().mockResolvedValue(project) },
          },
          projectSpaceApis: { local: createLocalDeliveryApi() },
        } as never,
        activeProjectRef: { projectStore: 'backend', projectId: project.id },
      })
    )
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => screen.getByTestId('collaboration-platform-manage-project').click())
    expect(screen.getByTestId('collaboration-platform-root')).toHaveAttribute(
      'data-project-view',
      'manage'
    )
    try {
      await act(async () => {
        await i18n.changeLanguage(previousLanguage.startsWith('zh') ? 'en' : 'zh-CN')
      })
      expect(screen.getByTestId('collaboration-platform-root')).toHaveAttribute(
        'data-project-view',
        'manage'
      )
      expect(screen.getByTestId('collaboration-platform-root')).toHaveAttribute(
        'data-project-settings-section',
        'environments'
      )
    } finally {
      await act(async () => {
        await i18n.changeLanguage(previousLanguage)
      })
    }
  })

  it.each([
    { destination: 'an Issue in the same project', projectId: 'project-a' },
    { destination: 'an Issue in another project', projectId: 'project-b' },
    {
      destination: 'another comment in the same Issue',
      projectId: 'project-a',
      initialIssueId: 'notification-issue',
      initialCommentId: 'previous-comment',
    },
    {
      destination: 'a repeated notification for the same comment',
      projectId: 'project-a',
      initialIssueId: 'notification-issue',
      initialCommentId: 'notification-comment',
    },
  ])(
    'does not complete old board navigation after an external focus on $destination',
    async route => {
      const project = {
        id: 'project-a',
        name: 'Project A',
        workspace_id: 'cloud-workspace',
        project_store: 'backend',
      }
      const pendingProject = deferred<typeof project>()
      const getProject = vi
        .fn()
        .mockResolvedValueOnce(project)
        .mockImplementation((projectId: string) =>
          projectId === project.id
            ? pendingProject.promise
            : Promise.resolve({ ...project, id: projectId })
        )
      const onActiveProjectChange = vi.fn()
      const props = {
        homeDraft: createHomeDraft(),
        user: {
          id: 1,
          user_name: 'admin',
          email: 'admin@example.com',
        } as never,
        localProjects: [],
        services: {
          sharedWorkspaceApi: {
            projects: { get: getProject },
          },
        } as never,
        activeProjectRef: {
          projectStore: 'backend' as const,
          projectId: project.id,
        },
        focusedItemId: route.initialIssueId,
        focusedCommentId: route.initialCommentId,
        focusedCommentRequestKey: route.initialCommentId ? 'previous-request' : undefined,
        onActiveProjectChange,
      }
      const view = render(createElement(WeworkCollaborationPlatform, props))
      await waitFor(() => expect(getProject).toHaveBeenCalledTimes(1))

      await act(async () => {
        screen.getByTestId('collaboration-platform-open-project-a').click()
      })
      expect(getProject).toHaveBeenCalledTimes(2)
      expect(onActiveProjectChange).not.toHaveBeenCalled()

      view.rerender(
        createElement(WeworkCollaborationPlatform, {
          homeDraft: createHomeDraft(),
          ...props,
          activeProjectRef: { ...props.activeProjectRef, projectId: route.projectId },
          focusedItemId: 'notification-issue',
          focusedCommentId: 'notification-comment',
          focusedCommentRequestKey: 'notification-request',
        })
      )
      await waitFor(() =>
        expect(screen.getByTestId('collaboration-platform-root')).toHaveAttribute(
          'data-issue-id',
          'notification-issue'
        )
      )
      expect(screen.getByTestId('collaboration-platform-location')).toHaveTextContent(
        route.projectId
      )

      await act(async () => {
        pendingProject.resolve(project)
      })

      expect(onActiveProjectChange).not.toHaveBeenCalled()
      expect(screen.getByTestId('collaboration-platform-root')).toHaveAttribute(
        'data-issue-id',
        'notification-issue'
      )
    }
  )

  it.each([
    'active',
    'activity',
    'archived',
    'foreign',
    'unlinked',
    'ambiguous-alias',
    'local',
    'superseded',
    'superseded-error',
    'dismissed',
  ] as const)(
    'checks %s linked task availability through the shared project drawer',
    async status => {
      const project = {
        id: `availability-${status}`,
        name: 'Availability',
        project_store: status === 'local' ? 'local' : 'backend',
      }
      const issue = { id: 'ISSUE-AVAILABILITY', title: 'Availability', sequence_number: 1 }
      const binding = {
        id: 'binding',
        projectId: project.id,
        issueId: issue.id,
        taskUserId: status === 'local' ? 0 : status === 'foreign' ? 2 : 1,
        deviceId: 'device',
        taskId: 'task',
        taskTitle: 'Personal task',
        backendTaskId: null,
        linkedAt: '2026-10-20T00:00:00Z',
      }
      const lifecycle = new RuntimeTaskLifecycleStore()
      if (status === 'active') {
        lifecycle.syncRuntimeWork(
          runtimeWork(
            [
              runtimeTask({
                taskId: binding.taskId,
                status: 'running',
                running: true,
                interactionStatus: 'waitingForUserInput',
              }),
              runtimeTask({ taskId: 'unrelated-task', status: 'running', running: true }),
            ],
            binding.deviceId
          )
        )
      }
      const pendingRead = deferred<{ success: boolean; code?: string }>()
      const listBindings = vi
        .fn()
        .mockResolvedValue(status === 'unlinked' || status === 'activity' ? [] : [binding])
      const delayed =
        status === 'superseded' || status === 'superseded-error' || status === 'dismissed'
      const laterBinding = { ...binding, id: 'later', taskId: 'later-task' }
      const readTask = vi.fn((_deviceId: string, taskId: string) =>
        delayed && taskId === binding.taskId
          ? pendingRead.promise
          : Promise.resolve(
              status === 'archived' ? { success: false, code: 'task_archived' } : { success: true }
            )
      )
      render(
        createElement(WeworkSharedProject, {
          api: {
            projects: { list: vi.fn().mockResolvedValue([project]) },
            issues: {},
            taskBindings: {
              list:
                status === 'activity'
                  ? listBindings
                  : vi.fn().mockResolvedValue(status === 'unlinked' ? [] : [binding, laterBinding]),
            },
          } as unknown as SharedWorkspaceApi,
          localProjects: [],
          locale: 'zh-CN',
          location: {
            platformView: 'project',
            workspaceId: 'workspace',
            workspaceView: 'projects',
            projectId: project.id,
            projectView: 'board',
            issueId: issue.id,
          },
          project: project as never,
          runtimeTaskLifecycle: lifecycle.getSnapshot(),
          runtimePort: { bindTask: vi.fn(), unbindTask: vi.fn() },
          services: {
            standInApi: {
              readTask,
              deviceIdentity: vi.fn(async (deviceId: string) => ({
                deviceId,
                backendDeviceId: status === 'ambiguous-alias' ? 'app-record-42' : deviceId,
              })),
            },
          } as never,
          setLocation: vi.fn(),
          userId: 1,
          workspace: { id: 'workspace', name: 'Workspace' } as never,
        })
      )
      const detail = () =>
        renderedProjectControls.get(project.id)!.renderIssueDetail!({
          api: { issues: {} },
          issue,
          allIssues: [issue],
          assignments: [],
          taskBindings: status === 'active' ? [binding] : [],
          onChange: vi.fn(),
          onClose: vi.fn(),
          onCreateTask: vi.fn(),
          onDelete: vi.fn(),
        }) as {
          props: {
            conversation: ReactNode
            onClose(): void
            children(close: () => void): { props: ComponentProps<typeof TodoEditor> }
          }
        }
      const editor = detail().props.children(vi.fn())
      expect(editor.props.existingTaskSource?.port.bindTask).toBeTypeOf('function')
      if (status === 'active') {
        expect(editor.props.taskExecutionStates).toEqual({
          [binding.id]: { status: 'running', waitingForUserInput: true },
        })
      }
      if (status === 'activity') {
        expect(editor.props.onOpenRuntimeTask).toBeTypeOf('function')
        await act(async () => {
          editor.props.onOpenRuntimeTask?.({ deviceId: 'device', taskId: 'task' })
        })
        const conversation = detail().props.conversation as {
          props: { initialAddress: RuntimeTaskAddress }
        }
        expect(conversation.props.initialAddress).toMatchObject({
          deviceId: 'device',
          taskId: 'task',
          projectSession: { projectId: project.id, issueId: issue.id },
          issueExecution: { projectId: project.id, issueId: issue.id },
        })
        expect(listBindings).not.toHaveBeenCalled()
        expect(readTask).not.toHaveBeenCalled()
        return
      }
      await act(async () => {
        editor.props.onOpenTaskConversation?.(toWeworkIssueTaskBinding(binding))
      })
      if (delayed) {
        await waitFor(() => expect(readTask).toHaveBeenCalledWith('device', 'task'))
        await act(async () => {
          if (status === 'dismissed') detail().props.onClose()
          else editor.props.onOpenTaskConversation?.(toWeworkIssueTaskBinding(laterBinding))
        })
        const latestConversation = detail().props.conversation
        if (status !== 'dismissed') expect(latestConversation).not.toBeNull()
        await act(async () => {
          pendingRead.resolve(
            status === 'superseded-error'
              ? { success: false, code: 'task_archived' }
              : { success: true }
          )
        })
        expect(detail().props.conversation).toBe(latestConversation)
        expect(screen.queryByTestId('transient-notice')).not.toBeInTheDocument()
        return
      }
      if (status === 'active' || status === 'local') {
        await waitFor(() => expect(detail().props.conversation).not.toBeNull())
        expect(readTask).toHaveBeenCalledWith('device', 'task')
      } else {
        expect(await screen.findByTestId('transient-notice')).toHaveTextContent(
          status === 'archived'
            ? '该任务已归档，请先在归档任务中恢复后再查看。'
            : '无法打开该任务，任务可能已被删除，请刷新后重试。'
        )
        expect(detail().props.conversation).toBeNull()
        if (status !== 'archived') expect(readTask).not.toHaveBeenCalled()
      }
    }
  )

  it.each([false, true])(
    'keeps personal tasks on the current computer and retains the Issue reference (human work: %s)',
    async humanWork => {
      const project = {
        id: 'local-environment-project',
        name: 'Local environment project',
        project_store: 'local',
      }
      render(
        createElement(WeworkSharedProject, {
          api: {
            projects: {
              list: vi.fn().mockResolvedValue([project]),
            },
            issues: {},
          } as unknown as SharedWorkspaceApi,
          localProjects: [],
          locale: 'zh-CN',
          location: {
            platformView: 'project',
            workspaceId: 'wework-local-workspace',
            workspaceView: 'projects',
            projectId: project.id,
            projectView: 'board',
            issueId: 'ISSUE-ENV',
          },
          project: project as never,
          runtimePort: {
            bindTask: vi.fn(),
            unbindTask: vi.fn(),
          },
          services: {} as never,
          setLocation: vi.fn(),
          userId: 1,
          workspace: {
            id: 'wework-local-workspace',
            name: 'Local workspace',
          } as never,
        })
      )
      const updatedProject = {
        ...project,
        execution_environment: {
          workspace_policy: 'project',
          repositories: [],
          setup_steps: [],
          devices: {
            'prepared-device': {
              status: 'ready',
              workspace_path: '/workspace/prepared-project',
            },
          },
        },
      }
      const controls = renderedProjectControls.get(project.id)
      const issue = {
        id: 'ISSUE-ENV',
        title: 'Use the prepared environment',
        sequence_number: 1,
        ...(humanWork
          ? {
              human_task_binding: {
                humanAssignmentId: 'human-assignment',
                dispatchId: 'direct-human:assignment',
                dispatchRoundId: 'direct',
                assignmentId: 'assignment',
              },
            }
          : {}),
      }

      expect(controls?.onProjectChange).toBeTypeOf('function')
      expect(controls?.onCreateTask).toBeTypeOf('function')
      expect(controls?.renderIssueDetail).toBeTypeOf('function')
      act(() => controls?.onProjectChange?.(updatedProject))
      await act(async () => {
        await controls?.onCreateTask?.(updatedProject, issue)
      })
      const detail = renderedProjectControls.get(project.id)?.renderIssueDetail?.({
        api: { issues: {} },
        issue,
        allIssues: [issue],
        assignments: [],
        taskBindings: [],
        onChange: vi.fn(),
        onClose: vi.fn(),
        onCreateTask: vi.fn(),
        onDelete: vi.fn(),
      }) as {
        props: {
          conversation: {
            props: { initialTaskRequest?: unknown; initialTaskInput?: string }
          } | null
        }
      }

      expect(detail.props.conversation?.props.initialTaskRequest).not.toHaveProperty('deviceId')
      expect(detail.props.conversation?.props.initialTaskRequest).not.toHaveProperty(
        'workspacePath'
      )
      if (humanWork) {
        expect(detail.props.conversation?.props.initialTaskRequest).toMatchObject({
          origin: {
            humanAssignmentId: 'human-assignment',
            dispatchId: 'direct-human:assignment',
            roundId: 'direct',
            assignmentId: 'assignment',
          },
        })
      }
      expect(detail.props.conversation?.props.initialTaskInput).toContain(
        '[$#1 · Use the prepared environment](wework-issue://local-environment-project/ISSUE-ENV)'
      )
    }
  )

  function issueDrawerFixture() {
    const project = {
      id: 'reopen-issue-project',
      name: 'Reopen issue project',
      project_store: 'backend',
    }
    const issue = { id: 'ISSUE-REOPEN', title: 'Reopen during exit', sequence_number: 1 }
    const baseProps = {
      api: { projects: {}, issues: {} } as unknown as SharedWorkspaceApi,
      localProjects: [],
      locale: 'zh-CN' as const,
      location: {
        platformView: 'project' as const,
        workspaceId: 'workspace',
        workspaceView: 'projects' as const,
        projectId: project.id,
        projectView: 'board' as const,
        issueId: issue.id,
      },
      project: project as never,
      services: {} as never,
      setLocation: vi.fn(),
      userId: 1,
      workspace: {
        id: 'workspace',
        public_id: 'ws',
        location: 'cloud' as const,
        name: 'Workspace',
      },
    }
    return { project, issue, baseProps }
  }

  it('keeps the open Issue loaded when its workspace resolves and scopes late project lists', async () => {
    const { project, baseProps } = issueDrawerFixture()
    const projects = [project, { ...project, id: 'sibling' }]
    const list = vi.fn(async () => projects)
    const getBoardSnapshot = vi.fn(async () => ({ items: [{ status: 'ready' }], taskBindings: [] }))
    const api = {
      projects: { list },
      issues: { getBoardSnapshot },
    } as unknown as SharedWorkspaceApi
    const workspace = { ...baseProps.workspace, access_role: 'Owner' as const }
    const selected = {
      ...project,
      workspace_id: workspace.id,
      version: 1,
      access_role: 'Maintainer',
    }
    const page = (parent: typeof baseProps.workspace | null, item = selected) =>
      createElement(WeworkSharedProject, {
        ...baseProps,
        api,
        project: item as never,
        workspace: parent,
      })
    const view = render(page(null))
    const probe = screen.getByTestId(`collaboration-app-refresh-probe-${project.id}`)
    await waitFor(() => expect(probe).toHaveAttribute('data-snapshot-statuses', 'ready'))
    expect(probe).toHaveAttribute('data-project-ids', project.id)
    view.rerender(page(baseProps.workspace))
    expect(probe).toHaveAttribute('data-snapshot-statuses', 'ready')
    view.rerender(page(workspace))
    expect(probe).toHaveAttribute('data-snapshot-statuses', 'ready')
    expect(getBoardSnapshot).toHaveBeenCalledTimes(1)
    const catalog = renderedProjectApis.get(project.id)!.projects
    await expect(catalog.list()).resolves.toEqual(projects)
    expect(list).toHaveBeenLastCalledWith(baseProps.workspace.id)

    const pending = deferred<typeof projects>()
    list.mockReturnValueOnce(pending.promise)
    const request = catalog.list()
    view.rerender(page(baseProps.workspace))
    pending.resolve(projects)
    await expect(request).resolves.toEqual([selected])
    await expect(renderedProjectApis.get(project.id)!.projects.list()).resolves.toEqual([project])

    // A viewer's role can change without a new project version.
    const stale = deferred<typeof projects>()
    list.mockReturnValueOnce(stale.promise)
    const previous = catalog.list()
    view.rerender(page(baseProps.workspace, { ...selected, access_role: 'Viewer' }))
    stale.resolve(projects)
    await expect(previous).resolves.toEqual([])
    await waitFor(() => expect(probe).toHaveAttribute('data-snapshot-statuses', 'ready'))
    expect(getBoardSnapshot).toHaveBeenCalledTimes(2)
  })

  it('advances drawer openRequestKey when reopening the same Issue via navigation without cancelling on focus clear', () => {
    const { project, issue, baseProps } = issueDrawerFixture()
    const readOpenRequestKey = () =>
      (
        renderedProjectControls.get(project.id)?.renderIssueDetail?.({
          api: { issues: {} },
          issue,
          allIssues: [issue],
          assignments: [],
          taskBindings: [],
          onChange: vi.fn(),
          onClose: vi.fn(),
          onCreateTask: vi.fn(),
          onDelete: vi.fn(),
        }) as { props: { openRequestKey?: string } }
      ).props.openRequestKey

    const view = render(
      createElement(WeworkSharedProject, {
        ...baseProps,
        focusedItemId: issue.id,
        focusedCommentRequestKey: 'deep-link-1',
      })
    )
    const initialKey = readOpenRequestKey()
    expect(initialKey).toBeTruthy()

    // Clearing the deep-link focus props during dismissal must not look like a new open request.
    view.rerender(
      createElement(WeworkSharedProject, {
        ...baseProps,
        focusedItemId: undefined,
        focusedCommentRequestKey: undefined,
      })
    )
    expect(readOpenRequestKey()).toBe(initialKey)

    // Re-selecting the same Issue via board navigation must issue a new openRequestKey.
    act(() => {
      renderedProjectControls.get(project.id)?.navigate?.({
        projectId: project.id,
        issueId: issue.id,
        view: 'board',
      })
    })
    const reopenedKey = readOpenRequestKey()
    expect(reopenedKey).toBeTruthy()
    expect(reopenedKey).not.toBe(initialKey)
  })

  it('reports assignment lookup errors without creating an unbound task and allows retry', async () => {
    const project = { id: 'dispatch-lookup', name: 'Assignments', project_store: 'local' }
    const issue = { id: 'ISSUE-1', title: 'Inspect CPU', sequence_number: 1 }
    const subscribe = vi.fn().mockRejectedValue(new Error('offline'))
    render(
      createElement(WeworkSharedProject, {
        api: { projects: {}, issues: {} } as unknown as SharedWorkspaceApi,
        detailServices: { projectChatClient: { subscribe } } as never,
        localProjects: [],
        locale: 'zh-CN',
        location: {
          platformView: 'project',
          workspaceId: 'workspace',
          workspaceView: 'projects',
          projectId: project.id,
          projectView: 'board',
          issueId: issue.id,
        },
        project: project as never,
        runtimePort: { bindTask: vi.fn(), unbindTask: vi.fn() },
        services: {} as never,
        setLocation: vi.fn(),
        userId: 1,
        workspace: { id: 'workspace', name: 'Workspace' } as never,
      })
    )
    const detailContext = {
      api: { issues: {} },
      issue,
      allIssues: [issue],
      assignments: [],
      taskBindings: [],
      onChange: vi.fn(),
      onClose: vi.fn(),
      onCreateTask: vi.fn(),
      onDelete: vi.fn(),
    }
    const conversation = () =>
      (
        renderedProjectControls.get(project.id)?.renderIssueDetail?.(detailContext) as {
          props: { conversation: unknown }
        }
      ).props.conversation
    await act(async () => {
      await renderedProjectControls.get(project.id)?.onCreateTask?.(project, issue)
    })
    expect(screen.getByTestId('transient-notice')).toHaveTextContent('offline')
    expect(conversation()).toBeNull()
    subscribe.mockResolvedValue({
      snapshot: {
        messages: [
          {
            metadata: {
              activity_type: 'manager_assignment',
              dispatch_id: 'dispatch-1',
              coordination_round_id: 'round-1',
              dispatch_assignments: [
                {
                  assignee_type: 'human',
                  human_user_id: 1,
                  human_assignment_id: 'human-1',
                  assignment_id: 'assignment-1',
                  task_title: 'Collect CPU evidence',
                  instructions: 'Measure CPU usage.',
                },
              ],
            },
          },
        ],
        currentUserId: '1',
        latestSequence: 1,
      },
      unsubscribe: vi.fn(),
    })
    await act(async () => {
      await renderedProjectControls.get(project.id)?.onCreateTask?.(project, issue)
    })
    expect(conversation()).toMatchObject({
      props: {
        initialTaskRequest: {
          origin: {
            dispatchId: 'dispatch-1',
            roundId: 'round-1',
            assignmentId: 'assignment-1',
            humanAssignmentId: 'human-1',
          },
        },
      },
    })
    expect(screen.queryByTestId('transient-notice')).not.toBeInTheDocument()
  })

  it('refreshes cloud boards on persisted issue changes and reconnect', async () => {
    vi.useFakeTimers()
    const lifecycleStore = new RuntimeTaskLifecycleStore('wework-cloud-status-refresh')
    const projectA = {
      projectStore: 'backend' as const,
      projectId: 'cloud-project-a',
    }
    const projectB = {
      projectStore: 'backend' as const,
      projectId: 'cloud-project-b',
    }
    lifecycleStore.syncRuntimeWork(
      runtimeWork([
        runtimeTask({
          taskId: 'cloud-project-a-task',
          running: true,
          status: 'running',
        }),
      ])
    )
    rememberProjectSpaceTaskBinding(
      {
        deviceId: 'local-device',
        taskId: 'cloud-project-a-task',
      },
      projectA
    )
    type IssueChange = { projectId: string; itemId: string; version: number; reason: string }
    const issueChanges = new Set<(event: IssueChange) => void>()
    const reconnects = new Set<() => void>()
    const projectChatClient = {
      async subscribeLoopItemChanges(receive: (event: IssueChange) => void) {
        issueChanges.add(receive)
        return () => issueChanges.delete(receive)
      },
      onReconnect(receive: () => void) {
        reconnects.add(receive)
        return () => reconnects.delete(receive)
      },
    }
    const projectProps = (projectId: string) => ({
      api: {
        projects: {},
        issues: {},
      } as unknown as SharedWorkspaceApi,
      detailServices: { projectChatClient } as never,
      localProjects: [],
      locale: 'zh-CN' as const,
      location: {
        platformView: 'project' as const,
        workspaceId: 'cloud-workspace',
        workspaceView: 'projects' as const,
        projectId,
        projectView: 'board' as const,
        issueId: null,
      },
      project: {
        id: projectId,
        name: projectId,
        project_store: 'backend',
      } as never,
      services: {} as never,
      setLocation: vi.fn(),
      userId: 1,
      workspace: {
        id: 'cloud-workspace',
        name: 'Cloud workspace',
      } as never,
    })
    const projects = (snapshot: ReturnType<RuntimeTaskLifecycleStore['getSnapshot']>) =>
      createElement(
        'div',
        null,
        createElement(WeworkSharedProject, {
          ...projectProps(projectA.projectId),
          runtimeTaskLifecycle: snapshot,
        }),
        createElement(WeworkSharedProject, {
          ...projectProps(projectB.projectId),
          runtimeTaskLifecycle: snapshot,
        })
      )
    const { rerender } = render(projects(lifecycleStore.getSnapshot()))

    await act(async () => {
      await Promise.resolve()
      vi.runAllTimers()
    })
    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectA.projectId}`)
    ).toHaveAttribute('data-refresh-key', '1')
    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectB.projectId}`)
    ).toHaveAttribute('data-refresh-key', '1')

    lifecycleStore.syncRuntimeWork(
      runtimeWork([
        runtimeTask({
          taskId: 'cloud-project-a-task',
          running: false,
          status: 'done',
          completedAt: 1_700_000_000,
        }),
      ])
    )
    rerender(projects(lifecycleStore.getSnapshot()))

    await act(async () => {
      vi.runAllTimers()
    })

    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectA.projectId}`)
    ).toHaveAttribute('data-refresh-key', '1')
    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectB.projectId}`)
    ).toHaveAttribute('data-refresh-key', '1')

    act(() => {
      issueChanges.forEach(receive =>
        receive({
          projectId: projectA.projectId,
          itemId: 'issue-a',
          version: 2,
          reason: 'runtime_execution_status',
        })
      )
    })
    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectA.projectId}`)
    ).toHaveAttribute('data-refresh-key', '2')
    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectB.projectId}`)
    ).toHaveAttribute('data-refresh-key', '1')

    act(() => reconnects.forEach(receive => receive()))
    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectA.projectId}`)
    ).toHaveAttribute('data-refresh-key', '3')
    expect(
      screen.getByTestId(`collaboration-app-refresh-probe-${projectB.projectId}`)
    ).toHaveAttribute('data-refresh-key', '2')
  })

  it.each(['failed', 'cancelled'] as const)(
    'refreshes saved responsibilities once when a review ends as %s after a write',
    outcome => {
      const store = new RuntimeTaskLifecycleStore('review-' + outcome)
      const review = createWorkingMethodsRefresh(store)
      const address = { deviceId: 'local', taskId: 'review' }
      const snapshots: string[] = []
      let saved = 'original'
      const stop = review.subscribeWorkingMethods(() => snapshots.push(saved))
      review.onReviewAddress(address)
      store.turnStarted(address, 'turn-1')
      saved = 'updated'
      expect(snapshots).toEqual([])
      store.turnSettled(address, 'turn-1', outcome)
      store.executorSettled(address)
      stop()
      expect(snapshots).toEqual(['updated'])
    }
  )

  it('does not refresh a local board for unrelated tasks or unchanged execution status', async () => {
    vi.useFakeTimers()
    const lifecycleStore = new RuntimeTaskLifecycleStore('local-board-refresh-scope')
    const project = { projectStore: 'local' as const, projectId: 'local-refresh-scope' }
    const address = { deviceId: 'local-device', taskId: 'local-refresh-task' }
    rememberProjectSpaceTaskBinding(address, project)
    lifecycleStore.syncRuntimeTask(
      address,
      runtimeTask({ taskId: address.taskId, running: true, status: 'running' })
    )
    const props = {
      api: { projects: {}, issues: {} } as unknown as SharedWorkspaceApi,
      localProjects: [],
      locale: 'zh-CN' as const,
      location: {
        platformView: 'project' as const,
        workspaceId: 'local-workspace',
        workspaceView: 'projects' as const,
        projectId: project.projectId,
        projectView: 'board' as const,
        issueId: null,
      },
      project: { id: project.projectId, name: 'Local', project_store: 'local' } as never,
      services: {} as never,
      setLocation: vi.fn(),
      userId: 1,
      workspace: { id: 'local-workspace', name: 'Local' } as never,
    }
    const view = () =>
      createElement(WeworkSharedProject, {
        ...props,
        runtimeTaskLifecycle: lifecycleStore.getSnapshot(),
      })
    const { rerender } = render(view())
    await act(async () => {
      vi.runAllTimers()
    })
    const refreshKey = () =>
      screen
        .getByTestId(`collaboration-app-refresh-probe-${project.projectId}`)
        .getAttribute('data-refresh-key')
    const initialKey = refreshKey()

    lifecycleStore.syncRuntimeTask(
      { deviceId: 'local-device', taskId: 'unrelated-task' },
      runtimeTask({ taskId: 'unrelated-task', running: true, status: 'running' })
    )
    rerender(view())
    await act(async () => {
      vi.runAllTimers()
    })
    expect(refreshKey()).toBe(initialKey)

    lifecycleStore.syncRuntimeTask(
      address,
      runtimeTask({
        taskId: address.taskId,
        running: true,
        status: 'running',
        updatedAt: '2026-11-07T15:00:00Z',
      })
    )
    rerender(view())
    await act(async () => {
      vi.runAllTimers()
    })
    expect(refreshKey()).toBe(initialKey)

    lifecycleStore.syncRuntimeTask(
      address,
      runtimeTask({
        taskId: address.taskId,
        running: false,
        status: 'done',
        completedAt: '2026-11-07T15:01:00Z',
      })
    )
    rerender(view())
    await act(async () => {
      vi.runAllTimers()
    })
    expect(Number(refreshKey())).toBe(Number(initialKey) + 3)
  })

  it('reconciles removed snapshot bindings without deleting another project mapping', async () => {
    const removedTask = {
      deviceId: 'snapshot-reconcile-device',
      taskId: 'snapshot-reconcile-removed-task',
    }
    const otherProjectTask = {
      deviceId: 'snapshot-reconcile-device',
      taskId: 'snapshot-reconcile-other-project-task',
    }
    const project = {
      projectStore: 'backend' as const,
      projectId: 'snapshot-reconcile-project',
    }
    const otherProject = {
      projectStore: 'backend' as const,
      projectId: 'snapshot-reconcile-other-project',
    }
    rememberProjectSpaceTaskBinding(otherProjectTask, otherProject)
    const getBoardSnapshot = vi
      .fn()
      .mockResolvedValueOnce({
        items: [],
        members: [],
        agents: [],
        taskBindings: [
          {
            issueId: 'snapshot-reconcile-issue',
            deviceId: removedTask.deviceId,
            taskId: removedTask.taskId,
            projectId: project.projectId,
          },
        ],
      })
      .mockResolvedValue({
        items: [],
        members: [],
        agents: [],
        taskBindings: [],
      })

    render(
      createElement(WeworkSharedProject, {
        api: {
          projects: {},
          issues: { getBoardSnapshot },
        } as unknown as SharedWorkspaceApi,
        localProjects: [],
        locale: 'zh-CN',
        location: {
          platformView: 'project',
          workspaceId: 'snapshot-reconcile-workspace',
          workspaceView: 'projects',
          projectId: project.projectId,
          projectView: 'board',
          issueId: null,
        },
        project: {
          id: project.projectId,
          name: 'Snapshot reconcile project',
          project_store: project.projectStore,
        } as never,
        services: {} as never,
        setLocation: vi.fn(),
        userId: 1,
        workspace: {
          id: 'snapshot-reconcile-workspace',
          name: 'Snapshot reconcile workspace',
        } as never,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(projectSpaceForRuntimeTask(removedTask)).toEqual(project)
    expect(projectSpaceForRuntimeTask(otherProjectTask)).toEqual(otherProject)
    const renderCountAfterFirstSnapshot = Number(
      screen
        .getByTestId(`collaboration-app-refresh-probe-${project.projectId}`)
        .getAttribute('data-render-count')
    )

    await act(async () => {
      screen.getByTestId(`collaboration-app-snapshot-reload-${project.projectId}`).click()
      await Promise.resolve()
    })

    expect(projectSpaceForRuntimeTask(removedTask)).toBeUndefined()
    expect(projectSpaceForRuntimeTask(otherProjectTask)).toEqual(otherProject)
    expect(
      Number(
        screen
          .getByTestId(`collaboration-app-refresh-probe-${project.projectId}`)
          .getAttribute('data-render-count')
      )
    ).toBeGreaterThan(renderCountAfterFirstSnapshot)
  })

  it('refreshes only the open project targeted by task context and binding changes', () => {
    const projectProps = (projectId: string) => ({
      api: {
        projects: {},
        issues: {},
      } as unknown as SharedWorkspaceApi,
      localProjects: [],
      locale: 'zh-CN' as const,
      location: {
        platformView: 'project' as const,
        workspaceId: 'local-workspace',
        workspaceView: 'projects' as const,
        projectId,
        projectView: 'board' as const,
        issueId: null,
      },
      project: {
        id: projectId,
        name: projectId,
        project_store: 'local',
      } as never,
      services: {} as never,
      setLocation: vi.fn(),
      userId: 1,
      workspace: {
        id: 'local-workspace',
        name: 'Local workspace',
      } as never,
    })
    render(
      createElement(
        'div',
        null,
        createElement(WeworkSharedProject, projectProps('local-project-a')),
        createElement(WeworkSharedProject, projectProps('local-project-b'))
      )
    )

    act(() => {
      publishProjectSpaceTaskContextChanged({
        task: {
          deviceId: 'local-device',
          taskId: 'runtime-moved-to-project-a',
        },
        project: {
          projectStore: 'local',
          projectId: 'local-project-a',
        },
      })
    })

    expect(screen.getByTestId('collaboration-app-refresh-probe-local-project-a')).toHaveAttribute(
      'data-refresh-key',
      '1'
    )
    expect(screen.getByTestId('collaboration-app-refresh-probe-local-project-b')).toHaveAttribute(
      'data-refresh-key',
      '0'
    )

    act(() => {
      publishProjectSpaceTaskBindingChanged({
        task: {
          deviceId: 'local-device',
          taskId: 'runtime-moved-to-project-a',
        },
        project: {
          projectStore: 'local',
          projectId: 'local-project-a',
        },
        type: 'bound',
      })
    })

    expect(screen.getByTestId('collaboration-app-refresh-probe-local-project-a')).toHaveAttribute(
      'data-refresh-key',
      '2'
    )
    expect(screen.getByTestId('collaboration-app-refresh-probe-local-project-b')).toHaveAttribute(
      'data-refresh-key',
      '0'
    )

    act(() => {
      publishProjectSpaceTaskBindingChanged({
        task: {
          deviceId: 'local-device',
          taskId: 'runtime-moved-to-project-a',
        },
        project: {
          projectStore: 'local',
          projectId: 'local-project-a',
        },
        type: 'unbound',
      })
    })

    expect(
      projectSpaceForRuntimeTask({
        deviceId: 'local-device',
        taskId: 'runtime-moved-to-project-a',
      })
    ).toBeUndefined()
    expect(screen.getByTestId('collaboration-app-refresh-probe-local-project-a')).toHaveAttribute(
      'data-refresh-key',
      '3'
    )
    expect(screen.getByTestId('collaboration-app-refresh-probe-local-project-b')).toHaveAttribute(
      'data-refresh-key',
      '0'
    )
  })

  it('places listed, newly created and updated local projects in the single local space', async () => {
    const delivery = {
      ...createLocalDeliveryApi(),
      createCloudProject: vi.fn().mockResolvedValue({ id: 'new-local', name: 'New local' }),
      updateCloudProject: vi.fn().mockResolvedValue({ id: 'new-local', name: 'Renamed' }),
    }
    const api = createLocalWorkspaceApi(delivery, 1, 'admin', null)!
    const projects = await api.projects.list()
    expect(projects).toHaveLength(1)
    expect(projects.every(project => project.workspace_id === 'wework-local-workspace')).toBe(true)
    expect(await api.projects.create({ name: 'New local' })).toMatchObject({
      workspace_id: 'wework-local-workspace',
    })
    expect(await api.projects.update('new-local', { name: 'Renamed', version: 1 })).toMatchObject({
      workspace_id: 'wework-local-workspace',
    })
  })

  it('does not add the default local Agent when creating a project without a selection', async () => {
    const ensureDefault = vi.fn()
    const createCloudProject = vi.fn().mockResolvedValue({ id: 'new-local', name: 'New local' })
    const details = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: vi.fn(async () => []),
        ensureDefault,
        create: vi.fn(),
        update: vi.fn(),
        archive: vi.fn(),
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(
      {
        ...createLocalDeliveryApi(),
        createCloudProject,
      },
      1,
      'admin',
      null,
      details
    )!

    await api.projects.create({
      name: 'New local',
    })

    expect(createCloudProject).toHaveBeenCalledWith(
      expect.not.objectContaining({ includeDefaultAgent: expect.anything() })
    )
    expect(ensureDefault).not.toHaveBeenCalled()
  })

  it('keeps a created local project when default-Agent provisioning fails', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const ensureDefault = vi.fn().mockRejectedValue(new Error('agent unavailable'))
    const details = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: vi.fn(async () => []),
        listAvailableRuntimes: vi.fn().mockResolvedValue(['codex']),
        listEnvironments: vi.fn().mockResolvedValue([{ runtimes: ['codex'] }]),
        ensureDefault,
        create: vi.fn(),
        update: vi.fn(),
        archive: vi.fn(),
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(
      {
        ...createLocalDeliveryApi(),
        createCloudProject: vi.fn().mockResolvedValue({ id: 'new-local', name: 'New local' }),
      },
      1,
      'admin',
      null,
      details
    )!

    await expect(
      api.projects.create({ name: 'New local', includeDefaultAgent: true })
    ).resolves.toMatchObject({
      id: 'new-local',
      name: 'New local',
    })
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('project new-local'),
      expect.any(Error)
    )
    warning.mockRestore()
  })

  it('advertises the installed runtimes only on the matching local environment', async () => {
    const details = createLocalDetailServices()
    const listInventory = vi
      .fn()
      .mockResolvedValue([{ device_key: 'local-device', runtimes: ['acp'] }])
    const api = createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, {
      ...details,
      deviceApi: {
        ...details.deviceApi,
        listDevices: vi.fn().mockResolvedValue([
          { id: 7, device_id: 'local-device', device_type: 'local', status: 'online' },
          { id: 8, device_id: 'other-device', device_type: 'app', status: 'online' },
          { id: 9, device_id: 'remote-device', device_type: 'remote', status: 'online' },
        ]),
      },
      localProjectChatAgentApi: createLocalProjectChatAgentApi(
        vi.fn(),
        1,
        undefined,
        undefined,
        listInventory
      ),
    })!

    await expect(api.projects.listExecutionEnvironments!('local-project')).resolves.toMatchObject([
      { device_key: 'local-device', coding_tools: ['acp'] },
      { device_key: 'other-device', coding_tools: [] },
    ])
    expect(listInventory).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('initializes the latest persisted local environment when the rendered version is stale', async () => {
    const executionEnvironment = {
      repositories: [],
      setup_steps: [{ command: 'pnpm install', working_directory: '' }],
    }
    const updateCloudProject = vi
      .fn()
      .mockImplementation(async (_projectId: string, input: Record<string, unknown>) => ({
        id: 'local-project',
        name: 'Local project',
        project_store: 'local',
        version: 3,
        execution_environment: input.execution_environment,
      }))
    const delivery = {
      ...createLocalDeliveryApi(),
      ...projectRecords({
        items: [
          {
            id: DEFAULT_WORK_ITEM_PROJECT_ID,
            project_key: 'WORK',
            name: 'My Tasks',
            project_store: 'local',
            metadata: { system_kind: 'default_work_items' },
          },
          {
            id: 'local-project',
            name: 'Local project',
            project_store: 'local',
            version: 2,
            execution_environment: executionEnvironment,
          },
        ],
      }),
      updateCloudProject,
    } as unknown as DeliveryApi
    const executeCommand = vi.fn().mockResolvedValue({
      success: true,
      stdout: JSON.stringify({ workspacePath: '/workspace/local-project' }),
      stderr: '',
      error: '',
    })
    const details = {
      ...createLocalDetailServices(),
      deviceApi: {
        ...createLocalDetailServices().deviceApi,
        executeCommand,
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(delivery, 1, 'admin', null, details)!

    await expect(
      api.projects.initializeExecutionEnvironment!('local-project', {
        deviceId: 7,
        version: 1,
      })
    ).resolves.toMatchObject({
      version: 3,
      execution_environment: {
        devices: {
          'local-device': {
            status: 'ready',
            workspace_path: '/workspace/local-project',
          },
        },
      },
    })
    expect(updateCloudProject).toHaveBeenCalledWith(
      'local-project',
      expect.objectContaining({
        version: 2,
        execution_environment: expect.objectContaining({
          setup_steps: executionEnvironment.setup_steps,
        }),
      })
    )
  })

  it('persists local workspace execution configuration through its backing project', async () => {
    const executionEnvironment = {
      workspace_policy: 'git_worktree',
      repositories: [],
      setup_steps: [{ command: 'pnpm install', working_directory: '' }],
    }
    const updateCloudProject = vi.fn().mockResolvedValue({
      id: DEFAULT_WORK_ITEM_PROJECT_ID,
      project_key: 'WORK',
      name: 'My Tasks',
      project_store: 'local',
      metadata: { system_kind: 'default_work_items' },
      version: 2,
      execution_environment: executionEnvironment,
    })
    const delivery = {
      ...createLocalDeliveryApi(),
      ...projectRecords({
        items: [
          {
            id: DEFAULT_WORK_ITEM_PROJECT_ID,
            project_key: 'WORK',
            name: 'My Tasks',
            project_store: 'local',
            metadata: { system_kind: 'default_work_items' },
            version: 1,
          },
          {
            id: 'local-project',
            name: 'Local project',
            project_store: 'local',
            version: 1,
          },
        ],
      }),
      updateCloudProject,
    } as unknown as DeliveryApi
    const api = createLocalWorkspaceApi(delivery, 1, 'admin', null, createLocalDetailServices())!

    await expect(
      api.workspaces!.update('wework-local-workspace', {
        version: 1,
        executionEnvironment: {
          repositories: [],
          setupSteps: [{ command: 'pnpm install', workingDirectory: '' }],
        },
      })
    ).resolves.toMatchObject({
      version: 2,
      execution_environment: executionEnvironment,
    })
    expect(updateCloudProject).toHaveBeenCalledWith(
      DEFAULT_WORK_ITEM_PROJECT_ID,
      expect.objectContaining({
        version: 1,
        execution_environment: executionEnvironment,
      })
    )
  })

  it.each([
    ['stale', 'native'],
    ['stale', 'cloud'],
    ['missing', 'native'],
  ])('configures a %s automation model with %s', async (initial, source) => {
    const model = {
      source: 'native',
      runtime: 'codex',
      provider: 'openai',
      model_id: 'available',
    } as const
    const cloud = {
      name: 'replacement',
      type: 'public',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai', apiFormat: 'chat/completions' },
    } as const
    const replacement = source === 'cloud' ? cloudRunnerModels([cloud])[0] : model
    const pending = deferred<(typeof cloud)[]>()
    const listModels = vi.fn(async () => [cloud])
    if (initial === 'missing') listModels.mockReturnValueOnce(pending.promise)
    else listModels.mockRejectedValueOnce(new Error('Offline'))
    const rule = {
      id: 'rule',
      version: 1,
      targetKind: 'agent',
      targetId: 'agent',
      enabled: false,
      runnerSelection:
        initial === 'stale' ? { model: { ...model, model_id: 'removed' } } : undefined,
    }
    const project = {
      id: 'local-project',
      name: 'Local',
      project_store: 'local',
      version: 1,
      automatic_processing_rules: [rule],
    }
    const updateCloudProject = vi.fn(async () => ({ ...project, version: 2 }))
    const delivery = {
      getCloudProject: async () => project,
      updateCloudProject,
    } as unknown as DeliveryApi
    const details = {
      localProjectChatAgentApi: {
        listModels,
        list: async () => [
          {
            id: 'agent',
            runtime: 'codex',
            executionPolicy: { mode: 'fixed', environment_id: 'device' },
            modelPolicy: { mode: 'user_select' },
          },
        ],
        listRunnerEnvironments: async () => [
          { id: 'device', project_authorized: true, status: 'online', models: [model] },
        ],
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(delivery, 1, 'admin', null, details)!.automations!
    const view = render(createElement(RunnerSelectionHost))
    try {
      await expect(
        api.update(project.id, rule.id, {
          version: 1,
          enabled: true,
          runnerSelection: { model: { ...model, model_id: 'invalid' } },
        })
      ).rejects.toThrow('RUNNER_MODEL_UNAVAILABLE')
      expect(screen.queryByTestId('runner-selection-dialog')).toBeNull()
      expect(updateCloudProject).not.toHaveBeenCalled()
      const save = api.update(project.id, rule.id, { version: 1, enabled: true })
      if (initial === 'missing') await waitFor(() => expect(listModels).toHaveBeenCalledOnce())
      else await screen.findByTestId('runner-selection-retry-cloud-models')
      await waitFor(() => expect(screen.getByTestId('runner-selection-model')).toBeEnabled())
      if (source === 'cloud') {
        fireEvent.click(screen.getByTestId('runner-selection-retry-cloud-models'))
        await waitFor(() =>
          expect(screen.queryByTestId('runner-selection-retry-cloud-models')).toBeNull()
        )
      }
      const user = userEvent.setup()
      await user.click(screen.getByTestId('runner-selection-model'))
      const option = await screen.findByTestId(
        'runner-selection-model-option-' + runnerModelKey(replacement)
      )
      await user.click(option)
      await user.click(screen.getByTestId('runner-selection-confirm'))
      expect(screen.queryByTestId('runner-selection-dialog')).toBeNull()
      await expect(save).resolves.toMatchObject({
        enabled: true,
        runnerSelection: { model: runnerModelIdentity(replacement) },
      })
      expect(listModels).toHaveBeenCalledTimes(source === 'cloud' ? 2 : 1)
      expect(updateCloudProject).toHaveBeenCalledOnce()
    } finally {
      view.unmount()
      pending.resolve([])
    }
  })

  it('routes local automatic processing CRUD through the combined platform API', async () => {
    let project = {
      id: 'local-project',
      name: 'Local project',
      project_store: 'local' as const,
      version: 1,
      automatic_processing_rules: [],
    }
    const deliveryApi = {
      listCloudProjects: vi.fn(async () => ({ items: [project] })),
      getCloudProject: vi.fn(async () => project),
      updateCloudProject: vi.fn(async (_projectId: string, input: Record<string, unknown>) => {
        project = {
          ...project,
          version: project.version + 1,
          automatic_processing_rules:
            (input.automatic_processing_rules as typeof project.automatic_processing_rules) ?? [],
        }
        return project
      }),
    } as unknown as DeliveryApi
    const api = createWeworkPlatformApi(
      { workspaces: {}, projects: {} } as unknown as SharedWorkspaceApi,
      createLocalWorkspaceApi(deliveryApi, 1, 'admin', null)
    )

    const created = await api?.automations?.create('local-project', {
      name: '新 Issue 自动处理',
      prompt: '处理新 Issue',
      enabled: true,
      triggerType: 'event',
      eventType: 'task.created',
      eventConfig: { executionTarget: 'existing_issue' },
      cronExpression: null,
      timezone: 'Asia/Shanghai',
      executionDeviceId: null,
      targetKind: 'agent',
      targetId: 'agent-1',
    })

    expect(created).toMatchObject({
      projectId: 'local-project',
      name: '新 Issue 自动处理',
      targetKind: 'agent',
      targetId: 'agent-1',
      targetName: 'agent-1',
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: null,
      version: 1,
    })
    await expect(api?.automations?.list('local-project')).resolves.toEqual([created])
    expect(deliveryApi.updateCloudProject).toHaveBeenCalledWith(
      'local-project',
      expect.objectContaining({
        version: 1,
        automatic_processing_rules: [created],
      })
    )

    const updated = await api?.automations?.update('local-project', created!.id, {
      name: '更新后的自动处理',
      targetId: 'agent-2',
      version: created!.version,
    })

    expect(updated).toMatchObject({
      id: created!.id,
      name: '更新后的自动处理',
      targetId: 'agent-2',
      targetName: 'agent-2',
      version: 2,
    })
    await expect(api?.automations?.remove('local-project', created!.id)).resolves.toEqual({
      projectVersion: 4,
      workflowAutomationId: null,
    })
    await expect(api?.automations?.list('local-project')).resolves.toEqual([])
  })

  it('routes every cloud automation operation to the cloud API', async () => {
    const cloudAutomations = {
      list: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      migrateWorkflow: vi.fn(async () => ({ automation: {}, projectVersion: 2 })),
      update: vi.fn(async () => ({})),
      remove: vi.fn(async () => ({ projectVersion: 2, workflowAutomationId: null })),
      runNow: vi.fn(async () => ({})),
      listRuns: vi.fn(async () => []),
      cancelRun: vi.fn(async () => ({})),
      retryRun: vi.fn(async () => ({})),
    }
    const api = createWeworkPlatformApi(
      {
        workspaces: {},
        projects: {},
        automations: cloudAutomations,
      } as unknown as SharedWorkspaceApi,
      createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null)
    )

    await api!.automations!.list('cloud-project')
    await api!.automations!.create('cloud-project', { name: 'Cloud automation' })
    await api!.automations!.migrateWorkflow('cloud-project', { version: 1 })
    await api!.automations!.update('cloud-project', 'automation-1', { version: 1 })
    await api!.automations!.remove('cloud-project', 'automation-1')
    await api!.automations!.runNow('cloud-project', 'automation-1')
    await api!.automations!.listRuns('cloud-project', 'automation-1')
    await api!.automations!.cancelRun('cloud-project', 'run-1')
    await api!.automations!.retryRun('cloud-project', 'run-1')

    expect(cloudAutomations.list).toHaveBeenCalledWith('cloud-project')
    expect(cloudAutomations.create).toHaveBeenCalledWith('cloud-project', {
      name: 'Cloud automation',
    })
    expect(cloudAutomations.migrateWorkflow).toHaveBeenCalledWith('cloud-project', { version: 1 })
    expect(cloudAutomations.update).toHaveBeenCalledWith('cloud-project', 'automation-1', {
      version: 1,
    })
    expect(cloudAutomations.remove).toHaveBeenCalledWith('cloud-project', 'automation-1')
    expect(cloudAutomations.runNow).toHaveBeenCalledWith('cloud-project', 'automation-1')
    expect(cloudAutomations.listRuns).toHaveBeenCalledWith('cloud-project', 'automation-1')
    expect(cloudAutomations.cancelRun).toHaveBeenCalledWith('cloud-project', 'run-1')
    expect(cloudAutomations.retryRun).toHaveBeenCalledWith('cloud-project', 'run-1')
  })

  it('keeps project execution environment methods when local and cloud APIs are combined', async () => {
    const cloudEnvironment = {
      id: 'cloud-environment',
      device_id: 8,
      device_key: 'cloud-device',
      name: 'Cloud device',
      coding_tools: ['codex'],
      kind: 'cloud_host' as const,
      owner_type: 'user' as const,
      owner_id: '1',
      owner_name: 'admin',
      status: 'online' as const,
      updated_at: '2026-09-14T00:00:00.000Z',
    }
    const listCloudExecutionEnvironments = vi.fn().mockResolvedValue([cloudEnvironment])
    const cloudApi = {
      workspaces: {},
      projects: {
        listExecutionEnvironments: listCloudExecutionEnvironments,
      },
    } as unknown as SharedWorkspaceApi
    const api = createWeworkPlatformApi(
      cloudApi,
      createLocalWorkspaceApi(
        createLocalDeliveryApi(),
        1,
        'admin',
        null,
        createLocalDetailServices()
      )
    )

    await expect(api?.projects.listExecutionEnvironments('cloud-project')).resolves.toEqual([
      cloudEnvironment,
    ])
    expect(listCloudExecutionEnvironments).toHaveBeenCalledWith('cloud-project')
  })

  it('refreshes external Agent writes through both local workspace adapters', async () => {
    let records: Array<{ id: string; name: string; runtime: string; status: string }> = []
    const request = vi.fn(async () => records)
    const details = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: createLocalProjectChatAgentApi(request, 1),
    }
    const cloudList = vi.fn()
    const cloudApi = {
      workspaces: {},
      agents: { list: cloudList },
    } as unknown as SharedWorkspaceApi
    const api = createWeworkPlatformApi(
      cloudApi,
      createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, details)
    )!
    await expect(api.agents.list('local-project')).resolves.toEqual([])
    records = [{ id: 'external', name: 'External Agent', runtime: 'codex', status: 'active' }]
    await expect(api.agents.list('local-project')).resolves.toEqual([])
    await expect(api.agents.list('local-project', { forceRefresh: true })).resolves.toMatchObject([
      { id: 'external', name: 'External Agent' },
    ])
    await expect(api.agents.list('local-project')).resolves.toMatchObject([{ id: 'external' }])
    expect(request).toHaveBeenCalledTimes(2)
    expect(cloudList).not.toHaveBeenCalled()
  })

  it('keeps local Issue list requests off the cloud API', async () => {
    const localIssue = {
      id: 'local-issue',
      cloud_project_id: 'local-project',
      title: 'Local issue',
    }
    const localDeliveryApi = {
      ...createLocalDeliveryApi(),
      listLoopItems: vi.fn().mockResolvedValue({ items: [localIssue] }),
    } as unknown as DeliveryApi
    const listCloudIssues = vi.fn().mockRejectedValue(new Error('local project reached cloud API'))
    const cloudApi = {
      workspaces: {},
      projects: {},
      issues: {
        list: listCloudIssues,
      },
    } as unknown as SharedWorkspaceApi
    const api = createWeworkPlatformApi(
      cloudApi,
      createLocalWorkspaceApi(localDeliveryApi, 1, 'admin', null, createLocalDetailServices())
    )

    await expect(api?.issues.list('local-project')).resolves.toEqual([localIssue])
    expect(localDeliveryApi.listLoopItems).toHaveBeenCalledWith('local-project', undefined)
    expect(listCloudIssues).not.toHaveBeenCalled()
  })

  it.each([
    new ApiError('Local Issue storage is unavailable', 500),
    new DshExecutorTransportError('runtime_unavailable', 'Local task not found', true),
  ])('does not route local Issue lookup failures to the cloud API: %s', async localFailure => {
    const localDeliveryApi = {
      ...createLocalDeliveryApi(),
      getLoopItem: vi.fn().mockRejectedValue(localFailure),
    } as unknown as DeliveryApi
    const getCloudIssue = vi.fn()
    const api = createWeworkPlatformApi(
      {
        workspaces: {},
        projects: {},
        issues: {
          get: getCloudIssue,
        },
      } as unknown as SharedWorkspaceApi,
      createLocalWorkspaceApi(localDeliveryApi, 1, 'admin', null, createLocalDetailServices())
    )

    await expect(api?.issues.get('local-issue')).rejects.toBe(localFailure)
    expect(getCloudIssue).not.toHaveBeenCalled()
  })

  it.each([
    new ApiError('Issue not found', 404),
    new DshExecutorTransportError('not_found', 'task not found'),
  ])('uses the cloud API when a local Issue lookup reports not found: %s', async missing => {
    const cloudIssue = {
      id: 'cloud-issue',
      cloud_project_id: 'cloud-project',
      title: 'Cloud issue',
    }
    const localDeliveryApi = {
      ...createLocalDeliveryApi(),
      getLoopItem: vi.fn().mockRejectedValue(missing),
    } as unknown as DeliveryApi
    const getCloudIssue = vi.fn().mockResolvedValue(cloudIssue)
    const api = createWeworkPlatformApi(
      {
        workspaces: {},
        projects: {},
        issues: {
          get: getCloudIssue,
        },
      } as unknown as SharedWorkspaceApi,
      createLocalWorkspaceApi(localDeliveryApi, 1, 'admin', null, createLocalDetailServices())
    )

    await expect(api?.issues.get(cloudIssue.id)).resolves.toEqual(cloudIssue)
    expect(getCloudIssue).toHaveBeenCalledWith(cloudIssue.id)
  })

  it('adds a local space group to a project without duplicating or deleting its source', async () => {
    const records = [DEFAULT_WORK_ITEM_PROJECT_ID, 'local-project'].map(id => ({
      id,
      name: id,
      project_store: 'local' as const,
      version: 1,
      collaboration_groups: [] as unknown[],
    }))
    const update = vi.fn(async (id: string, input: Record<string, unknown>) => {
      const project = records.find(record => record.id === id)!
      Object.assign(project, input, { version: project.version + 1 })
      return project
    })
    const cloudAdd = vi.fn()
    const api = createWeworkPlatformApi(
      {
        projects: { addCollaborationGroup: cloudAdd },
        workspaces: {},
      } as unknown as SharedWorkspaceApi,
      createLocalWorkspaceApi(
        {
          ...projectRecords({ items: records }),
          updateCloudProject: update,
        } as unknown as DeliveryApi,
        1,
        'admin',
        null
      )
    )!
    const group = await api.workspaces!.createCollaborationGroup('wework-local-workspace', {
      name: '111',
      coordinationMode: 'manager',
      leader: { kind: 'human', id: '1' },
      members: [{ kind: 'human', id: '1' }],
    })
    await expect(
      api.workspaces!.createCollaborationGroup('wework-local-workspace', {
        name: '负责人不执行',
        coordinationMode: 'manager',
        leader: { kind: 'human', id: '1' },
        members: [
          { kind: 'human', id: '1' },
          { kind: 'agent', id: 'worker' },
        ],
        stages: [
          {
            id: 'implementation',
            name: '实现',
            assignee: { kind: 'human', id: '1' },
          },
        ],
      })
    ).rejects.toThrow('Collaboration group leader cannot execute a stage')
    update.mockClear()
    await expect(api.projects.addCollaborationGroup!('local-project', group.id)).resolves.toEqual(
      group
    )
    await api.projects.addCollaborationGroup!('local-project', group.id)
    expect(update).toHaveBeenCalledTimes(1)
    await expect(api.projects.listCollaborationGroups!('local-project')).resolves.toEqual([group])
    await expect(api.projects.addCollaborationGroup!('local-project', 'missing')).rejects.toThrow(
      'not found'
    )
    await api.projects.removeCollaborationGroup!('local-project', group.id)
    await expect(api.projects.listCollaborationGroups!('local-project')).resolves.toEqual([])
    await expect(
      api.workspaces!.listCollaborationGroups('wework-local-workspace')
    ).resolves.toEqual([group])
    expect(cloudAdd).not.toHaveBeenCalled()
  })

  it('rejects a stale local group edit and preserves the concurrently adopted group on retry', async () => {
    const original = {
      id: 'existing',
      name: 'Existing',
      version: 1,
      leader: { kind: 'agent', id: 'leader' },
      members: [{ kind: 'agent', id: 'leader' }],
      stages: [],
    }
    const adopted = { ...original, id: 'adopted', name: 'Adopted' }
    let project = { id: 'local-project', version: 1, collaboration_groups: [original] }
    const getCloudProject = vi.fn(async () => project)
    getCloudProject.mockImplementationOnce(async () => {
      const snapshot = project
      project = { ...project, version: 2, collaboration_groups: [original, adopted] }
      return snapshot
    })
    const api = createLocalWorkspaceApi(
      {
        getCloudProject,
        updateCloudProject: async (_id: string, input: typeof project) => {
          if (input.version !== project.version) throw new Error('Project version conflict')
          project = {
            ...project,
            collaboration_groups: input.collaboration_groups,
            version: project.version + 1,
          }
          return project
        },
      } as unknown as LocalProjectSpaceApi,
      1,
      'admin',
      null
    )!
    const edit = () =>
      api.projects.updateCollaborationGroup!(project.id, original.id, {
        version: 1,
        name: 'Edited',
      })
    await expect(edit()).rejects.toThrow('Project version conflict')
    expect(project.collaboration_groups).toEqual([original, adopted])
    await expect(edit()).resolves.toMatchObject({ id: original.id, name: 'Edited', version: 2 })
    expect(project.collaboration_groups).toEqual([
      { ...original, name: 'Edited', version: 2, updated_at: expect.any(String) },
      adopted,
    ])
  })

  it('preserves the unresolved identity of a visible local device placeholder', async () => {
    const detailServices = createLocalDetailServices()
    vi.mocked(detailServices.deviceApi.listDevices).mockResolvedValueOnce([
      {
        id: 0,
        device_id: 'local-device',
        name: 'Local Executor',
        device_type: 'local',
        status: 'offline',
        is_default: true,
        bind_shell: 'claudecode',
        local_identity_unresolved: true,
      },
    ])
    const api = createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, detailServices)!

    await expect(api.resources?.devices.local?.()).resolves.toEqual([
      expect.objectContaining({
        device_key: 'local-device',
        status: 'offline',
        local_identity_unresolved: true,
      }),
    ])
  })

  it('checks editor runtimes during discovery without hiding shared or project agents', async () => {
    const agents = [
      { team_id: 1, name: 'a', runtime: 'Chat' },
      { team_id: 2, name: 'missing-bot', runtime: '' },
      { team_id: 3, name: 'no-shell', runtime: null, shared: false },
      { team_id: 4, name: 'unknown', status: 'available' },
      { team_id: 5, name: 'codex', runtime: 'Codex', status: 'available', completed_tasks_30d: 7 },
      { team_id: 6, name: 'claude', runtime: 'ClaudeCode' },
      { team_id: 7, name: 'acp', runtime: 'ACP' },
      {
        team_id: 8,
        name: 'shared',
        runtime: null,
        shared: true,
        can_delegate: true,
        can_maintain: true,
      },
    ]
    const get = vi.fn().mockResolvedValue({ agents, execution_environments: [] })
    const cloud = createSharedWorkspaceHttpApi({
      get,
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    })
    const api = createWeworkPlatformApi(
      cloud as unknown as SharedWorkspaceApi,
      {
        resources: {
          list: async () => ({
            agents: [
              { id: 'local', name: 'local', runtime: 'claude_code' },
              { id: 'unsupported', name: 'unsupported', runtime: 'Chat' },
            ],
            execution_environments: [],
          }),
        },
      } as unknown as SharedWorkspaceApi
    )!
    const market = await api.resources!.list({ market: true })
    expect(market.agents).toMatchObject([
      { id: 'local', location: 'local' },
      { name: 'codex', status: 'available' },
      { name: 'claude' },
      { name: 'acp' },
      { name: 'shared', shared: true, canDelegate: true, canMaintain: true },
    ])
    expect(get).toHaveBeenCalledExactlyOnceWith('/v1/resources?catalog=agents')
    const discovery = await api.resources!.list({ market: true, discovery: true })
    expect(discovery.agents.map(agent => agent.name)).toEqual(['codex', 'claude', 'acp', 'shared'])
    expect(discovery.agents[0].completedTasks30d).toBe(7)
    expect(get).toHaveBeenLastCalledWith('/v1/resources?catalog=agents&include_activity=true')
    const project = await api.resources!.list({ market: true, projectId: 'project' })
    expect(project.agents).toEqual(agents.map(mapCollaborationOwnedAgentDto))
  })

  it('keeps the local resource catalog available when default-Agent provisioning fails', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const detailServices = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: vi.fn().mockRejectedValue(new Error('list unavailable')),
        listAvailableRuntimes: vi.fn().mockResolvedValue(['codex']),
        listEnvironments: vi.fn().mockResolvedValue([{ runtimes: ['codex'] }]),
        ensureDefault: vi.fn().mockRejectedValue(new Error('agent unavailable')),
        create: vi.fn(),
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, detailServices)!

    const combined = createWeworkPlatformApi(
      {
        workspaces: {},
        resources: {
          list: async () => ({
            agents: [{ id: 'cloud', runtime: 'Codex' }],
            execution_environments: [],
          }),
        },
      } as unknown as SharedWorkspaceApi,
      api
    )
    await expect(combined!.resources!.list({ market: true })).resolves.toMatchObject({
      agents: [{ id: 'cloud' }],
      unavailableSource: 'local',
    })
    expect(detailServices.localProjectChatAgentApi!.ensureDefault).not.toHaveBeenCalled()
    diagnostic.mockClear()
    await expect(api.resources!.list()).resolves.toMatchObject({ agents: [] })
    expect(
      diagnostic.mock.calls.map(([prefix, record]) => [prefix, JSON.parse(String(record))])
    ).toEqual(
      ['agents', 'default-agent'].map(catalog => [
        '[Wework] Local workspace catalog failed',
        {
          source: 'local',
          catalog,
          status: 'rejected',
          elapsedMs: expect.any(Number),
          errorName: 'Error',
          reason: 'rejected',
          httpStatus: null,
        },
      ])
    )
    expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/list unavailable|agent unavailable/)
    diagnostic.mockRestore()
  })

  it('reads local assistant templates without provisioning a default agent', async () => {
    const ensureDefault = vi.fn().mockResolvedValue(null)
    const details = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: async () => [
          {
            id: 'LA-reviewer',
            name: 'reviewer',
            displayName: 'Reviewer',
            status: 'active',
            systemPrompt: 'Review the release',
            plugins: [{ id: 'checklist' }],
          },
        ],
        listAvailableRuntimes: async () => ['codex'],
        ensureDefault,
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, details)!
    const result = await api.resources!.list({ market: true, existingDefinitions: true })
    expect(ensureDefault).not.toHaveBeenCalled()
    expect(result.agents).toMatchObject([
      {
        localTemplate: {
          name: 'Reviewer',
          prompt: 'Review the release',
          plugins: [{ id: 'checklist' }],
        },
      },
    ])
  })

  it('shares one default-Agent bootstrap across concurrent local resource reads', async () => {
    const pending = deferred<{
      id: string
      name: string
      displayName: string
      runtime: string
      status: string
      version: number
    }>()
    const ensureDefault = vi.fn(() => pending.promise)
    const detailServices = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: vi.fn().mockResolvedValue([]),
        listAvailableRuntimes: vi.fn().mockResolvedValue(['acp']),
        listEnvironments: vi.fn().mockResolvedValue([{ runtimes: ['acp'] }]),
        ensureDefault,
        create: vi.fn(),
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, detailServices)!

    const resources = api.resources!.list()
    const workspaceAgents = api.workspaces!.listAgents('wework-local-workspace')
    pending.resolve({
      id: 'LA-default',
      name: 'current-device-agent',
      displayName: '当前设备智能体',
      runtime: 'acp',
      status: 'active',
      version: 1,
    })

    await expect(Promise.all([resources, workspaceAgents])).resolves.toHaveLength(2)
    expect(ensureDefault).toHaveBeenCalledExactlyOnceWith(
      DEFAULT_WORK_ITEM_PROJECT_ID,
      expect.objectContaining({ runtime: 'acp' })
    )
  })

  it.each(['current-device-agent'])(
    'returns consistent edit and deletion controls for local Agent %s',
    async name => {
      const record = {
        id: 'LA-created',
        name,
        displayName: 'Manually added Agent',
        runtime: 'codex',
        status: 'active',
        version: 1,
      }
      const localProjectChatAgentApi = {
        list: vi.fn().mockResolvedValue([record]),
        create: vi.fn().mockResolvedValue(record),
        update: vi.fn().mockResolvedValue(record),
      }
      const details = {
        ...createLocalDetailServices(),
        localProjectChatAgentApi,
      } as unknown as ProjectSpaceDetailServices
      const api = createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, details)!
      const [listed] = await api.agents.list('local-project')

      expect(listed).toMatchObject({
        agent_id: name,
        name: record.displayName,
        can_edit: true,
        deletable: name !== 'current-device-agent',
      })
      await expect(api.agents.create('local-project', { name, runtime: 'codex' })).resolves.toEqual(
        listed
      )
      await expect(
        api.agents.update('local-project', record.id, {
          version: 1,
          displayName: record.displayName,
        })
      ).resolves.toEqual(listed)
    }
  )

  it('does not allow deleting the default local Agent', async () => {
    const archive = vi.fn()
    const update = vi.fn()
    const defaultAgent = {
      id: 'LA-default',
      name: 'current-device-agent',
      displayName: '当前设备智能体',
      runtime: 'codex',
      status: 'active',
      version: 1,
    }
    const detailServices = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: vi.fn().mockResolvedValue([defaultAgent]),
        listEnvironments: vi.fn().mockResolvedValue([]),
        ensureDefault: vi.fn(),
        create: vi.fn(),
        archive,
        update,
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, detailServices)!
    const [resource] = (await api.resources!.list()).agents

    await expect(api.resources!.removeAgent!(resource)).rejects.toThrow('默认本地智能体不能删除')
    await expect(
      api.agents.update('local-project', defaultAgent.id, {
        version: 1,
        status: 'archived',
      })
    ).rejects.toThrow('默认本地智能体不能停用')
    expect(archive).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('keeps local Agent resources local when cloud resource loading fails', async () => {
    const localAgent = {
      id: 'LA-local',
      name: '本地代码助手',
      capabilityDescription: '处理本地代码',
      systemPrompt: 'Work locally.',
      runtime: 'codex',
      status: 'active',
      executionDeviceId: 'local-device',
    }
    const defaultAgent = {
      ...localAgent,
      id: 'LA-default',
      name: 'current-device-agent',
      displayName: '当前设备智能体',
      executionPolicy: { mode: 'user_select' },
    }
    const detailServices = {
      ...createLocalDetailServices(),
      localProjectChatAgentApi: {
        list: vi.fn().mockResolvedValue([localAgent]),
        listAvailableRuntimes: vi.fn().mockResolvedValue(['codex']),
        listEnvironments: vi.fn().mockResolvedValue([{ runtimes: ['codex'] }]),
        ensureDefault: vi.fn(async () => defaultAgent),
        create: vi.fn(),
      },
    } as unknown as ProjectSpaceDetailServices
    const api = createWeworkPlatformApi(
      {
        workspaces: {},
        projects: {},
        resources: {
          list: vi.fn().mockRejectedValue(new Error('Cloud unavailable')),
        },
      } as unknown as SharedWorkspaceApi,
      createLocalWorkspaceApi(createLocalDeliveryApi(), 1, 'admin', null, detailServices)
    )

    await expect(api?.resources?.list()).resolves.toMatchObject({
      agents: [
        { id: 'LA-local', location: 'local', hasFixedDevice: true },
        { id: 'LA-default', location: 'local', deletable: false, hasFixedDevice: false },
      ],
    })
  })

  it('routes device resource actions to the matching settings destination', () => {
    expect(resolveDeviceResourceSettingsOptions('device:local', 'local')).toEqual({
      settingsPage: 'execution-environments',
    })
    expect(resolveDeviceResourceSettingsOptions('device:cloud', 'cloud')).toEqual({
      settingsPage: 'connections',
      autoOpenAddCloudDeviceDialog: false,
    })
    expect(resolveDeviceResourceSettingsOptions(undefined, 'local')).toEqual({
      settingsPage: 'execution-environments',
    })
  })

  it('keeps local project resource setup on the local API after creation', async () => {
    const listCloudMembers = vi.fn()
    const cloudApi = {
      workspaces: {},
      projects: {},
      members: {
        list: listCloudMembers,
      },
      agents: {},
    } as unknown as SharedWorkspaceApi
    const api = createWeworkPlatformApi(
      cloudApi,
      createLocalWorkspaceApi(
        createLocalDeliveryApi(),
        1,
        'admin',
        null,
        createLocalDetailServices()
      )
    )

    await expect(api?.members.list('local-project')).resolves.toEqual([
      expect.objectContaining({
        user_id: 1,
        user_name: 'admin',
        role: 'Owner',
      }),
    ])
    expect(listCloudMembers).not.toHaveBeenCalled()
  })

  it('routes local workspace overview snapshots to the local project API', async () => {
    const localDeliveryApi = createLocalDeliveryApi()
    const getCloudBoardSnapshot = vi.fn()
    const cloudApi = {
      workspaces: {},
      projects: {},
      issues: {
        getBoardSnapshot: getCloudBoardSnapshot,
      },
    } as unknown as SharedWorkspaceApi
    const api = createWeworkPlatformApi(
      cloudApi,
      createLocalWorkspaceApi(localDeliveryApi, 1, 'admin', null, createLocalDetailServices())
    )

    await expect(api?.issues.getBoardSnapshot('local-project')).resolves.toEqual(
      expect.objectContaining({ items: [] })
    )
    expect(localDeliveryApi.getBoardSnapshot).toHaveBeenCalledWith('local-project')
    expect(getCloudBoardSnapshot).not.toHaveBeenCalled()
  })

  it('routes local archived Issue reads and restores to the local project API', async () => {
    const localIssue = {
      id: 'local-issue',
      cloud_project_id: 'local-project',
    }
    const listArchivedLoopItems = vi.fn().mockResolvedValue({
      items: [localIssue],
      next_cursor: null,
    })
    const restoreLoopItem = vi.fn().mockResolvedValue({ items: [localIssue] })
    const localDeliveryApi = {
      ...createLocalDeliveryApi(),
      getLoopItem: vi.fn().mockResolvedValue(localIssue),
      listArchivedLoopItems,
      restoreLoopItem,
    } as unknown as LocalProjectSpaceApi
    const listCloudArchived = vi.fn()
    const restoreCloudIssue = vi.fn()
    const cloudApi = {
      workspaces: {},
      projects: {},
      issues: {
        listArchived: listCloudArchived,
        restore: restoreCloudIssue,
      },
    } as unknown as SharedWorkspaceApi
    const api = createWeworkPlatformApi(
      cloudApi,
      createLocalWorkspaceApi(localDeliveryApi, 1, 'admin', null, createLocalDetailServices())
    )

    await expect(api?.issues.listArchived('local-project')).resolves.toEqual({
      items: [expect.objectContaining({ id: 'local-issue' })],
      nextCursor: null,
    })
    await expect(api?.issues.restore('local-issue')).resolves.toEqual([
      expect.objectContaining({ id: 'local-issue' }),
    ])
    expect(listArchivedLoopItems).toHaveBeenCalledWith('local-project', undefined)
    expect(restoreLoopItem).toHaveBeenCalledWith('local-issue')
    expect(listCloudArchived).not.toHaveBeenCalled()
    expect(restoreCloudIssue).not.toHaveBeenCalled()
  })

  it('keeps local navigation projects available when the cloud project list fails', async () => {
    const listCloudProjects = vi.fn().mockRejectedValue(new Error('cloud unavailable'))
    const listCloudWorkspaces = vi.fn().mockRejectedValue(new Error('cloud unavailable'))
    const cloudApi = {
      workspaces: {
        list: listCloudWorkspaces,
      },
      projects: {
        list: listCloudProjects,
      },
    } as unknown as SharedWorkspaceApi
    const api = createWeworkPlatformApi(
      cloudApi,
      createLocalWorkspaceApi(
        createLocalDeliveryApi(),
        1,
        'admin',
        null,
        createLocalDetailServices()
      )
    )

    const [workspaces, projects] = await Promise.all([
      api!.workspaces!.list(),
      api!.projects.list(),
    ])

    expect(workspaces).toEqual([
      expect.objectContaining({
        id: 'wework-local-workspace',
        name: '个人分组',
      }),
    ])
    expect(projects).toEqual([
      expect.objectContaining({
        id: 'local-project',
        name: 'Local project',
        workspace_id: 'wework-local-workspace',
      }),
    ])
    expect(listCloudWorkspaces).toHaveBeenCalledWith()
    expect(listCloudProjects).toHaveBeenCalledWith()
  })

  it('filters the system My Tasks project from local and cloud collaboration lists', async () => {
    const localDeliveryApi = createLocalDeliveryApi()
    Object.assign(
      localDeliveryApi,
      projectRecords({
        items: [
          {
            id: 'default-work-items',
            project_key: 'WORK',
            name: '我的任务',
            project_store: 'local',
            metadata: { system_kind: 'default_work_items' },
          },
          {
            id: 'local-project',
            project_key: 'LOCAL',
            name: 'Local project',
            project_store: 'local',
          },
        ],
      })
    )
    const listCloudProjects = vi.fn().mockResolvedValue([
      {
        id: 'default-work-items',
        project_key: 'WORK',
        name: 'My Tasks',
        project_store: 'backend',
        metadata: { system_kind: 'default_work_items' },
      },
      {
        id: 'cloud-project',
        project_key: 'CLOUD',
        name: 'Cloud project',
        project_store: 'backend',
        workspace_id: 'cloud-workspace',
      },
    ])
    const api = createWeworkPlatformApi(
      {
        workspaces: {},
        projects: {
          list: listCloudProjects,
        },
      } as unknown as SharedWorkspaceApi,
      createLocalWorkspaceApi(localDeliveryApi, 1, 'admin', null, createLocalDetailServices())
    )

    await expect(api?.projects.list()).resolves.toEqual([
      expect.objectContaining({ id: 'local-project' }),
      expect.objectContaining({ id: 'cloud-project' }),
    ])
    await expect(api?.projects.list('wework-local-workspace')).resolves.toEqual([
      expect.objectContaining({ id: 'local-project' }),
    ])
    await expect(api?.workspaces?.get('wework-local-workspace')).resolves.toEqual(
      expect.objectContaining({ project_count: 1 })
    )
  })
})
