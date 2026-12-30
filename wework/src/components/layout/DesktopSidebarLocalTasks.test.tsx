import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import '@/i18n'
import { RuntimeTaskLifecycleProvider } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleProvider'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import type {
  DeviceInfo,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
  User,
} from '@/types/api'
import { DesktopSidebar } from './DesktopSidebar'
import type { DesktopSidebarProps } from './desktopSidebarTypes'

const NOW = Date.now()
const todayStart = (() => {
  const date = new Date(NOW)
  date.setHours(0, 0, 0, 0)
  return date
})()

function localDayTime(offsetDays: number, endOfDay = false) {
  const date = new Date(todayStart)
  date.setDate(date.getDate() + offsetDays)
  if (endOfDay) date.setHours(23, 59, 59, 999)
  return date.getTime()
}

const DEVICE = {
  id: 1,
  device_id: 'local-device',
  name: 'Local',
  status: 'online',
  device_type: 'local',
  executor_version: '1.8.5',
} as DeviceInfo

function makeTask(
  taskId: string,
  options: Partial<RuntimeTaskSummary> & {
    title?: string
    recencyAt?: string | number | null
  } = {}
): RuntimeTaskSummary {
  const { title, ...rest } = options
  return {
    taskId,
    threadId: `thread-${taskId}`,
    title: title ?? taskId,
    runtime: 'codex',
    workspacePath: '/workspace/chats',
    workspaceKind: 'chat',
    status: 'done',
    running: false,
    recencyAt: NOW - 60_000,
    ...rest,
  }
}

function makeRuntimeWork(tasks: RuntimeTaskSummary[]): RuntimeWorkListResponse {
  return {
    projects: [],
    chats: [
      {
        deviceId: DEVICE.device_id,
        available: true,
        workspacePath: '/workspace/chats',
        workspaceKind: 'chat',
        tasks,
      },
    ],
    totalTasks: tasks.length,
  }
}

function renderSidebar(
  tasks: RuntimeTaskSummary[],
  options: {
    currentRuntimeTask?: RuntimeTaskAddress | null
    user?: User
    onReorderRuntimeProjectTasks?: DesktopSidebarProps['onReorderRuntimeProjectTasks']
  } = {}
) {
  const runtimeWork = makeRuntimeWork(tasks)
  const store = new RuntimeTaskLifecycleStore(options.user?.id ?? 101)
  store.syncDevices([DEVICE])
  store.syncRuntimeWork(runtimeWork)
  const noop = () => undefined
  const props: DesktopSidebarProps = {
    user: options.user ?? { id: 101, user_name: 'tester', email: '' },
    projects: [],
    devices: [DEVICE],
    registeredDeviceNames: new Map(),
    runtimeWork,
    currentRuntimeTask: options.currentRuntimeTask ?? null,
    onNewChat: noop,
    onStartStandaloneChat: noop,
    onStartNewProjectChat: noop,
    onUpdateProjectName: async () => undefined,
    onRemoveProject: async () => undefined,
    onGetDeviceHomeDirectory: async () => '/home/tester',
    onListDeviceDirectories: async () => [],
    onCreateDeviceDirectory: async () => undefined,
    onOpenSettings: noop,
    onLogout: noop,
    onReorderRuntimeProjectTasks: options.onReorderRuntimeProjectTasks,
  }
  const view = render(
    <RuntimeTaskLifecycleProvider store={store}>
      <DesktopSidebar {...props} />
    </RuntimeTaskLifecycleProvider>
  )
  return { ...view, store, props, runtimeWork }
}

function localTaskRowIds() {
  const list = screen.getByTestId('task-list-local-device')
  return within(list)
    .queryAllByTestId(/^runtime-local-task-row-/)
    .map(element => element.getAttribute('data-testid')!.replace('runtime-local-task-row-', ''))
}

