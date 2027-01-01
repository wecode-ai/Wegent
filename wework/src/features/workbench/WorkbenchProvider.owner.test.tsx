import { Activity, useContext } from 'react'
import { WorkspaceTabsSessionContext } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { createWorkspaceTabsSession } from '@/features/workspace-tabs/workspaceTabsSession'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { createCollaborationTranslator } from '@wegent/collaboration'
import { GitAccountConfigurationButton } from '@wegent/collaboration/controls'
import { useToolInteractionServices } from '@wegent/collaboration/conversation'
import { LOCAL_USER } from '@/api/local/localSession'
import {
  CloudConnectionContext,
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'
import type { RuntimeWorkListResponse } from '@/types/api'
import { WorkbenchProvider, type WorkbenchServices } from './WorkbenchProvider'
import { createWorkbenchDataRefreshSource } from './workbenchDataRefreshSource'
import { createExecutorClientForWorkbenchServices } from './workbenchServices'
import { createWorkbenchSessionState } from './workbenchSessionState'
import {
  RuntimeTaskLifecycleStore,
  useRuntimeTaskLifecycleStore,
  useRuntimeTaskSummaryResolver,
} from './runtimeTaskLifecycle'
import { useWorkbench } from './useWorkbench'
import { TaskHomeContext } from './workbenchContexts'
import { TaskHomeProvider } from './WorkbenchContextProviders'
import { useFirstUseGuide } from '@/features/discovery/useFirstUseGuide'

const ADDRESS = { deviceId: 'same-device', taskId: 'same-task', workspacePath: '/workspace' }
const EMPTY_WORK: RuntimeWorkListResponse = { projects: [], chats: [], totalTasks: 0 }
const OWNER_A_WORK: RuntimeWorkListResponse = {
  projects: [],
  chats: [
    {
      deviceId: ADDRESS.deviceId,
      workspacePath: ADDRESS.workspacePath,
      workspaceKind: 'chat',
      tasks: [
        {
          taskId: ADDRESS.taskId,
          workspacePath: ADDRESS.workspacePath,
          title: 'Owner A private task',
          runtime: 'codex',
          threadId: 'owner-a-thread',
          modelSelection: { modelName: 'owner-a-model', modelType: 'runtime' },
        },
      ],
    },
  ],
  totalTasks: 1,
}

function connection(
  userId: number,
  apiBaseUrl: string,
  token = 'initial'
): CloudConnectionContextValue {
  return {
    ...DISCONNECTED_STATE,
    user: { id: userId, user_name: `owner-${userId}`, email: `${userId}@example.com` },
    apiBaseUrl,
    token,
    isConnected: true,
    serviceKey: `${apiBaseUrl}:${userId}:${token}`,
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
  }
}

function services(work: RuntimeWorkListResponse): WorkbenchServices {
  return {
    teamApi: { listTeams: vi.fn().mockResolvedValue([]) },
    modelApi: { listModels: vi.fn().mockResolvedValue({ data: [] }) },
    skillApi: {
      listSkills: vi.fn().mockResolvedValue([]),
      getTeamSkills: vi.fn().mockResolvedValue({ skills: [], preload_skills: [] }),
    },
    projectApi: { listProjects: vi.fn().mockResolvedValue({ items: [] }) },
    taskApi: {},
    deviceApi: {
      listDevices: vi.fn().mockResolvedValue([
        {
          id: 1,
          device_id: ADDRESS.deviceId,
          name: 'Local',
          status: 'online',
          device_type: 'local',
          is_default: true,
        },
      ]),
      listSkills: vi.fn().mockResolvedValue([]),
    },
    runtimeWorkApi: { listRuntimeWork: vi.fn().mockResolvedValue(work) },
    chatStream: { subscribe: vi.fn(() => vi.fn()) },
  } as unknown as WorkbenchServices
}

function setup() {
  const firstServices = services(OWNER_A_WORK)
  const nextServices = services(EMPTY_WORK)
  let currentStore: RuntimeTaskLifecycleStore | undefined
  function Probe() {
    const { state } = useWorkbench()
    const history = useContext(TaskHomeContext)?.inventory
    const toolServices = useToolInteractionServices()
    currentStore = useRuntimeTaskLifecycleStore()
    const resolveTask = useRuntimeTaskSummaryResolver(state.runtimeWork)
    return (
      <>
        <output data-testid="owner-ready">{`${state.user?.id}:${state.runtimeWorkLoad.phase}:${state.runtimeWork?.totalTasks}`}</output>
        <output data-testid="owner-summary">{resolveTask(ADDRESS)?.title ?? 'none'}</output>
        <output data-testid="owner-task-history">{history}</output>
        <output data-testid="owner-question-renderer">
          {String(Boolean(toolServices.renderRequestUserInput))}
        </output>
        <GitAccountConfigurationButton
          failure={{
            code: 'credentials-required',
            domain: 'git.example',
            message: 'Git credentials are missing',
          }}
          translate={createCollaborationTranslator('en')}
          testId="owner-configure-git"
        />
      </>
    )
  }
  const tree = (
    cloud: CloudConnectionContextValue,
    workbenchServices: WorkbenchServices,
    store?: RuntimeTaskLifecycleStore,
    workspaceTabId?: string
  ) => (
    <CloudConnectionContext.Provider value={cloud}>
      <WorkbenchProvider
        user={LOCAL_USER}
        services={workbenchServices}
        lifecycleStore={store}
        workspaceTabId={workspaceTabId}
        loadTaskComposerCatalogs={false}
        syncRemoteProjects={false}
        debugSnapshotEnabled={false}
        publishDebugSnapshots={false}
      >
        <Probe />
      </WorkbenchProvider>
    </CloudConnectionContext.Provider>
  )
  return { firstServices, nextServices, tree, store: () => currentStore! }
}

describe('workbench lifecycle ownership', () => {
  test('keeps an open guide through project selection but ends it on entering a task', () => {
    function Launcher() {
      const session = useContext(TaskHomeContext)!
      const guide = useFirstUseGuide('guide.session', session, undefined)
      return (
        <button aria-expanded={guide.expanded} onClick={guide.toggle}>
          Guide
        </button>
      )
    }
    const tab = (pane: string) => (
      <TaskHomeProvider ready total={0} inTask={pane === 'task' || pane === 'split'}>
        {pane !== 'task' && <Launcher key={pane} />}
      </TaskHomeProvider>
    )
    const { rerender } = render(tab('blank'))
    const toggle = () => screen.getByRole('button', { name: 'Guide' })
    fireEvent.click(toggle())
    rerender(tab('project'))
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    rerender(tab('task'))
    rerender(tab('next'))
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    rerender(tab('split'))
    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    localStorage.removeItem('guide.session')
  })

  test('publishes queued creations despite a work event and busy background probes', async () => {
    const local = services(EMPTY_WORK)
    const read = vi.mocked(local.runtimeWorkApi!.listRuntimeWork)
    const stateSource = createWorkbenchSessionState(
      LOCAL_USER,
      new RuntimeTaskLifecycleStore('creation-confirmation'),
      true
    )
    const options = {
      user: LOCAL_USER,
      services: local,
      executorClient: createExecutorClientForWorkbenchServices(local),
      stateSource,
    }
    const source = createWorkbenchDataRefreshSource(options)
    const first = Promise.withResolvers<RuntimeWorkListResponse>()
    const passive = Promise.withResolvers<RuntimeWorkListResponse>()
    const confirm = () =>
      source.commands.refreshWorkLists({ priority: 'foreground', refreshDevices: false })
    try {
      source.setViewActive(true, false)
      source.observe(options)
      await vi.waitFor(() =>
        expect(stateSource.getSnapshot().state.runtimeWorkLoad.phase).toBe('ready')
      )
      read
        .mockClear()
        .mockReturnValueOnce(first.promise)
        .mockImplementation(request =>
          request?.priority === 'foreground' ? Promise.resolve(OWNER_A_WORK) : passive.promise
        )
      const started = confirm()
      await Promise.resolve()
      const queued = confirm()
      const changed = source.invalidateWork()
      await Promise.resolve()
      first.resolve(EMPTY_WORK)
      await Promise.all([started, queued])
      expect(stateSource.getSnapshot().state.runtimeWork?.totalTasks).toBe(1)
      expect(read).toHaveBeenCalledTimes(2)
      passive.resolve(EMPTY_WORK)
      await changed
      await source.invalidateWork()
      expect(stateSource.getSnapshot().state.runtimeWork?.totalTasks).toBe(0)
    } finally {
      first.resolve(EMPTY_WORK)
      passive.resolve(EMPTY_WORK)
      source.stop()
    }
  })

  test('keeps the accepted inventory read when the tab hides before it completes', async () => {
    const fixture = setup()
    const tabs = createWorkspaceTabsSession({
      storageScope: 'delayed-inventory',
      pathname: '/',
      search: '',
      restoreSessionTabs: false,
      labels: {
        task: 'Task',
        board: 'Board',
        agent: 'Agent',
        auxiliary: 'More',
        auxiliaryRoutes: {},
      },
    })
    const tabId = tabs.getSnapshot().activeTabId
    const cloud = connection(7, 'https://backend-a.example/api')
    const read = vi.mocked(fixture.firstServices.runtimeWorkApi!.listRuntimeWork)
    let changed: import('@/stream/chatStream').ChatStreamHandlers['onRuntimeWorkChanged']
    vi.mocked(fixture.firstServices.chatStream.subscribe).mockImplementation(handlers => {
      if (handlers.onRuntimeWorkChanged) changed = handlers.onRuntimeWorkChanged
      return () => {}
    })
    const pending = Promise.withResolvers<RuntimeWorkListResponse>()
    read.mockReturnValueOnce(pending.promise)
    const panel = (mode: 'visible' | 'hidden') => (
      <WorkspaceTabsSessionContext.Provider value={tabs}>
        <Activity mode={mode}>
          {fixture.tree(cloud, fixture.firstServices, undefined, tabId)}
        </Activity>
      </WorkspaceTabsSessionContext.Provider>
    )
    const view = render(panel('visible'))
    const other = tabs.getSnapshot().tabs.find(tab => tab.id !== tabId)!
    const switchTab = (mode: 'visible' | 'hidden') => {
      act(() => tabs.dispatch({ type: 'select', tabId: mode === 'visible' ? tabId : other.id }))
      view.rerender(panel(mode))
    }
    await waitFor(() => expect(read).toHaveBeenCalledOnce())
    switchTab('hidden')
    await act(async () => pending.resolve(OWNER_A_WORK))
    switchTab('visible')
    await waitFor(() =>
      expect(screen.getByTestId('owner-summary')).toHaveTextContent('Owner A private task')
    )
    expect(read).toHaveBeenCalledOnce()

    // Native tabs keep their effects attached while another tab owns the window.
    act(() => tabs.dispatch({ type: 'select', tabId: other.id }))
    read.mockResolvedValueOnce(EMPTY_WORK)
    await act(async () => {
      changed?.(ADDRESS)
      changed?.(ADDRESS)
    })
    expect(read).toHaveBeenCalledOnce()
    switchTab('visible')
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:0'))
    expect(read).toHaveBeenCalledTimes(2)

    const stale = Promise.withResolvers<RuntimeWorkListResponse>()
    read.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('offline'))
    await act(async () => changed?.(ADDRESS))
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
    switchTab('hidden')
    await act(async () => {
      changed?.(ADDRESS)
      stale.resolve(OWNER_A_WORK)
    })
    switchTab('visible')
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:error:0'))
    switchTab('hidden')
    switchTab('visible')
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:1'))
  })

  test('keeps Git recovery and question discussion scoped to the owned workbench', async () => {
    const fixture = setup()
    const active = {
      ...connection(7, 'https://backend-a.example/api'),
      webUrl: 'https://cloud-a.example',
    }
    const view = render(fixture.tree(active, fixture.firstServices))
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:1'))
    expect(screen.getByTestId('owner-configure-git')).toBeInTheDocument()
    expect(screen.getByTestId('owner-question-renderer')).toHaveTextContent('true')

    view.rerender(
      fixture.tree(
        { ...active, status: 'expired', isConnected: false, token: null, serviceKey: 'expired' },
        fixture.nextServices
      )
    )
    await waitFor(() =>
      expect(screen.getByTestId('owner-ready')).toHaveTextContent(`${LOCAL_USER.id}:ready:0`)
    )
    expect(screen.queryByTestId('owner-configure-git')).not.toBeInTheDocument()
    expect(screen.getByTestId('owner-question-renderer')).toHaveTextContent('true')
  })

  test('rebuilds the local workbench when cloud credentials expire with reconnect metadata retained', async () => {
    const fixture = setup()
    const active = connection(7, 'https://backend-a.example/api')
    const view = render(fixture.tree(active, fixture.firstServices))
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:1'))
    expect(screen.getByTestId('owner-summary')).toHaveTextContent('Owner A private task')

    view.rerender(
      fixture.tree(
        { ...active, status: 'expired', isConnected: false, token: null, serviceKey: 'expired' },
        fixture.nextServices
      )
    )
    await waitFor(() =>
      expect(screen.getByTestId('owner-ready')).toHaveTextContent(`${LOCAL_USER.id}:ready:0`)
    )
    expect(screen.getByTestId('owner-summary')).toHaveTextContent(/^none$/)
  })

  test.each([
    ['account', 8, 'https://backend-a.example/api'],
    ['backend', 7, 'https://backend-b.example/api'],
  ] as const)(
    'does not resolve a previous %s owner task from the fallback store',
    async (_kind, nextUser, nextBackend) => {
      const fixture = setup()
      const view = render(
        fixture.tree(connection(7, 'https://backend-a.example/api'), fixture.firstServices)
      )
      await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:1'))
      expect(screen.getByTestId('owner-summary')).toHaveTextContent('Owner A private task')

      view.rerender(fixture.tree(connection(nextUser, nextBackend), fixture.nextServices))
      await waitFor(() =>
        expect(screen.getByTestId('owner-ready')).toHaveTextContent(`${nextUser}:ready:0`)
      )
      expect(screen.getByTestId('owner-summary')).toHaveTextContent(/^none$/)
    }
  )

  test('does not seed a new owner shared store from the old reducer snapshot', async () => {
    const fixture = setup()
    const previousStore = new RuntimeTaskLifecycleStore('backend-a:7')
    const nextStore = new RuntimeTaskLifecycleStore('backend-b:7')
    const view = render(
      fixture.tree(
        connection(7, 'https://backend-a.example/api'),
        fixture.firstServices,
        previousStore
      )
    )
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:1'))
    expect(previousStore.getTask(ADDRESS)?.task?.threadId).toBe('owner-a-thread')

    view.rerender(
      fixture.tree(connection(7, 'https://backend-b.example/api'), fixture.nextServices, nextStore)
    )
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:0'))
    expect(nextStore.getTask(ADDRESS)).toBeNull()
    expect(screen.getByTestId('owner-task-history')).toHaveTextContent('empty')
    expect(screen.getByTestId('owner-summary')).toHaveTextContent(/^none$/)
  })

  test('retains an unlisted task in the same owner store across token replacement', async () => {
    const fixture = setup()
    const sharedStore = new RuntimeTaskLifecycleStore('backend-a:7')
    const view = render(
      fixture.tree(
        connection(7, 'https://backend-a.example/api'),
        fixture.firstServices,
        sharedStore
      )
    )
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:1'))
    const previousStore = fixture.store()

    view.rerender(
      fixture.tree(
        connection(7, 'https://backend-a.example/api', 'refreshed'),
        fixture.nextServices,
        sharedStore
      )
    )
    await waitFor(() => expect(screen.getByTestId('owner-ready')).toHaveTextContent('7:ready:0'))
    expect(fixture.store()).toBe(previousStore)
    expect(screen.getByTestId('owner-task-history')).toHaveTextContent('populated')
    expect(screen.getByTestId('owner-summary')).toHaveTextContent('Owner A private task')
    expect(sharedStore.getTask(ADDRESS)?.task?.modelSelection?.modelName).toBe('owner-a-model')
  })
})
