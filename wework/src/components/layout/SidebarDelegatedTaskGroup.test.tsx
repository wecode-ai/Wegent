import { SidebarTaskRenameProvider } from './SidebarTaskRename'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useMemo, useState } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import * as workspaceWindow from '@/features/workspace-tabs/workspaceWindow'
import * as clipboard from '@/lib/clipboard'
import { RuntimeTaskLifecycleProvider } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleProvider'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import type {
  ArchiveRuntimeTaskOptions,
  ArchiveRuntimeTaskResult,
} from '@/features/workbench/workbenchContextTypes'
import type {
  DeviceInfo,
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeTaskAddress,
  RuntimeTaskPinRequest,
  RuntimeTaskSummary,
} from '@/types/api'
import { createSidebarProjectArchives } from './sidebarProjectArchives'
import { ProjectItem } from './DesktopSidebarProjectItem'
import {
  schedulePendingRuntimeTaskArchive,
  setRuntimeTaskArchiveConfirmationActive,
  setRuntimeTaskArchiveInFlight,
  undoPendingRuntimeTaskArchive,
} from './pendingRuntimeTaskArchives'
import { buildRuntimeSidebarDelegationGroups } from './runtimeSidebarDelegationTree'
import { getRuntimeTaskAddress, type RuntimeSidebarTaskItem } from './runtimeTaskSidebarHelpers'
import { SidebarDelegatedTaskGroup } from './SidebarDelegatedTaskGroup'
import { isSidebarDragActivatorTarget } from './sidebarDragActivator'
import { useSidebarDelegationExpansion } from './useSidebarDelegationExpansion'
import { getWorkbenchPaneKey } from './workbenchPaneIdentity'
import type { WorkbenchSplitGroupMembership } from './workbenchSplitGroups'

const DEVICE: DeviceInfo = {
  id: 1,
  device_id: 'local-device',
  name: 'Local',
  status: 'online',
  device_type: 'local',
} as DeviceInfo

function makeItem(
  taskId: string,
  options: {
    deviceId?: string
    title?: string
    runtime?: string
    status?: string
    running?: boolean
    sourceTaskId?: string
    sourceDeviceId?: string
    threadId?: string
  } = {}
): RuntimeSidebarTaskItem {
  const deviceId = options.deviceId ?? 'local-device'
  const task: RuntimeTaskSummary = {
    taskId,
    title: options.title ?? taskId,
    runtime: options.runtime ?? 'codex',
    workspacePath: '/example-project',
    status: options.status ?? 'done',
    running: options.running ?? options.status === 'running',
    ...(options.threadId ? { threadId: options.threadId } : {}),
    ...(options.sourceTaskId
      ? {
          runtimeHandle: {
            ...(options.threadId ? { threadId: options.threadId } : {}),
            origin: {
              type: 'stand_in_task',
              deviceId,
              sourceTaskId: options.sourceTaskId,
              ...(options.sourceDeviceId ? { sourceDeviceId: options.sourceDeviceId } : {}),
            },
          },
        }
      : {}),
  }
  const workspace: RuntimeDeviceWorkspace = {
    deviceId,
    available: true,
    workspacePath: '/example-project',
    tasks: [task],
  }
  return { workspace, task }
}

