import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import '@/i18n'
import { preloadDefaultDshUiTestModules } from '@/test/setup.dom'
import type { DeviceInfo, ProjectWithTasks, RuntimeTaskSummary } from '@/types/api'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { DesktopSidebar } from './DesktopSidebar'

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
    title: `Task ${taskId}`,
    runtime: 'codex',
    running,
    updatedAt: '2026-09-15T15:08:35Z',
    ...overrides,
  }
}

function runningProjectRuntimeWork(
  runningTaskIds: ReadonlySet<string>,
  extraTasks: RuntimeTaskSummary[] = []
) {
  const tasks = [
    ...['first', 'second'].map(taskId => runtimeTask(taskId, runningTaskIds.has(taskId))),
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

await preloadDefaultDshUiTestModules()

beforeEach(async () => {
  await preloadDefaultDshUiTestModules()
  localStorage.clear()
})

describe('DesktopSidebar running projects', () => {
  test('collapses on execution start and keeps the aggregate running status', async () => {
    localStorage.setItem('wework.desktop.sidebar.expandedProjectIds.1', '[7]')
    const runtimeWorkFor = runningProjectRuntimeWork
    const initialRuntimeWork = runtimeWorkFor(new Set())
    const props = createSidebarProps({ projects: [], runtimeWork: initialRuntimeWork })
    const lifecycleStore = new RuntimeTaskLifecycleStore('desktop-sidebar-running-project-test')
    lifecycleStore.syncRuntimeWork(initialRuntimeWork)
    const renderTree = (runtimeWork: typeof initialRuntimeWork) => (
      <RuntimeTaskLifecycleProvider store={lifecycleStore}>
        <DesktopSidebar {...props} runtimeWork={runtimeWork} />
      </RuntimeTaskLifecycleProvider>
    )
    const view = render(renderTree(initialRuntimeWork))
    const projectButton = screen.getByTestId('project-item-button')
    const taskPanel = screen.getByTestId('project-local-tasks-panel-7')

    expect(projectButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()

    await userEvent.click(screen.getByTestId('runtime-task-view-menu-button'))
    await userEvent.click(screen.getByTestId('runtime-task-view-collapse-read'))
    await waitFor(() =>
      expect(screen.queryByTestId('runtime-local-task-row-first')).not.toBeInTheDocument()
    )
    await userEvent.click(projectButton)
    await waitFor(() => expect(screen.getByTestId('runtime-local-task-row-first')).toBeVisible())
    expect(projectButton).toHaveAttribute('aria-expanded', 'true')

    const hiddenReviewTask = runtimeTask('hidden-review', true, {
      runtimeHandle: { origin: { type: 'stand_in_schedule', memoryReview: true } },
    })
    const hiddenReviewRunning = runtimeWorkFor(new Set(), [hiddenReviewTask])
    act(() => lifecycleStore.syncRuntimeWork(hiddenReviewRunning))
    view.rerender(renderTree(hiddenReviewRunning))
    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'true'))
    expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()

    const twoRunning = runtimeWorkFor(new Set(['first', 'second']))
    act(() => lifecycleStore.syncRuntimeWork(twoRunning))
    view.rerender(renderTree(twoRunning))

    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'false'))
    expect(taskPanel).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByTestId('project-running-status-7')).toHaveAccessibleName('2 个运行中')

    await userEvent.click(projectButton)
    expect(projectButton).toHaveAttribute('aria-expanded', 'true')
    expect(taskPanel).toHaveAttribute('aria-hidden', 'false')
    expect(screen.getByTestId('project-running-status-7')).toHaveAccessibleName('2 个运行中')

    const oneRunning = runtimeWorkFor(new Set(['second']))
    act(() => lifecycleStore.syncRuntimeWork(oneRunning))
    view.rerender(renderTree(oneRunning))
    await waitFor(() =>
      expect(screen.getByTestId('project-running-status-7')).toHaveAccessibleName('1 个运行中')
    )
    expect(projectButton).toHaveAttribute('aria-expanded', 'true')

    const idle = runtimeWorkFor(new Set())
    act(() => lifecycleStore.syncRuntimeWork(idle))
    view.rerender(renderTree(idle))
    await waitFor(() =>
      expect(screen.queryByTestId('project-running-status-7')).not.toBeInTheDocument()
    )
    expect(projectButton).toHaveAttribute('aria-expanded', 'true')

    const nextRun = runtimeWorkFor(new Set(['first']))
    act(() => lifecycleStore.syncRuntimeWork(nextRun))
    view.rerender(renderTree(nextRun))
    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'false'))
    expect(screen.getByTestId('project-running-status-7')).toHaveAccessibleName('1 个运行中')
  })

  test('a new task selection reveals its auto-collapsed project', async () => {
    localStorage.setItem('wework.desktop.sidebar.expandedProjectIds.1', '[7]')
    const initialRuntimeWork = runningProjectRuntimeWork(new Set())
    let currentRuntimeTask: { deviceId: string; taskId: string; workspacePath: string } | null =
      null
    const props = createSidebarProps({ projects: [], runtimeWork: initialRuntimeWork })
    const lifecycleStore = new RuntimeTaskLifecycleStore('desktop-sidebar-selected-project-test')
    lifecycleStore.syncRuntimeWork(initialRuntimeWork)
    const renderTree = (runtimeWork: typeof initialRuntimeWork) => (
      <RuntimeTaskLifecycleProvider store={lifecycleStore}>
        <DesktopSidebar
          {...props}
          currentRuntimeTask={currentRuntimeTask}
          runtimeWork={runtimeWork}
        />
      </RuntimeTaskLifecycleProvider>
    )
    const view = render(renderTree(initialRuntimeWork))
    const projectButton = screen.getByTestId('project-item-button')

    const twoRunning = runningProjectRuntimeWork(new Set(['first', 'second']))
    act(() => lifecycleStore.syncRuntimeWork(twoRunning))
    view.rerender(renderTree(twoRunning))
    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'false'))

    currentRuntimeTask = {
      deviceId: 'local-device',
      taskId: 'second',
      workspacePath: '/repo/Wegent',
    }
    view.rerender(renderTree(twoRunning))
    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'true'))

    const oneRunning = runningProjectRuntimeWork(new Set(['second']))
    act(() => lifecycleStore.syncRuntimeWork(oneRunning))
    view.rerender(renderTree(oneRunning))
    await waitFor(() =>
      expect(screen.getByTestId('project-running-status-7')).toHaveAccessibleName('1 个运行中')
    )
    expect(projectButton).toHaveAttribute('aria-expanded', 'true')

    const nextRun = runningProjectRuntimeWork(new Set(['first', 'second']))
    act(() => lifecycleStore.syncRuntimeWork(nextRun))
    view.rerender(renderTree(nextRun))
    await waitFor(() => expect(projectButton).toHaveAttribute('aria-expanded', 'false'))
  })
})
