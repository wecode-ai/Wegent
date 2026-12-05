import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import '@/i18n'
import { preloadDefaultDshUiTestModules } from '@/test/setup.dom'
import type { DeviceInfo, ProjectWithTasks, RuntimeTaskSummary } from '@/types/api'
import { SteppedDotSpinner } from '@/components/common/SteppedDotSpinner'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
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
  test('keeps the native spinner running after StrictMode ref cleanup and setup', () => {
    const originalGetAnimations = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getAnimations'
    )
    const animationsByOwner = new WeakMap<Element, Animation[]>()
    vi.stubGlobal('IntersectionObserver', undefined)
    // Canceled CSS animations become idle and disappear from getAnimations;
    // paused animations remain relevant, as verified in the real Electron probe.
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value(this: Element) {
        let animations = animationsByOwner.get(this)
        if (!animations) {
          animations = Array.from(this.querySelectorAll('[data-stepped-dot-frames]')).map(
            target => {
              const animation = {
                animationName: 'wework-stepped-dot-frames',
                effect: { target },
                currentTime: 0,
                startTime: null,
                playState: 'paused',
                play() {
                  this.playState = 'running'
                },
                pause() {
                  this.playState = 'paused'
                },
                cancel() {
                  this.playState = 'idle'
                },
              }
              return animation as unknown as Animation
            }
          )
          animationsByOwner.set(this, animations)
        }
        return animations.filter(animation => animation.playState !== 'idle')
      },
    })

    try {
      const view = render(
        <StrictMode>
          <SteppedDotSpinner data-testid="strict-mode-spinner" />
        </StrictMode>
      )
      const owner = screen
        .getByTestId('strict-mode-spinner')
        .querySelector<HTMLElement>('[data-stepped-dot-spinner]')!
      try {
        const animations = owner.getAnimations({ subtree: true })
        expect(owner).toHaveAttribute('data-animation-running', 'true')
        expect(animations).toHaveLength(1)
        expect(animations.every(animation => animation.playState === 'running')).toBe(true)
      } finally {
        view.unmount()
      }
      expect(owner).toHaveAttribute('data-animation-running', 'false')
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
    expect(status).toHaveAttribute('title', '有任务运行中')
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