function Harness({
  items,
  devices = [DEVICE],
  initialTask = null,
  splitGroupMemberships = {},
  onSetRuntimeTaskPinned,
  onArchiveRuntimeTask,
}: {
  items: RuntimeSidebarTaskItem[]
  devices?: DeviceInfo[]
  initialTask?: RuntimeTaskAddress | null
  splitGroupMemberships?: Readonly<Record<string, WorkbenchSplitGroupMembership>>
  onSetRuntimeTaskPinned?: (data: RuntimeTaskPinRequest) => Promise<void>
  onArchiveRuntimeTask?: (
    address: RuntimeTaskAddress,
    options?: ArchiveRuntimeTaskOptions
  ) => Promise<ArchiveRuntimeTaskResult | void> | ArchiveRuntimeTaskResult | void
}) {
  const [selected, setSelected] = useState<RuntimeTaskAddress | null>(initialTask)
  const groups = useMemo(
    () => buildRuntimeSidebarDelegationGroups(items, devices),
    [devices, items]
  )
  const { expandedKeys, onToggleParent, onActivateParent, onActivateChild } =
    useSidebarDelegationExpansion('test-scope', groups, selected, devices)

  return (
    <div>
      {groups.map(group => (
        <SidebarDelegatedTaskGroup
          key={group.key}
          group={group}
          expanded={expandedKeys.has(group.key)}
          onToggleExpand={onToggleParent}
          onActivateParent={onActivateParent}
          onActivateChild={onActivateChild}
          devices={devices}
          projectName={null}
          currentRuntimeTask={selected}
          splitGroupMemberships={splitGroupMemberships}
          unreadTaskKeys={new Set()}
          showDeviceMarker={false}
          plainRowIndentClassName="pl-8"
          onOpenRuntimeTask={address => setSelected(address)}
          onSetRuntimeTaskPinned={onSetRuntimeTaskPinned}
          onArchiveRuntimeTask={onArchiveRuntimeTask}
        />
      ))}
    </div>
  )
}

