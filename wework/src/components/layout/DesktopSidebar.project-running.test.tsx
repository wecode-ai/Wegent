import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import '@/i18n'
import { buildRuntimeRemoteProjectStateId } from '@/lib/runtime-project-identity'
import {
  updateRuntimeWorkTask,
  updateRuntimeWorkTaskPinned,
} from '@/features/workbench/workbenchRuntimeHelpers'
import { preloadDefaultDshUiTestModules } from '@/test/setup.dom'
import type { DeviceInfo, ProjectWithTasks, RuntimeTaskSummary } from '@/types/api'
import { SteppedDotSpinner } from '@/components/common/SteppedDotSpinner'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { DesktopSidebar } from './DesktopSidebar'
import { createRuntimeSidebarProjectStatusSource } from './runtimeSidebarProjectStatus'
import {
  getVisibleRuntimeSidebarTaskItems,
  hasHiddenRuntimeSidebarTaskItems,
  type RuntimeSidebarTaskItem,
} from './runtimeTaskSidebarHelpers'

function localDevice(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    id: 1,
    device_id: 'local-device',
    name: 'Local Mac',
    status: 'online',
    is_default: true,
    device_type: 'local',
    bind_shell: 'claudecode',
    executor_version: '1.8.5',
    ...overrides,
  }
}

function project(overrides: Partial<ProjectWithTasks> = {}): ProjectWithTasks {
  return {
    id: 7,
    name: 'Wegent',
    tasks: [],
    ...overrides,
  }
}

function createSidebarProps(overrides: Partial<Parameters<typeof DesktopSidebar>[0]> = {}) {
  return {
    user: { id: 1, user_name: 'alice', email: 'alice@example.com' },
    projects: [project()],
    devices: [localDevice()],
    onNewChat: vi.fn(),
    onStartStandaloneChat: vi.fn(),
    onOpenSearch: vi.fn(),
    onSelectProject: vi.fn(),
    onStartNewProjectChat: vi.fn(),
    onUpdateProjectName: vi.fn(),
    onRemoveProject: vi.fn(),
    onGetDeviceHomeDirectory: vi.fn().mockResolvedValue('/Users/alice'),
    onListDeviceDirectories: vi.fn().mockResolvedValue([]),
    onCreateDeviceDirectory: vi.fn(),
    onCloneGitRepository: vi.fn(),
    onOpenSettings: vi.fn(),
    onLogout: vi.fn(),
    ...overrides,
  }
}

function runtimeTask(
  taskId: string,
  running: boolean,
  overrides: Partial<RuntimeTaskSummary> = {}
): RuntimeTaskSummary {
  return {
    taskId,
    workspacePath: '/repo/Wegent',
    title: 'Task ' + taskId,
    runtime: 'codex',
    running,
    updatedAt: '2026-09-15T15:08:35Z',
    ...overrides,
  }
}

function projectRuntimeWork(
  runningTaskIds: ReadonlySet<string>,
  extraTasks: RuntimeTaskSummary[] = []
) {
  const tasks = [
    runtimeTask('first', runningTaskIds.has('first')),
    runtimeTask('second', runningTaskIds.has('second')),
    ...extraTasks,
  ]
  return {
    projects: [
      {
        project: { id: 7, name: 'Wegent' },
        totalTasks: tasks.length,
        deviceWorkspaces: [
          {
            id: 91,
            deviceId: 'local-device',
            deviceName: 'Local Mac',
            deviceStatus: 'online',
            available: true,
            workspacePath: '/repo/Wegent',
            tasks,
          },
        ],
      },
    ],
    chats: [],
    totalTasks: tasks.length,
  }
}

type RuntimeWorkFixture = ReturnType<typeof projectRuntimeWork>

await preloadDefaultDshUiTestModules()

beforeEach(async () => {
  await preloadDefaultDshUiTestModules()
  localStorage.clear()
})