describe('DesktopSidebar local task controls', () => {
  test('does not render preview controls for five or fewer local tasks', () => {
    renderSidebar(
      Array.from({ length: 5 }, (_, index) =>
        makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
      )
    )
    expect(localTaskRowIds()).toHaveLength(5)
    expect(screen.queryByTestId('runtime-chat-tasks-expand')).not.toBeInTheDocument()
    expect(screen.queryByTestId('runtime-chat-tasks-collapse')).not.toBeInTheDocument()
  })

  test('reveals the sixth local task and supports collapsing to five', async () => {
    const user = userEvent.setup()
    renderSidebar(
      Array.from({ length: 6 }, (_, index) =>
        makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
      )
    )
    expect(localTaskRowIds()).toHaveLength(5)
    await user.click(screen.getByTestId('runtime-chat-tasks-expand'))
    expect(localTaskRowIds()).toHaveLength(6)
    expect(screen.queryByTestId('runtime-chat-tasks-expand')).not.toBeInTheDocument()
    expect(screen.getByTestId('runtime-chat-tasks-collapse')).toBeInTheDocument()
    await user.click(screen.getByTestId('runtime-chat-tasks-collapse'))
    expect(localTaskRowIds()).toHaveLength(5)
  })

  test('promotes a hidden local task as soon as its lifecycle status becomes running', async () => {
    const tasks = Array.from({ length: 6 }, (_, index) =>
      makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    const { store } = renderSidebar(tasks)
    expect(screen.queryByTestId('runtime-local-task-row-task-6')).not.toBeInTheDocument()

    const runningTasks = tasks.map((task, index) =>
      index === 5 ? makeTask('task-6', { sidebarOrder: 6, status: 'running', running: true }) : task
    )
    act(() => {
      store.syncRuntimeWork(makeRuntimeWork(runningTasks))
    })

    expect(await screen.findByTestId('runtime-local-task-row-task-6')).toBeInTheDocument()
  })

  test('previews local tasks with show-more and collapse controls', async () => {
    const user = userEvent.setup()
    const tasks = Array.from({ length: 22 }, (_, index) =>
      makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    renderSidebar(tasks)

    expect(localTaskRowIds()).toEqual(['task-1', 'task-2', 'task-3', 'task-4', 'task-5'])
    expect(screen.getByTestId('runtime-chat-tasks-expand')).toBeInTheDocument()
    expect(screen.queryByTestId('runtime-chat-tasks-collapse')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('runtime-chat-tasks-expand'))
    expect(localTaskRowIds()).toHaveLength(15)
    expect(screen.getByTestId('runtime-chat-tasks-expand')).toBeInTheDocument()

    await user.click(screen.getByTestId('runtime-chat-tasks-expand'))
    expect(localTaskRowIds()).toHaveLength(22)
    expect(screen.queryByTestId('runtime-chat-tasks-expand')).not.toBeInTheDocument()
    expect(screen.getByTestId('runtime-chat-tasks-collapse')).toBeInTheDocument()

    await user.click(screen.getByTestId('runtime-chat-tasks-collapse'))
    expect(localTaskRowIds()).toEqual(['task-1', 'task-2', 'task-3', 'task-4', 'task-5'])
    expect(screen.getByTestId('runtime-chat-tasks-expand')).toBeInTheDocument()
  })

  test('keeps pinned, running, queued, waiting, and selected tasks visible beyond preview', () => {
    const tasks = Array.from({ length: 12 }, (_, index) =>
      makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    tasks[7] = makeTask('task-8-running', {
      sidebarOrder: 8,
      status: 'running',
      running: true,
    })
    tasks[8] = makeTask('task-9-queued', {
      sidebarOrder: 9,
      status: 'queued',
      queuePosition: 1,
    })
    tasks[9] = makeTask('task-10-waiting', {
      sidebarOrder: 10,
      status: 'running',
      running: true,
      interactionStatus: 'waitingForUserInput',
    })
    tasks[10] = makeTask('task-11-pinned', {
      sidebarOrder: 11,
      pinned: true,
      pinnedOrder: 1,
    })
    const selectedTask = tasks[11]!
    renderSidebar(tasks, {
      currentRuntimeTask: {
        deviceId: DEVICE.device_id,
        taskId: selectedTask.taskId,
        workspacePath: selectedTask.workspacePath,
      },
    })

    const visibleIds = localTaskRowIds()
    expect(visibleIds).toEqual(
      expect.arrayContaining([
        'task-1',
        'task-2',
        'task-3',
        'task-4',
        'task-5',
        'task-8-running',
        'task-9-queued',
        'task-10-waiting',
        'task-12',
      ])
    )
    expect(visibleIds).not.toContain('task-6')
    expect(visibleIds).not.toContain('task-7')
    expect(screen.getByTestId('runtime-local-task-row-task-11-pinned')).toHaveAttribute(
      'data-marked',
      'true'
    )
    expect(screen.getByTestId('runtime-local-task-row-task-12')).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  test('reveals all remaining local tasks when promoted tasks fill the next preview step', async () => {
    const user = userEvent.setup()
    const tasks = Array.from({ length: 20 }, (_, index) =>
      makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    for (let index = 5; index < 15; index += 1) {
      tasks[index] = makeTask(`task-${index + 1}`, {
        sidebarOrder: index + 1,
        status: 'waiting_input',
      })
    }
    renderSidebar(tasks)

    expect(localTaskRowIds()).toHaveLength(15)
    expect(screen.getByTestId('runtime-chat-tasks-expand')).toBeInTheDocument()
    await user.click(screen.getByTestId('runtime-chat-tasks-expand'))
    expect(localTaskRowIds()).toHaveLength(20)
    expect(screen.queryByTestId('runtime-chat-tasks-expand')).not.toBeInTheDocument()
  })

  test('keeps reorder requests anchored before the first hidden task', async () => {
    const onReorderRuntimeProjectTasks = vi.fn(async () => undefined)
    renderSidebar(
      Array.from({ length: 6 }, (_, index) =>
        makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
      ),
      { onReorderRuntimeProjectTasks }
    )

    const handle = screen.getByTestId('runtime-chat-task-sortable-list-handle-local-device:task-1')
    act(() => handle.focus())
    fireEvent.keyDown(handle, { key: ' ' })
    for (let index = 0; index < 4; index += 1) {
      fireEvent.keyDown(handle, { key: 'ArrowDown' })
    }
    fireEvent.keyDown(handle, { key: ' ' })

    await vi.waitFor(() => expect(onReorderRuntimeProjectTasks).toHaveBeenCalledOnce())
    expect(onReorderRuntimeProjectTasks).toHaveBeenCalledWith({
      deviceId: DEVICE.device_id,
      projectKey: 'chats',
      threadId: 'thread-task-1',
      beforeThreadId: 'thread-task-6',
      insertAtEnd: false,
    })
  })

  test('collapses local rows through the persisted group control without changing task state', async () => {
    const user = userEvent.setup()
    const tasks = Array.from({ length: 6 }, (_, index) =>
      makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    const { store } = renderSidebar(tasks, {
      currentRuntimeTask: {
        deviceId: DEVICE.device_id,
        taskId: 'task-1',
        workspacePath: tasks[0]!.workspacePath,
      },
    })
    const taskSnapshot = store.getSnapshot()
    const toggle = screen.getByTestId('task-device-toggle-local-device')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('runtime-chat-section-new-chat-button')).toBeInTheDocument()
    expect(screen.getByTestId('task-device-heading-local-device')).toHaveTextContent('本机')
    expect(document.getElementById('task-device-items-local-device')).toHaveAttribute('hidden')
    expect(screen.queryByTestId('task-list-local-device')).not.toBeInTheDocument()
    expect(store.getSnapshot()).toBe(taskSnapshot)

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('runtime-local-task-row-task-1')).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  test('keeps selected local task navigation enabled after grouping is turned off', async () => {
    const user = userEvent.setup()
    const scrollIntoView = vi.fn()
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    })
    try {
      const tasks = Array.from({ length: 6 }, (_, index) =>
        makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
      )
      renderSidebar(tasks, {
        currentRuntimeTask: {
          deviceId: DEVICE.device_id,
          taskId: 'task-6',
          workspacePath: tasks[5]!.workspacePath,
        },
      })

      await user.click(screen.getByTestId('task-device-toggle-local-device'))
      expect(screen.queryByTestId('runtime-local-task-row-task-6')).not.toBeInTheDocument()
      scrollIntoView.mockClear()

      await user.click(screen.getByTestId('runtime-chat-section-menu'))
      const groupToggle = await screen.findByTestId('runtime-chat-section-group-by-device')
      await user.click(groupToggle)

      expect(await screen.findByTestId('runtime-local-task-row-task-6')).toBeInTheDocument()
      await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalled())
    } finally {
      if (originalScrollIntoView === undefined) {
        delete (HTMLElement.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView
      } else {
        HTMLElement.prototype.scrollIntoView = originalScrollIntoView
      }
    }
  })

  test('restores persisted local collapse per account', async () => {
    window.localStorage.setItem('wework.desktop.sidebar.localTasksCollapsed.101', 'true')
    const tasks = Array.from({ length: 6 }, (_, index) =>
      makeTask(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    const first = renderSidebar(tasks, {
      user: { id: 101, user_name: 'tester-a', email: '' },
    })
    expect(await screen.findByTestId('task-device-toggle-local-device')).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    first.unmount()

    renderSidebar(tasks, { user: { id: 202, user_name: 'tester-b', email: '' } })
    expect(await screen.findByTestId('task-device-toggle-local-device')).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  test('filters recent tasks before preview pagination and restores older tasks with all time', async () => {
    const user = userEvent.setup()
    const tasks = [
      makeTask('today', { recencyAt: NOW, sidebarOrder: 1 }),
      makeTask('day9-start', { recencyAt: localDayTime(-9), sidebarOrder: 2 }),
      makeTask('day9-end', { recencyAt: localDayTime(-9, true), sidebarOrder: 3 }),
      makeTask('updated-fallback', {
        recencyAt: null,
        updatedAt: NOW,
        sidebarOrder: 4,
      }),
      makeTask('created-fallback', {
        recencyAt: null,
        updatedAt: null,
        createdAt: NOW,
        sidebarOrder: 5,
      }),
      makeTask('day8', { recencyAt: localDayTime(-8), sidebarOrder: 6 }),
      makeTask('day10-end', { recencyAt: localDayTime(-10, true), sidebarOrder: 7 }),
      makeTask('day11', { recencyAt: localDayTime(-11), sidebarOrder: 8 }),
      makeTask('missing', {
        recencyAt: null,
        updatedAt: null,
        createdAt: null,
        sidebarOrder: 9,
      }),
      makeTask('invalid', {
        recencyAt: 'not-a-timestamp',
        updatedAt: null,
        createdAt: null,
        sidebarOrder: 10,
      }),
      makeTask('old-pinned', {
        recencyAt: localDayTime(-12),
        sidebarOrder: 11,
        pinned: true,
        pinnedOrder: 1,
      }),
    ]
    const { runtimeWork, unmount } = renderSidebar(tasks)
    const initialJson = JSON.stringify(runtimeWork)

    expect(localTaskRowIds()).toHaveLength(5)
    const openTimeRange = async (targetTestId: string) => {
      await user.click(screen.getByTestId('runtime-chat-section-menu'))
      const trigger = await screen.findByTestId('runtime-chat-section-time-range')
      await user.hover(trigger)
      const target = await screen.findByTestId(targetTestId)
      await user.click(target)
    }

    await openTimeRange('runtime-chat-section-time-range-recent-10-days')
    expect(localTaskRowIds()).toEqual([
      'today',
      'day9-start',
      'day9-end',
      'updated-fallback',
      'created-fallback',
    ])
    expect(screen.getByTestId('runtime-chat-tasks-expand')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-local-task-row-old-pinned')).toBeInTheDocument()

    await user.click(screen.getByTestId('runtime-chat-tasks-expand'))
    expect(localTaskRowIds()).toHaveLength(6)
    expect(localTaskRowIds()).toContain('day8')
    expect(screen.queryByTestId('runtime-chat-tasks-expand')).not.toBeInTheDocument()
    expect(screen.getByTestId('runtime-chat-tasks-collapse')).toBeInTheDocument()
    await user.click(screen.getByTestId('runtime-chat-tasks-collapse'))
    expect(localTaskRowIds()).toHaveLength(5)

    await openTimeRange('runtime-chat-section-time-range-all')
    expect(localTaskRowIds()).toHaveLength(5)
    expect(screen.getByTestId('runtime-chat-tasks-expand')).toBeInTheDocument()
    await user.click(screen.getByTestId('runtime-chat-tasks-expand'))
    expect(localTaskRowIds()).toEqual(
      expect.arrayContaining(['day10-end', 'day11', 'missing', 'invalid'])
    )
    expect(localTaskRowIds()).toHaveLength(10)
    expect(screen.getByTestId('runtime-local-task-row-old-pinned')).toBeInTheDocument()
    expect(JSON.stringify(runtimeWork)).toBe(initialJson)

    await openTimeRange('runtime-chat-section-time-range-recent-10-days')
    expect(localTaskRowIds()).toHaveLength(5)
    unmount()
    renderSidebar(tasks)
    expect(localTaskRowIds()).toHaveLength(5)
    await user.click(screen.getByTestId('runtime-chat-tasks-expand'))
    expect(localTaskRowIds()).toHaveLength(10)
  })
})