describe('SidebarDelegatedTaskGroup', () => {
  const pendingArchiveKeys: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    for (const key of pendingArchiveKeys.splice(0)) {
      undoPendingRuntimeTaskArchive(key)
      setRuntimeTaskArchiveConfirmationActive(key, false)
      setRuntimeTaskArchiveInFlight(key, false)
    }
  })

  test('a late clipboard failure cannot replace feedback for a refreshed workspace path', async () => {
    const store = new RuntimeTaskLifecycleStore('test')
    const sidebar = (workspacePath: string) => {
      const item = makeItem('sample')
      item.task.workspacePath = workspacePath
      item.task.gitInfo = { branch: 'topic' }
      return (
        <RuntimeTaskLifecycleProvider store={store}>
          <Harness items={[item]} />
        </RuntimeTaskLifecycleProvider>
      )
    }
    let rejectFirst!: (error: Error) => void
    const pending = new Promise<void>((_, reject) => {
      rejectFirst = reject
    })
    const write = vi
      .spyOn(clipboard, 'copyTextToClipboard')
      .mockReturnValueOnce(pending)
      .mockRejectedValueOnce(new Error('Clipboard unavailable'))
      .mockResolvedValueOnce(undefined)
    try {
      const { rerender } = render(sidebar('/Users/example/first'))
      await userEvent.hover(screen.getByTestId('runtime-local-task-open-sample'))
      const button = () => screen.getByTestId('runtime-local-task-copy-path-sample')
      await screen.findByText('~/first')
      expect(screen.queryByTestId('runtime-local-task-copy-project-sample')).toBeNull()
      expect(screen.getByText('topic')).toBeVisible()

      fireEvent.click(button())
      expect(write).toHaveBeenLastCalledWith('/Users/example/first')
      rerender(sidebar('/Users/example/second'))
      expect(screen.getByText('~/second')).toBeVisible()
      await act(async () => rejectFirst(new Error('Late failure')))
      expect(button()).toHaveAccessibleName('复制完整路径')
      fireEvent.click(button())
      await screen.findByLabelText('复制失败，请重试')
      fireEvent.click(button())
      await screen.findByLabelText('已复制')
      expect(write).toHaveBeenLastCalledWith('/Users/example/second')
      expect(button()).toHaveAccessibleName('已复制')
    } finally {
      write.mockRestore()
    }
  })

  test('renders non-interactive collapsed summary, unmounts children while collapsed, accordion-switches, and separates conversation actions from delegation controls', async () => {
    const openWindow = vi.spyOn(workspaceWindow, 'openWorkspaceRouteWindow').mockResolvedValue(true)
    const store = new RuntimeTaskLifecycleStore('test')
    const onRename = vi.fn()
    const items = [
      makeItem('parent-a', { title: 'Parent A' }),
      makeItem('child-a1', { title: 'Child A1', sourceTaskId: 'parent-a' }),
      makeItem('parent-b', { title: 'Parent B' }),
      makeItem('child-b1', { title: 'Child B1', sourceTaskId: 'parent-b' }),
    ]

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <SidebarTaskRenameProvider scope="test" onRename={onRename}>
          <Harness items={items} />
        </SidebarTaskRenameProvider>
      </RuntimeTaskLifecycleProvider>
    )

    // Both start collapsed; summary rings are non-interactive status images (not focusable buttons).
    const summaryA = screen.getByTestId('runtime-task-delegation-summary-parent-a')
    expect(summaryA.tagName).toBe('SPAN')
    expect(summaryA).toHaveAttribute('role', 'img')
    expect(screen.queryByTestId('runtime-task-delegation-children-parent-a')).toBeNull()
    expect(document.querySelectorAll('.sidebar-delegation-flow-path')).toHaveLength(0)

    // Double-clicking the chevron toggles expand/collapse without opening the rename dialog.
    const chevronA = screen.getByTestId('runtime-task-delegation-toggle-parent-a')
    expect(chevronA.className).toContain('h-6')
    expect(chevronA.className).toContain('w-6')
    await userEvent.dblClick(chevronA)
    expect(screen.queryByTestId('rename-runtime-local-task-input-parent-a')).toBeNull()

    expect(openWindow).not.toHaveBeenCalled()
    await userEvent.dblClick(screen.getByTestId('runtime-local-task-title-parent-a'))
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(
      'task',
      expect.stringContaining('taskId=parent-a'),
      'Parent A'
    )
    expect(screen.queryByTestId('rename-runtime-local-task-input-parent-a')).toBeNull()
    await userEvent.click(screen.getByTestId('runtime-local-task-rename-parent-a'))
    expect(openWindow).toHaveBeenCalledTimes(1)
    openWindow.mockRestore()
    expect(screen.getByTestId('rename-runtime-local-task-input-parent-a')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')

    // Clicking the already-selected & expanded parent A collapses it; clicking again expands it.
    expect(screen.getByTestId('runtime-task-delegation-children-parent-a')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('runtime-local-task-open-parent-a'))
    expect(screen.queryByTestId('runtime-task-delegation-children-parent-a')).toBeNull()
    await userEvent.click(screen.getByTestId('runtime-local-task-open-parent-a'))
    expect(screen.getByTestId('runtime-task-delegation-children-parent-a')).toBeInTheDocument()
    expect(screen.queryByTestId('runtime-task-delegation-children-parent-b')).toBeNull()

    // Click parent B row -> expands B and collapses A (accordion).
    await userEvent.click(screen.getByTestId('runtime-local-task-open-parent-b'))
    expect(screen.queryByTestId('runtime-task-delegation-children-parent-a')).toBeNull()
    expect(screen.getByTestId('runtime-task-delegation-children-parent-b')).toBeInTheDocument()

    // Click chevron on A -> opens A independently without closing B.
    await userEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-a'))
    expect(screen.getByTestId('runtime-task-delegation-children-parent-a')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-task-delegation-children-parent-b')).toBeInTheDocument()

    // Drag activator allows parent title and blocks delegated child title.
    const parentDragEl = screen.getByTestId('runtime-local-task-drag-activator-parent-a')
    const childDragEl = screen.getByTestId('runtime-local-task-drag-activator-child-a1')
    expect(isSidebarDragActivatorTarget(parentDragEl)).toBe(true)
    expect(isSidebarDragActivatorTarget(childDragEl)).toBe(false)
  })

  test('keeps a rename draft and its original address when discovery remounts the list', async () => {
    const store = new RuntimeTaskLifecycleStore('rename')
    const onRename = vi.fn()
    const item = makeItem('parent', { title: 'Before' })
    const sidebar = (deviceKey: string) => (
      <RuntimeTaskLifecycleProvider store={store}>
        <SidebarTaskRenameProvider scope="test" onRename={onRename}>
          <Harness key={deviceKey} items={[item]} />
        </SidebarTaskRenameProvider>
      </RuntimeTaskLifecycleProvider>
    )
    const { rerender } = render(sidebar('local-device'))
    await userEvent.click(screen.getByTestId('runtime-local-task-rename-parent'))
    const input = screen.getByTestId('rename-runtime-local-task-input-parent')
    await userEvent.clear(input)
    await userEvent.type(input, 'After')
    rerender(sidebar('registered-device'))
    expect(screen.getByTestId('rename-runtime-local-task-input-parent')).toHaveValue('After')
    await userEvent.click(screen.getByTestId('confirm-rename-runtime-local-task-parent'))
    expect(onRename).toHaveBeenCalledWith(getRuntimeTaskAddress(item.workspace, item.task), 'After')
  })

  test('auto-expands on live lifecycle turn start, honors settled store over stale running flag, preserves flow pause across re-renders, and handles parent/child archive parity', async () => {
    const store = new RuntimeTaskLifecycleStore('live-scope')
    const parent = makeItem('parent-1', { title: 'Parent 1' })
    const child1 = makeItem('child-1', {
      title: 'Child 1',
      status: 'done',
      running: false,
      sourceTaskId: 'parent-1',
    })
    const child2 = makeItem('child-2', {
      title: 'Child 2',
      status: 'running',
      running: true,
      sourceTaskId: 'parent-1',
    })
    const parentAddress = getRuntimeTaskAddress(parent.workspace, parent.task)
    const child1Address = getRuntimeTaskAddress(child1.workspace, child1.task)
    const child2Address = getRuntimeTaskAddress(child2.workspace, child2.task)
    // Mark child2 settled in the lifecycle store even though its inventory summary still says running=true.
    store.executorSettled(child2Address)

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <Harness items={[parent, child1, child2]} />
      </RuntimeTaskLifecycleProvider>
    )

    // Because child2 is settled in the lifecycle store, parent stays collapsed initially.
    expect(screen.queryByTestId('runtime-task-delegation-children-parent-1')).toBeNull()

    // Live turn starts on child1 -> auto-expands parent and animates exactly 1 running flow path.
    await act(async () => {
      store.turnStarted(child1Address, 'turn-1')
    })
    const childrenPanel = screen.getByTestId('runtime-task-delegation-children-parent-1')
    expect(childrenPanel).toBeInTheDocument()
    expect(childrenPanel.querySelectorAll('.sidebar-delegation-flow-path')).toHaveLength(1)
    expect(childrenPanel.querySelectorAll('svg > g')).toHaveLength(2)

    // Simulate offscreen pause (`dataset.flowActive = 'false'`): subsequent re-renders must NOT
    // overwrite `data-flow-active` back to `'true'`.
    const threadSvg = childrenPanel.querySelector<SVGSVGElement>('svg[data-flow-active]')!
    threadSvg.dataset.flowActive = 'false'
    await userEvent.click(screen.getByTestId('runtime-local-task-open-child-2'))
    expect(threadSvg.dataset.flowActive).toBe('false')

    // Schedule pending archive on child1 -> SVG branch count drops from 2 to 1 immediately.
    const child1ArchiveKey = `${store.notificationScope}:${getRuntimeTaskLifecycleKey(child1Address)}`
    pendingArchiveKeys.push(child1ArchiveKey)
    await act(async () => {
      schedulePendingRuntimeTaskArchive(child1ArchiveKey, vi.fn())
    })
    expect(
      screen.getByTestId('runtime-task-delegation-children-parent-1').querySelectorAll('svg > g')
    ).toHaveLength(1)

    // Collapsing while child1 is pending-archived reports only 1 visible delegated task in the ring
    // AND keeps child1's row mounted in a hidden host so its Undo toast survives.
    await userEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-1'))
    expect(screen.getByTestId('runtime-task-delegation-summary-parent-1')).toHaveTextContent('1')
    expect(screen.getByTestId('runtime-task-delegation-archive-hosts-parent-1')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-local-task-row-child-1')).toBeInTheDocument()

    // Pending-archiving the parent keeps unarchived child2 visible without a dangling SVG connector,
    // and prevents orphan children from dragging the hidden parent sortable item.
    const parentArchiveKey = `${store.notificationScope}:${getRuntimeTaskLifecycleKey(parentAddress)}`
    pendingArchiveKeys.push(parentArchiveKey)
    await act(async () => {
      schedulePendingRuntimeTaskArchive(parentArchiveKey, vi.fn())
    })
    const orphans = screen.getByTestId('runtime-task-delegation-orphans-parent-1')
    expect(orphans).toBeInTheDocument()
    expect(orphans.querySelectorAll('svg > g')).toHaveLength(0)
    expect(screen.getByTestId('runtime-local-task-row-child-2')).toBeInTheDocument()
    expect(
      isSidebarDragActivatorTarget(screen.getByTestId('runtime-local-task-drag-activator-child-2'))
    ).toBe(false)

    // Undo both pending archives -> parent restores normal expanded SVG with 2 branches.
    await act(async () => {
      undoPendingRuntimeTaskArchive(parentArchiveKey)
      undoPendingRuntimeTaskArchive(child1ArchiveKey)
    })
    await userEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-1'))
    expect(
      screen.getByTestId('runtime-task-delegation-children-parent-1').querySelectorAll('svg > g')
    ).toHaveLength(2)
  })

  test('keeps dirty-worktree force-archive confirmation dialog alive across in-flight collapse and subsequent expand transitions', async () => {
    vi.useFakeTimers()
    const store = new RuntimeTaskLifecycleStore('dirty-scope')
    let resolveInFlightArchive: ((result: ArchiveRuntimeTaskResult) => void) | null = null
    let resolveForceArchive: ((result: ArchiveRuntimeTaskResult) => void) | null = null
    const onArchive = vi.fn((_address: RuntimeTaskAddress, options?: ArchiveRuntimeTaskOptions) => {
      if (options?.force) {
        return new Promise<ArchiveRuntimeTaskResult>(resolve => {
          resolveForceArchive = resolve
        })
      }
      return new Promise<ArchiveRuntimeTaskResult>(resolve => {
        resolveInFlightArchive = resolve
      })
    })
    const parent = makeItem('parent-dirty', { title: 'Parent Dirty' })
    const child = makeItem('child-dirty', {
      title: 'Child Dirty',
      sourceTaskId: 'parent-dirty',
    })
    const siblingChild = makeItem('child-clean', {
      title: 'Child Clean',
      sourceTaskId: 'parent-dirty',
    })
    const childArchiveKey = `${store.notificationScope}:${getRuntimeTaskLifecycleKey(
      getRuntimeTaskAddress(child.workspace, child.task)
    )}`
    pendingArchiveKeys.push(childArchiveKey)

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <Harness items={[parent, child, siblingChild]} onArchiveRuntimeTask={onArchive} />
      </RuntimeTaskLifecycleProvider>
    )

    // Expand parent and trigger archive on child.
    fireEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-dirty'))
    fireEvent.click(screen.getByTestId('runtime-local-task-archive-child-dirty'))

    // Expire the 8s undo timer so archive IPC is now in-flight, then collapse parent mid-flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_100)
    })
    expect(onArchive).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-dirty'))
    expect(
      screen.getByTestId('runtime-task-delegation-archive-hosts-parent-dirty')
    ).toBeInTheDocument()

    // In-flight archive resolves dirty_worktree after child remounted in collapsed host -> dialog opens.
    await act(async () => {
      resolveInFlightArchive?.({ status: 'dirty_worktree' })
      await Promise.resolve()
    })
    expect(
      screen.getByTestId('runtime-local-task-force-archive-dialog-child-dirty-confirm-button')
    ).toBeInTheDocument()

    // Re-expanding the parent while the dialog is open remounts the child row, and the dialog survives.
    fireEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-dirty'))
    expect(
      screen.getByTestId('runtime-local-task-force-archive-dialog-child-dirty-confirm-button')
    ).toBeInTheDocument()

    // Confirming force archive keeps submitting state and excludes the archiving child from SVG
    // even if the parent collapses and re-expands mid-flight.
    fireEvent.click(
      screen.getByTestId('runtime-local-task-force-archive-dialog-child-dirty-confirm-button')
    )
    expect(onArchive).toHaveBeenCalledTimes(2)
    expect(
      screen.getByTestId('runtime-local-task-force-archive-dialog-child-dirty-confirm-button')
    ).toBeDisabled()
    expect(
      screen
        .getByTestId('runtime-task-delegation-children-parent-dirty')
        .querySelectorAll('svg > g')
    ).toHaveLength(1)

    // Collapse then re-expand while force-archive is still in-flight -> submitting stays disabled.
    fireEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-dirty'))
    expect(
      screen.getByTestId('runtime-local-task-force-archive-dialog-child-dirty-confirm-button')
    ).toBeDisabled()
    fireEvent.click(screen.getByTestId('runtime-task-delegation-toggle-parent-dirty'))
    expect(
      screen.getByTestId('runtime-local-task-force-archive-dialog-child-dirty-confirm-button')
    ).toBeDisabled()
    expect(
      screen
        .getByTestId('runtime-task-delegation-children-parent-dirty')
        .querySelectorAll('svg > g')
    ).toHaveLength(1)

    // Resolve force-archive -> dialog closes and confirmation state clears cleanly.
    await act(async () => {
      resolveForceArchive?.({ status: 'archived' })
      await Promise.resolve()
    })
    expect(
      screen.queryByTestId('runtime-local-task-force-archive-dialog-child-dirty-confirm-button')
    ).toBeNull()
  })

  test('auto-expands on aliased device live lifecycle transitions and preserves unfocused split-pane parent expansion', async () => {
    const aliasedDevice = {
      id: 2,
      device_id: 'canonical-dev',
      socket_device_id: 'socket-alias-dev',
      name: 'Remote',
      status: 'online',
      device_type: 'remote',
    } as DeviceInfo
    const store = new RuntimeTaskLifecycleStore('alias-scope')
    store.syncDevices([aliasedDevice])

    const parent = makeItem('parent-alias', {
      deviceId: 'socket-alias-dev',
      title: 'Alias Parent',
    })
    const child = makeItem('child-alias', {
      deviceId: 'socket-alias-dev',
      title: 'Alias Child',
      sourceTaskId: 'parent-alias',
    })
    const splitMemberships: Record<string, WorkbenchSplitGroupMembership> = {
      [getWorkbenchPaneKey({
        currentRuntimeTask: getRuntimeTaskAddress(parent.workspace, parent.task),
        currentProject: null,
      })]: {
        groupId: 'group-1',
        displayNumber: 1,
        active: true,
        focused: false,
      },
    }

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <Harness
          items={[parent, child]}
          devices={[aliasedDevice]}
          splitGroupMemberships={splitMemberships}
        />
      </RuntimeTaskLifecycleProvider>
    )

    expect(screen.queryByTestId('runtime-task-delegation-children-parent-alias')).toBeNull()

    // Live turn event emitted using canonical device ID auto-expands parent indexed under alias ID.
    await act(async () => {
      store.turnStarted({ deviceId: 'canonical-dev', taskId: 'child-alias' }, 'turn-alias')
    })
    expect(screen.getByTestId('runtime-task-delegation-children-parent-alias')).toBeInTheDocument()

    // Clicking the unfocused split-pane parent keeps it expanded rather than collapsing it.
    await userEvent.click(screen.getByTestId('runtime-local-task-open-parent-alias'))
    expect(screen.getByTestId('runtime-task-delegation-children-parent-alias')).toBeInTheDocument()
  })

  test('highlights every active split-pane child SVG branch simultaneously', () => {
    const store = new RuntimeTaskLifecycleStore('split-children-scope')
    const parent = makeItem('parent-split', { title: 'Split Parent' })
    const child1 = makeItem('child-split-1', {
      title: 'Split Child 1',
      sourceTaskId: 'parent-split',
    })
    const child2 = makeItem('child-split-2', {
      title: 'Split Child 2',
      sourceTaskId: 'parent-split',
    })
    const splitMemberships: Record<string, WorkbenchSplitGroupMembership> = {
      [getWorkbenchPaneKey({
        currentRuntimeTask: getRuntimeTaskAddress(child1.workspace, child1.task),
        currentProject: null,
      })]: {
        groupId: 'group-split',
        displayNumber: 1,
        active: true,
        focused: false,
      },
      [getWorkbenchPaneKey({
        currentRuntimeTask: getRuntimeTaskAddress(child2.workspace, child2.task),
        currentProject: null,
      })]: {
        groupId: 'group-split',
        displayNumber: 2,
        active: true,
        focused: true,
      },
    }

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <Harness
          items={[parent, child1, child2]}
          initialTask={getRuntimeTaskAddress(child2.workspace, child2.task)}
          splitGroupMemberships={splitMemberships}
        />
      </RuntimeTaskLifecycleProvider>
    )

    const branchPaths = Array.from(
      screen
        .getByTestId('runtime-task-delegation-children-parent-split')
        .querySelectorAll('svg > g > path')
    )
    expect(branchPaths).toHaveLength(2)
    expect(
      branchPaths.every(path => path.getAttribute('stroke') === 'rgb(var(--color-focus))')
    ).toBe(true)
  })

  test('routes pin actions on a cross-device delegated chat child to the child device rather than the parent device', async () => {
    const store = new RuntimeTaskLifecycleStore('cross-device-pin-scope')
    const remoteDevice: DeviceInfo = {
      id: 2,
      device_id: 'worker-device',
      name: 'Worker',
      status: 'online',
      device_type: 'remote',
    } as DeviceInfo
    const onPin = vi.fn(async () => {})
    const parent = makeItem('remote-parent', {
      deviceId: 'local-device',
      title: 'Dispatcher Parent',
      threadId: 'thread-parent',
    })
    const child = makeItem('remote-child', {
      deviceId: 'worker-device',
      title: 'Worker Child',
      sourceTaskId: 'remote-parent',
      sourceDeviceId: 'local-device',
      threadId: 'thread-worker-child',
    })

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <Harness
          items={[parent, child]}
          devices={[DEVICE, remoteDevice]}
          initialTask={getRuntimeTaskAddress(child.workspace, child.task)}
          onSetRuntimeTaskPinned={onPin}
        />
      </RuntimeTaskLifecycleProvider>
    )

    await act(async () => {
      fireEvent.click(screen.getByTestId('runtime-local-task-mark-remote-child'))
      await Promise.resolve()
    })
    expect(onPin).toHaveBeenCalledWith({
      deviceId: 'worker-device',
      threadId: 'thread-worker-child',
      pinned: true,
    })
  })

  test('enables pinning for persisted ACP tasks without a Codex threadId', async () => {
    const store = new RuntimeTaskLifecycleStore('acp-pin-scope')
    const onPin = vi.fn(async () => {})
    const acpItem = makeItem('acp-task-1', {
      title: 'Antigravity Task',
      runtime: 'acp',
    })

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <Harness
          items={[acpItem]}
          devices={[DEVICE]}
          initialTask={getRuntimeTaskAddress(acpItem.workspace, acpItem.task)}
          onSetRuntimeTaskPinned={onPin}
        />
      </RuntimeTaskLifecycleProvider>
    )

    const pinButton = screen.getByTestId('runtime-local-task-mark-acp-task-1')
    expect(pinButton).not.toBeDisabled()
    await act(async () => {
      fireEvent.click(pinButton)
      await Promise.resolve()
    })
    expect(onPin).toHaveBeenCalledWith({
      deviceId: 'local-device',
      threadId: 'acp-task-1',
      pinned: true,
    })
  })

  test('keeps pending undo toast and dirty-worktree confirmation alive when collapsing a project', async () => {
    vi.useFakeTimers()
    const store = new RuntimeTaskLifecycleStore('project-collapse-scope')
    const onArchive = vi.fn(
      async (_address: RuntimeTaskAddress, options?: ArchiveRuntimeTaskOptions) =>
        options?.force ? ({ status: 'archived' } as const) : ({ status: 'dirty_worktree' } as const)
    )
    const taskItem = makeItem('proj-task-1', { title: 'Project Task 1' })
    const archiveKey = `${store.notificationScope}:${getRuntimeTaskLifecycleKey(
      getRuntimeTaskAddress(taskItem.workspace, taskItem.task)
    )}`
    pendingArchiveKeys.push(archiveKey)

    const project = { id: 42, name: 'Example Project', tasks: [] } as unknown as ProjectWithTasks
    const runtimeProjectWork: RuntimeProjectWork = {
      project: {
        id: 42,
        key: 'local:/example-project',
        name: 'Example Project',
        stateDeviceId: 'local-device',
      },
      deviceWorkspaces: [taskItem.workspace],
    } as unknown as RuntimeProjectWork

    const projectArchives = createSidebarProjectArchives()
    function ProjectHarness() {
      const [expanded, setExpanded] = useState(true)
      return (
        <ProjectItem
          projectArchives={projectArchives}
          project={project}
          expanded={expanded}
          localHarnessSessions={[]}
          activeLocalHarnessSessionId={null}
          onToggleProject={() => setExpanded(current => !current)}
          devices={[DEVICE]}
          runtimeProjectWork={runtimeProjectWork}
          runtimeProjectStatus={{
            activeCount: 0,
            waitingCount: 0,
            unreadCount: 0,
            runningTaskKeys: new Set(),
            waitingTaskKeys: new Set(),
          }}
          splitGroupMemberships={{}}
          unreadTaskKeys={new Set()}
          collapsedReadTaskKeys={new Set()}
          showDeviceMarker={false}
          onStartNewProjectChat={vi.fn()}
          onRemoveProject={vi.fn(async () => {})}
          onRenameProject={vi.fn()}
          onOpenRuntimeTask={vi.fn()}
          onArchiveRuntimeTask={onArchive}
          expandedDelegationKeys={new Set()}
          onToggleDelegationParent={vi.fn()}
          onActivateDelegationParent={vi.fn()}
          onActivateDelegationChild={vi.fn()}
        />
      )
    }

    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <ProjectHarness />
      </RuntimeTaskLifecycleProvider>
    )

    // Trigger archive while project is expanded, then collapse the project.
    fireEvent.click(screen.getByTestId('runtime-local-task-archive-proj-task-1'))
    expect(screen.getByTestId('runtime-local-task-archive-toast-proj-task-1')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('project-title-42'))
    // Undo toast remains visible while collapsed via the lightweight collapsed archive host.
    expect(screen.getByTestId('project-collapsed-archive-hosts-42')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-local-task-archive-toast-proj-task-1')).toBeInTheDocument()

    // Expire 8s timer while project is still collapsed -> dirty_worktree dialog still appears.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_100)
    })
    expect(onArchive).toHaveBeenCalledTimes(1)
    expect(
      screen.getByTestId('runtime-local-task-force-archive-dialog-proj-task-1-confirm-button')
    ).toBeInTheDocument()

    // Confirming force archive cleans up the collapsed host.
    await act(async () => {
      fireEvent.click(
        screen.getByTestId('runtime-local-task-force-archive-dialog-proj-task-1-confirm-button')
      )
    })
    expect(onArchive).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('project-collapsed-archive-hosts-42')).toBeNull()
  })
})