describe('DesktopSidebar running projects', () => {
  test('updates only projects containing the changed lifecycle or unread key', () => {
    const base = projectRuntimeWork(new Set()).projects[0]
    const workspace = base.deviceWorkspaces[0]
    const first = workspace.tasks[0]
    let historyReads = 0
    const history = Array.from({ length: 257 }, (_, index) => {
      const taskId = 'old-' + index
      const task = runtimeTask(taskId, false)
      Object.defineProperty(task, 'taskId', {
        get() {
          historyReads++
          return taskId
        },
      })
      return task
    })
    const main = {
      ...base,
      deviceWorkspaces: [
        { ...workspace, tasks: [first, ...history] },
        {
          ...workspace,
          id: 92,
          tasks: [{ ...first, status: 'waiting' }],
        },
      ],
    }
    const otherTasks = Array.from({ length: 300 }, (_, index) =>
      runtimeTask('other-' + index, true, { status: 'running' })
    )
    const other = {
      ...base,
      project: { id: 8, name: 'Other' },
      deviceWorkspaces: [{ ...workspace, tasks: otherTasks }],
    }
    const store = new RuntimeTaskLifecycleStore('sidebar-incremental-project-counts')
    const address = { deviceId: workspace.deviceId, taskId: first.taskId }
    store.batch(() => {
      store.syncRuntimeTask(address, first)
      for (const task of otherTasks)
        store.syncRuntimeTask({ deviceId: workspace.deviceId, taskId: task.taskId }, task)
    })
    let unreadKeys = new Set<string>()
    const unreadListeners = new Set<(keys: ReadonlySet<string>) => void>()
    const unreadSource = {
      getSnapshot: () => unreadKeys,
      subscribeKeyChanges(listener: (keys: ReadonlySet<string>) => void) {
        unreadListeners.add(listener)
        return () => {
          unreadListeners.delete(listener)
        }
      },
    }
    const changeUnread = (key: string, unread: boolean) => {
      unreadKeys = new Set(unreadKeys)
      if (unread) unreadKeys.add(key)
      else unreadKeys.delete(key)
      for (const listener of unreadListeners) listener(new Set([key]))
    }
    const source = createRuntimeSidebarProjectStatusSource([main, other], store, unreadSource)
    let stop = source.subscribe(() => {})
    try {
      const initial = source.getStatus(main)
      expect(initial).toMatchObject({ activeCount: 0, waitingCount: 1, unreadCount: 0 })
      const previousOther = source.getStatus(other)
      expect(previousOther.activeCount).toBe(300)
      expect(previousOther.runningTaskKeys.size).toBe(300)
      historyReads = 0
      const otherAddress = { deviceId: workspace.deviceId, taskId: otherTasks[0].taskId }
      store.syncRuntimeTask(otherAddress, {
        ...otherTasks[0],
        running: false,
        status: 'done',
        updatedAt: '2026-09-16T15:08:35Z',
      })
      const settledOther = source.getStatus(other)
      expect(settledOther.activeCount).toBe(299)
      expect(settledOther.runningTaskKeys.size).toBe(299)
      expect(settledOther.runningTaskKeys.has('local-device\0other-0')).toBe(false)
      expect(previousOther.runningTaskKeys.size).toBe(300)
      expect(previousOther.runningTaskKeys.has('local-device\0other-0')).toBe(true)
      changeUnread('local-device\0other-0', true)
      expect(source.getStatus(other).unreadCount).toBe(1)
      expect(source.getStatus(other).runningTaskKeys).toBe(settledOther.runningTaskKeys)
      expect(source.getStatus(main)).toBe(initial)
      expect(historyReads).toBe(0)

      store.syncRuntimeTask(address, {
        ...first,
        running: true,
        status: 'running',
        updatedAt: '2026-09-16T15:08:35Z',
      })
      const active = source.getStatus(main)
      expect(active.activeCount).toBe(1)
      expect([...active.runningTaskKeys]).toEqual(['local-device\0first'])
      store.userInputRequested(address)
      expect(source.getStatus(main)).toMatchObject({ activeCount: 0, waitingCount: 2 })
      expect(source.getStatus(main).runningTaskKeys).toBe(active.runningTaskKeys)
      store.userInputResponded(address)
      expect(source.getStatus(main)).toMatchObject({ activeCount: 1, waitingCount: 1 })
      changeUnread('local-device\0first', true)
      expect(source.getStatus(main).unreadCount).toBe(2)
      expect(source.getStatus(main).runningTaskKeys).toBe(active.runningTaskKeys)
      expect(source.countUnreadKeys(unreadKeys)(main)).toBe(2)
      expect(historyReads).toBe(0)

      stop()
      changeUnread('local-device\0first', false)
      stop = source.subscribe(() => {})
      expect(source.getStatus(main).unreadCount).toBe(0)
      const replacedOther = { ...other, deviceWorkspaces: [...other.deviceWorkspaces] }
      const nextSource = source.withProjects([main, replacedOther])
      expect(nextSource.getStatus(main)).toBe(source.getStatus(main))
      expect([...nextSource.getStatus(main).runningTaskKeys]).toEqual([
        ...source.getStatus(main).runningTaskKeys,
      ])
      expect(historyReads).toBe(0)
    } finally {
      stop()
    }
  })

  test('reuses project status indexes across point-summary replacements', () => {
    const base = projectRuntimeWork(new Set()).projects[0]
    const workspace = base.deviceWorkspaces[0]
    let historyReads = 0
    const history = Array.from({ length: 257 }, (_, index) => {
      const task = runtimeTask('history-' + index, false)
      const id = task.taskId
      Object.defineProperty(task, 'taskId', {
        get() {
          historyReads++
          return id
        },
      })
      return task
    })
    const first = runtimeTask('first', true)
    const main = { ...base, deviceWorkspaces: [{ ...workspace, tasks: [first, ...history] }] }
    const other = {
      ...base,
      project: { id: 8, name: 'Other' },
      deviceWorkspaces: [{ ...workspace, tasks: [runtimeTask('other', true)] }],
    }
    const work = { projects: [main, other], chats: [], totalTasks: history.length + 2 }
    const store = new RuntimeTaskLifecycleStore('sidebar-project-summary-replacements')
    const address = { deviceId: workspace.deviceId, taskId: first.taskId }
    store.syncRuntimeTask(address, first)
    store.syncRuntimeTask(
      { deviceId: workspace.deviceId, taskId: 'other' },
      other.deviceWorkspaces[0].tasks[0]
    )

    const source = createRuntimeSidebarProjectStatusSource(work.projects, store)
    const stop = source.subscribe(() => {})
    try {
      const initial = source.getStatus(main)
      const unchanged = source.getStatus(other)
      expect(unchanged.activeCount).toBe(1)
      // The first replacement establishes the shared task-location index.
      const renamed = updateRuntimeWorkTask(work, address, { title: 'New title' })
      historyReads = 0
      const renamedSource = source.withProjects(renamed.projects)
      expect(renamedSource.getStatus(renamed.projects[0])).toBe(initial)
      expect(renamedSource.getStatus(other)).toBe(unchanged)
      expect(historyReads).toBe(0)

      const waiting = updateRuntimeWorkTask(renamed, address, { status: 'waiting' })
      const waitingSource = renamedSource.withProjects(waiting.projects)
      expect(waitingSource.getStatus(waiting.projects[0])).toMatchObject({
        activeCount: 0,
        waitingCount: 1,
      })
      expect(waitingSource.getStatus(other)).toBe(unchanged)
      expect(source.getStatus(main)).toBe(initial)
      expect(historyReads).toBe(0)

      const pinned = updateRuntimeWorkTaskPinned(waiting, {
        deviceId: workspace.deviceId,
        threadId: 'first',
        pinned: true,
      })!
      historyReads = 0
      const pinnedSource = waitingSource.withProjects(pinned.projects)
      expect(pinnedSource.getStatus(pinned.projects[0])).toBe(
        waitingSource.getStatus(waiting.projects[0])
      )
      expect(historyReads).toBe(0)
      const updatedMetadata = {
        ...pinned.projects[0],
        deviceWorkspaces: pinned.projects[0].deviceWorkspaces.map(workspace => ({
          ...workspace,
          available: false,
        })),
      }
      expect(pinnedSource.withProjects([updatedMetadata, other]).getStatus(updatedMetadata)).toBe(
        pinnedSource.getStatus(pinned.projects[0])
      )
      expect(historyReads).toBe(0)

      const removed = waitingSource.withProjects([other])
      expect(removed.getStatus(other)).toBe(unchanged)
      expect(removed.getStatus(main).runningTaskKeys.size).toBe(0)
      const restored = removed.withProjects(waiting.projects)
      expect(restored.getStatus(waiting.projects[0])).toMatchObject({
        activeCount: 0,
        waitingCount: 1,
      })
      expect(historyReads).toBe(0)

      const replacement = updateRuntimeWorkTask(waiting, address, { taskId: 'replacement' })
      const replacementSource = waitingSource.withProjects(replacement.projects)
      expect(replacementSource.getStatus(replacement.projects[0]).runningTaskKeys.size).toBe(0)
      const settled = updateRuntimeWorkTask(
        replacement,
        { ...address, taskId: 'replacement' },
        { status: 'idle' }
      )
      // A new task identity invalidates the shared lookup index, not the status cache.
      historyReads = 0
      expect(
        replacementSource.withProjects(settled.projects).getStatus(settled.projects[0])
      ).toMatchObject({
        activeCount: 0,
        waitingCount: 0,
      })
      expect(historyReads).toBe(0)
    } finally {
      stop()
    }
  })

  test('keeps remote project references with the same native key independent', () => {
    const base = projectRuntimeWork(new Set()).projects[0]
    const remote = (hostId: string, id: number) => ({
      ...base,
      project: {
        ...base.project,
        id,
        key: 'shared-project',
        sidebarStateKey: buildRuntimeRemoteProjectStateId(hostId, 'shared-project'),
        stateDeviceId: 'viewer-device',
        ownerDeviceId: hostId,
      },
      deviceWorkspaces: [{ ...base.deviceWorkspaces[0], deviceId: hostId }],
    })
    const first = remote('host-a', 7)
    const second = remote('host-b', 8)
    const store = new RuntimeTaskLifecycleStore('sidebar-remote-project-references')
    const source = createRuntimeSidebarProjectStatusSource([first, second], store)
    const stop = source.subscribe(() => {})
    try {
      store.syncRuntimeTask(
        { deviceId: 'host-a', taskId: 'first' },
        { ...first.deviceWorkspaces[0].tasks[0], running: true, status: 'running' }
      )
      expect(source.getStatus(first).activeCount).toBe(1)
      expect(source.getStatus(second).activeCount).toBe(0)
      const revised = source.withProjects([{ ...first }, { ...second }])
      expect(revised.getStatus(first)).toBe(source.getStatus(first))
      expect(revised.getStatus(second)).toBe(source.getStatus(second))
    } finally {
      stop()
    }
  })

  test('catches up a project revision created during nested lifecycle publications', () => {
    const work = projectRuntimeWork(new Set())
    const project = work.projects[0]
    const workspace = project.deviceWorkspaces[0]
    const store = new RuntimeTaskLifecycleStore('sidebar-nested-publications')
    store.syncRuntimeWork(work)
    const source = createRuntimeSidebarProjectStatusSource(work.projects, store)
    const initial = source.getStatus(project)
    let nested = false
    const stopNested = store.subscribe(() => {
      if (nested) return
      nested = true
      store.syncRuntimeTask(
        { deviceId: workspace.deviceId, taskId: 'second' },
        { ...workspace.tasks[1], running: true, status: 'running' }
      )
    })
    let revised: ReturnType<typeof source.withProjects> | undefined
    const stop = source.subscribe(() => {
      revised ??= source.withProjects([{ ...project }])
    })
    try {
      store.syncRuntimeTask(
        { deviceId: workspace.deviceId, taskId: 'first' },
        { ...workspace.tasks[0], running: true, status: 'running' }
      )
      expect(revised).toBeDefined()
      const current = revised!
      const stopRevised = current.subscribe(() => {})
      try {
        expect(current.getStatus(project).activeCount).toBe(2)
        expect([...current.getStatus(project).runningTaskKeys].sort()).toEqual([
          'local-device\0first',
          'local-device\0second',
        ])
        expect(initial.activeCount).toBe(0)
      } finally {
        stopRevised()
      }
    } finally {
      stop()
      stopNested()
    }
  })

  test('updates old running tasks without reading the history on each status change', () => {
    const workspace = projectRuntimeWork(new Set()).projects[0].deviceWorkspaces[0]
    const remoteWorkspace = { ...workspace, deviceId: 'remote-device' }
    let historyReads = 0
    const history = Array.from({ length: 257 }, (_, index): RuntimeSidebarTaskItem => {
      const taskId = 'old-' + index
      const task = runtimeTask(taskId, false)
      Object.defineProperty(task, 'taskId', {
        get() {
          historyReads++
          return taskId
        },
      })
      return { workspace, task }
    })
    const pinned = { workspace, task: runtimeTask('pinned', false), pinned: true }
    const selected = { workspace, task: runtimeTask('selected', false) }
    const local = { workspace, task: runtimeTask('shared', false) }
    const queued = { workspace, task: runtimeTask('queued', false, { status: 'queued' }) }
    const remote = { workspace: remoteWorkspace, task: runtimeTask('shared', false) }
    const recent = {
      workspace,
      task: runtimeTask('recent', false, { updatedAt: '2026-10-15T15:08:35Z' }),
    }
    const items = [pinned, ...history, selected, local, queued, remote, recent]
    const initial = [pinned, ...history.slice(0, 5), selected]
    expect(
      getVisibleRuntimeSidebarTaskItems(items, 5, 'selected', new Set(['remote-device\0shared']))
    ).toEqual([...initial, queued, remote, recent])
    historyReads = 0
    const visible = getVisibleRuntimeSidebarTaskItems(
      items,
      5,
      'selected',
      new Set(['local-device\0shared', 'remote-device\0shared'])
    )
    expect(historyReads).toBeLessThanOrEqual(5)
    expect(visible).toEqual([...initial, local, queued, recent])
    expect(hasHiddenRuntimeSidebarTaskItems(items, visible)).toBe(true)
    const allRunning = new Set(
      [...history, local, remote].map(item => `${item.workspace.deviceId}\0${item.task.taskId}`)
    )
    expect(getVisibleRuntimeSidebarTaskItems(items, 5, 'selected', allRunning)).toEqual([
      pinned,
      ...history,
      selected,
      local,
      queued,
      recent,
    ])
    expect(
      hasHiddenRuntimeSidebarTaskItems(
        items,
        getVisibleRuntimeSidebarTaskItems(items, items.length)
      )
    ).toBe(false)
  })

  test('keeps a shared phase across StrictMode, later mounts and reconstructed animations', () => {
    const originalGetAnimations = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getAnimations'
    )
    const animationsByFrame = new WeakMap<Element, Animation>()
    vi.stubGlobal('IntersectionObserver', undefined)
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value(this: Element) {
        if (!this.hasAttribute('data-stepped-dot-frames')) return []
        const animation =
          animationsByFrame.get(this) ??
          ({
            animationName: 'wework-stepped-dot-frames',
            currentTime: 0,
            startTime: null,
          } as unknown as Animation)
        animationsByFrame.set(this, animation)
        return [animation]
      },
    })

    try {
      const view = render(
        <StrictMode>
          <SteppedDotSpinner key="first" data-testid="strict-mode-spinner" />
        </StrictMode>
      )
      const frame = screen
        .getByTestId('strict-mode-spinner')
        .querySelector<HTMLElement>('[data-stepped-dot-frames]')!
      try {
        const [animation] = frame.getAnimations()
        expect(frame).toHaveAttribute('data-animation-running', 'true')
        expect(animation.startTime).toBe(0)

        view.rerender(
          <StrictMode>
            <SteppedDotSpinner key="first" data-testid="strict-mode-spinner" />
            <SteppedDotSpinner key="second" data-testid="later-spinner" />
          </StrictMode>
        )
        const laterFrame = screen
          .getByTestId('later-spinner')
          .querySelector<HTMLElement>('[data-stepped-dot-frames]')!
        expect(laterFrame).toHaveAttribute('data-animation-running', 'true')
        expect(laterFrame.getAnimations()[0].startTime).toBe(animation.startTime)

        animationsByFrame.delete(laterFrame)
        // React uses the WebKit event name when JSDOM lacks AnimationEvent.
        fireEvent(laterFrame, new Event('webkitAnimationStart', { bubbles: true }))
        expect(laterFrame.getAnimations()[0].startTime).toBe(animation.startTime)
      } finally {
        view.unmount()
      }
      expect(frame).toHaveAttribute('data-animation-running', 'false')
    } finally {
      if (originalGetAnimations) {
        Object.defineProperty(Element.prototype, 'getAnimations', originalGetAnimations)
      } else {
        Reflect.deleteProperty(Element.prototype, 'getAnimations')
      }
      vi.unstubAllGlobals()
    }
  })

  test('shows one spinner only when a project with running tasks is collapsed', async () => {
    localStorage.setItem('wework.desktop.sidebar.expandedProjectIds.1', '[7]')
    const initialRuntimeWork = projectRuntimeWork(new Set())
    const props = createSidebarProps({ projects: [], runtimeWork: initialRuntimeWork })
    const lifecycleStore = new RuntimeTaskLifecycleStore('desktop-sidebar-running-project-test')
    lifecycleStore.syncRuntimeWork(initialRuntimeWork)
    const renderTree = (runtimeWork: RuntimeWorkFixture) => (
      <RuntimeTaskLifecycleProvider store={lifecycleStore}>
        <DesktopSidebar {...props} runtimeWork={runtimeWork} />
      </RuntimeTaskLifecycleProvider>
    )
    const view = render(renderTree(initialRuntimeWork))
    const projectButton = screen.getByTestId('project-item-button')
    const taskPanel = screen.getByTestId('project-local-tasks-panel-7')

    expect(projectButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()

    const oneRunning = projectRuntimeWork(new Set(['first']))
    act(() => lifecycleStore.syncRuntimeWork(oneRunning))
    view.rerender(renderTree(oneRunning))
    expect(await screen.findByTestId('runtime-local-task-running-first')).toBeVisible()
    expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()
    expect(projectButton).toHaveAttribute('aria-expanded', 'true')
    expect(taskPanel).toHaveAttribute('aria-hidden', 'false')

    await userEvent.click(projectButton)
    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'false'))
    expect(taskPanel).toHaveAttribute('aria-hidden', 'true')
    const status = screen.getByTestId('project-running-status-7')
    expect(status).toBeVisible()
    expect(status).toHaveAccessibleName('有任务运行中')
    expect(status).toHaveAttribute('data-tooltip-label', '有任务运行中')
    expect(status).toHaveTextContent(/^$/)
    expect(status.querySelectorAll('[data-stepped-dot-spinner]')).toHaveLength(1)
    expect(status.querySelectorAll('[data-stepped-dot]')).toHaveLength(4)

    const twoRunning = projectRuntimeWork(new Set(['first', 'second']))
    act(() => lifecycleStore.syncRuntimeWork(twoRunning))
    view.rerender(renderTree(twoRunning))
    const concurrentStatus = screen.getByTestId('project-running-status-7')
    expect(concurrentStatus).toBeVisible()
    expect(concurrentStatus).toHaveTextContent(/^$/)
    expect(concurrentStatus.querySelectorAll('[data-stepped-dot-spinner]')).toHaveLength(1)
    expect(concurrentStatus.querySelectorAll('[data-stepped-dot]')).toHaveLength(4)
    expect(projectButton).toHaveAttribute('aria-expanded', 'false')
    expect(taskPanel).toHaveAttribute('aria-hidden', 'true')

    await userEvent.click(projectButton)
    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'true'))
    expect(taskPanel).toHaveAttribute('aria-hidden', 'false')
    expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()
    expect(screen.getByTestId('runtime-local-task-running-first')).toBeVisible()
    expect(screen.getByTestId('runtime-local-task-running-second')).toBeVisible()

    await userEvent.click(projectButton)
    expect(projectButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('project-running-status-7')).toBeVisible()

    const remainingRunning = projectRuntimeWork(new Set(['second']))
    act(() => lifecycleStore.syncRuntimeWork(remainingRunning))
    view.rerender(renderTree(remainingRunning))
    expect(screen.getByTestId('project-running-status-7')).toBeVisible()

    const idle = projectRuntimeWork(new Set())
    act(() => lifecycleStore.syncRuntimeWork(idle))
    view.rerender(renderTree(idle))
    await waitFor(() =>
      expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()
    )
    expect(projectButton).toHaveAttribute('aria-expanded', 'false')
  })

  test('counts waiting tasks only once while another task is running', async () => {
    const runtimeWork = projectRuntimeWork(new Set(['first']), [
      runtimeTask('approval', true, {
        runtime: 'acp',
        interactionStatus: 'waitingForUserInput',
      }),
    ])
    const props = createSidebarProps({ projects: [], runtimeWork })
    const lifecycleStore = new RuntimeTaskLifecycleStore('desktop-sidebar-waiting-project-test')
    lifecycleStore.syncRuntimeWork(runtimeWork)
    render(
      <RuntimeTaskLifecycleProvider store={lifecycleStore}>
        <DesktopSidebar {...props} />
      </RuntimeTaskLifecycleProvider>
    )

    const projectButton = screen.getByTestId('project-item-button')
    await userEvent.hover(projectButton)
    const card = await screen.findByTestId('project-hover-card-content-7')
    expect(card).toHaveTextContent('1 个等待中')
    expect(card).toHaveTextContent('1 个运行中')
    expect(card).not.toHaveTextContent('2 个运行中')
  })

  test('ignores hidden stand-in memory review tasks in the collapsed project', () => {
    const memoryReview = runtimeTask('memory-review', true, {
      runtimeHandle: { origin: { type: 'stand_in_schedule', memoryReview: true } },
    })
    const runtimeWork = projectRuntimeWork(new Set(), [memoryReview])
    const props = createSidebarProps({ projects: [], runtimeWork })
    const lifecycleStore = new RuntimeTaskLifecycleStore('desktop-sidebar-hidden-review-test')
    lifecycleStore.syncRuntimeWork(runtimeWork)
    render(
      <RuntimeTaskLifecycleProvider store={lifecycleStore}>
        <DesktopSidebar {...props} runtimeWork={runtimeWork} />
      </RuntimeTaskLifecycleProvider>
    )

    expect(screen.getByTestId('project-item-button')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()
  })
})
