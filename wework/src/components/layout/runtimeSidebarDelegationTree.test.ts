import { act, renderHook } from '@testing-library/react'
import { useRuntimeTaskReminders } from '@/features/workbench/runtimeTaskReminders'
import { useOfflineDeviceItems } from './desktopSidebarPreferences'
import { describe, expect, test, vi } from 'vitest'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeTaskSummary,
} from '@/types/api'
import {
  schedulePendingRuntimeTaskArchive,
  undoPendingRuntimeTaskArchive,
} from './pendingRuntimeTaskArchives'
import { standaloneTaskTargets, mapWorkbenchDeviceMetadata } from '@/lib/workbench-device'
import { qualifyLocalRuntimeSource } from '@/lib/local-runtime-sidebar-identity'
import { createSidebarProjectArchives } from './sidebarProjectArchives'
import { runtimeProjectToProject } from '@/lib/runtime-project'
import {
  getSidebarDeviceIndex,
  groupSidebarProjects,
  indexSidebarTasks,
  orderSidebarGroups,
  labelSidebarDeviceGroups,
} from './sidebarDeviceGroups'
import { createRuntimeSidebarProjectStatusSource } from './runtimeSidebarProjectStatus'
import {
  buildRuntimeSidebarDelegationGroups,
  getDelegationParentItems,
  getVisibleRuntimeSidebarDelegationGroups,
} from './runtimeSidebarDelegationTree'
import {
  activateDelegationChild,
  activateDelegationParent,
  collectNonEmptyDelegationGroups,
  createInitialDelegationExpansionState,
  getDelegationActiveChildKey,
  reconcileDelegationExpansionState,
  toggleDelegationParent,
} from './useSidebarDelegationExpansion'
import { getRuntimeTaskAddress, type RuntimeSidebarTaskItem } from './runtimeTaskSidebarHelpers'

function makeDevice(deviceId: string, remoteHostId?: string): DeviceInfo {
  return {
    id: 1,
    device_id: deviceId,
    name: deviceId,
    status: 'online',
    device_type: remoteHostId ? 'remote' : 'local',
    ...(remoteHostId ? { remote_host_id: remoteHostId } : {}),
  } as DeviceInfo
}

test('offers an empty cloud device for its first task without duplicating occupied groups', () => {
  const local = { ...makeDevice('local'), executor_version: '1.8.5' }
  const cloud = { ...local, device_id: 'cloud', device_type: 'cloud' as const }
  const devices = [local, cloud, { ...cloud, device_id: 'offline', status: 'offline' as const }]
  const resolve = getSidebarDeviceIndex(devices)
  const targets = standaloneTaskTargets(devices)
  const disconnected = mapWorkbenchDeviceMetadata(devices, device =>
    device === cloud ? { ...device, status: 'offline' } : device
  )
  expect(standaloneTaskTargets(disconnected).has('cloud')).toBe(false)
  expect(
    orderSidebarGroups(indexSidebarTasks([], resolve, true), targets, resolve).map(
      group => group.deviceId
    )
  ).toEqual(['local', 'cloud'])
})

function makeItem(
  taskId: string,
  options: {
    deviceId?: string
    title?: string
    status?: string
    running?: boolean
    origin?: Record<string, unknown>
  } = {}
): RuntimeSidebarTaskItem {
  const deviceId = options.deviceId ?? 'local-device'
  const task: RuntimeTaskSummary = {
    taskId,
    title: options.title ?? taskId,
    runtime: 'codex',
    workspacePath: '/example-project',
    status: options.status ?? 'done',
    running: options.running ?? options.status === 'running',
    ...(options.origin ? { runtimeHandle: { origin: options.origin } } : {}),
  }
  const workspace: RuntimeDeviceWorkspace = {
    deviceId,
    available: true,
    workspacePath: '/example-project',
    tasks: [task],
  }
  return { workspace, task }
}

test('counts reachable unread addresses once across groups and restores filtered tasks without reading them', () => {
  const userId = 620017
  const projectTask = makeItem('shared')
  const chat = makeItem('chat', { deviceId: 'remote' })
  const store = new RuntimeTaskLifecycleStore(userId)
  const address = getRuntimeTaskAddress(projectTask.workspace, projectTask.task)
  const other = getRuntimeTaskAddress(chat.workspace, chat.task)
  const project = {
    project: { key: 'local:/one', name: 'One' },
    deviceWorkspaces: [projectTask.workspace, projectTask.workspace],
  }
  const runtimeWork = {
    projects: [project],
    chats: [
      { ...projectTask.workspace, workspaceKind: 'chat' as const },
      { ...chat.workspace, workspaceKind: 'chat' as const, deviceStatus: 'offline' as const },
    ],
    totalTasks: 2,
  }
  for (const { task, workspace } of [projectTask, chat]) {
    const target = getRuntimeTaskAddress(workspace, task)
    store.syncRuntimeTask(target, { ...task, running: true, status: 'running', updatedAt: 1000 })
    store.syncRuntimeTask(target, { ...task, completedAt: 2000, updatedAt: 2000 })
  }
  const { result, unmount } = renderHook(() => {
    const settings = useOfflineDeviceItems(String(userId))
    const reminders = useRuntimeTaskReminders({
      userId,
      runtimeWork,
      lifecycleStore: store,
      lifecycleSnapshot: store.getSnapshot(),
    })
    return { settings, reminders }
  })
  try {
    expect(result.current.reminders.unreadByView.task.count).toBe(2)
    const status = createRuntimeSidebarProjectStatusSource(
      [project],
      store,
      result.current.reminders.unreadKeySource
    )
    expect(status.getStatus(project).unreadCount).toBe(1)
    act(() => result.current.settings.setShowOfflineDeviceItems(false))
    expect(result.current.reminders.unreadByView.task.count).toBe(1)
    expect(result.current.reminders.unreadTaskKeys.size).toBe(2)
    act(() => result.current.reminders.unreadByView.task.markAllRead())
    expect(result.current.reminders.unreadByView.task.count).toBe(0)
    expect(store.getTask(address)?.unread).toBe(false)
    expect(store.getTask(other)?.unread).toBe(true)
    act(() => result.current.settings.setShowOfflineDeviceItems(true))
    expect(result.current.reminders.unreadByView.task.count).toBe(1)
    act(() => store.markRead(other))
    expect(result.current.reminders.unreadByView.task.count).toBe(0)
  } finally {
    unmount()
    localStorage.removeItem(`wework.desktop.sidebar.showOfflineDeviceItems.${userId}`)
  }
})

test('keeps one project archive active across row remounts and dirty-worktree confirmation', async () => {
  const archives = createSidebarProjectArchives()
  const row = archives('first')
  const release = row.subscribe(() => {})
  row.open()
  release()
  const regrouped = archives('first')
  const detach = regrouped.subscribe(() => {})
  await Promise.resolve()
  expect(regrouped.getSnapshot()).toBe('confirm')
  const request = vi.fn(async () => ({ status: 'dirty_worktree' as const }))
  const pending = regrouped.confirm('repo', request)
  detach()
  const remounted = archives('first')
  const unsubscribe = remounted.subscribe(() => {})
  expect(remounted.getSnapshot()).toBe('pending')
  expect(archives('other').getSnapshot()).toBeUndefined()
  remounted.open()
  await remounted.confirm('repo', request)
  await pending
  expect(request).toHaveBeenCalledTimes(1)
  expect(remounted.getSnapshot()).toBe('force')
  await remounted.confirm('repo', (_, options) => {
    expect(options?.force).toBe(true)
    return { status: 'archived' }
  })
  expect(remounted.getSnapshot()).toBeUndefined()
  remounted.open()
  unsubscribe()
  await Promise.resolve()
  expect(remounted.getSnapshot()).toBeUndefined()
})

test('partitions saved project order by owner across route, status and discovery changes', () => {
  const local = makeDevice('local-device')
  const first = {
    ...makeDevice('host-a-mobile', 'a'),
    runtime_instance_id: 'beta',
    name: 'Studio',
    socket_device_id: 'relay',
  }
  const second = {
    ...makeDevice('host-b-mobile', 'b'),
    runtime_instance_id: 'alpha',
    is_default: true,
    name: 'Studio',
  }
  const projects = ['host-b-mobile', 'relay', 'local-device', 'host-a-mobile'].map(
    (ownerDeviceId, index) => {
      const runtimeProjectWork: RuntimeProjectWork = {
        project: { key: String(index), name: 'Repo', stateDeviceId: 'local', ownerDeviceId },
        deviceWorkspaces: [makeItem('task', { deviceId: ownerDeviceId }).workspace],
      }
      return { project: runtimeProjectToProject(runtimeProjectWork), runtimeProjectWork }
    }
  )
  Object.assign(projects[0].runtimeProjectWork.deviceWorkspaces[0], {
    deviceId: 'other-executor',
    remoteHostId: 'host-b-mobile',
    deviceName: 'Other laptop',
  })
  projects[1].runtimeProjectWork.deviceWorkspaces[0].deviceName = 'Cached studio'
  const devices = [second, local, first]
  const groups = groupSidebarProjects(projects, getSidebarDeviceIndex(devices))
  expect(
    groups.map(group => group.items.map(item => item.runtimeProjectWork?.project.key))
  ).toEqual([['2'], ['1', '3'], ['0']])
  const interleaved = groupSidebarProjects(
    [projects[1], projects[2], projects[3], projects[0]],
    getSidebarDeviceIndex(devices)
  )
  expect(interleaved[1].after).toBe(projects[0])
  expect(interleaved[2].after).toBeNull()
  const kinds = { local: 'Local', other: 'Other', unknown: 'Unknown' }
  const labels = labelSidebarDeviceGroups(groups, devices, undefined, kinds)
  expect(labels[1].suffix).not.toBe(labels[2].suffix)
  const unresolved = labelSidebarDeviceGroups(groups, [], undefined, kinds)
  expect(unresolved.map(label => label.name)).toEqual(['Local', 'Cached studio', 'Unknown'])
  const localWork = projects[2].runtimeProjectWork
  const address = 'z-host'
  const localWithAddress = {
    ...projects[2],
    runtimeProjectWork: {
      ...localWork,
      project: qualifyLocalRuntimeSource(
        { ...localWork.project, ownerDeviceId: address, stateDeviceId: address },
        { deviceId: address, runtimeInstanceId: 'desktop', provenance: 'local-ipc' }
      ),
      deviceWorkspaces: [makeItem('task', { deviceId: address }).workspace],
    },
  }
  for (const snapshot of [[], [second, makeDevice(address)]]) {
    expect(
      groupSidebarProjects([projects[0], localWithAddress], getSidebarDeviceIndex(snapshot)).map(
        group => group.deviceId
      )
    ).toEqual([address, 'host-b-mobile'])
  }
  const cached = projects.filter(item => item.runtimeProjectWork.project.ownerDeviceId !== 'relay')
  for (const snapshot of [[], [second], devices]) {
    expect(
      groupSidebarProjects(cached, getSidebarDeviceIndex(snapshot)).map(group => group.deviceId)
    ).toEqual(['local-device', 'host-a-mobile', 'host-b-mobile'])
  }
  expect(
    groupSidebarProjects(
      [projects[1], projects[2], projects[0], projects[3]],
      getSidebarDeviceIndex([{ ...first, status: 'offline' }, second, local])
    )
  ).toEqual([{ ...groups[0], after: projects[0] }, groups[1], { ...groups[2], after: projects[3] }])
})

describe('buildRuntimeSidebarDelegationGroups', () => {
  test('nests stand_in_task children under visible parents and preserves sibling order', () => {
    const parentA = makeItem('parent-a')
    const childA1 = makeItem('child-a1', {
      origin: {
        type: 'stand_in_task',
        deviceId: 'local-device',
        sourceTaskId: 'parent-a',
        standInName: 'Review Assistant',
      },
    })
    const childA2 = makeItem('child-a2', {
      origin: {
        type: 'stand_in_task',
        deviceId: 'local-device',
        sourceTaskId: 'parent-a',
      },
    })
    const standalone = makeItem('standalone')

    const groups = buildRuntimeSidebarDelegationGroups(
      [parentA, childA1, standalone, childA2],
      [makeDevice('local-device')]
    )

    expect(groups.map(group => group.parent.task.taskId)).toEqual(['parent-a', 'standalone'])
    expect(groups[0]?.children.map(child => child.task.taskId)).toEqual(['child-a1', 'child-a2'])
    expect(groups[1]?.children).toEqual([])
  })

  test('flattens multi-level delegations in DFS pre-order and falls back to nearest visible ancestor', () => {
    const root = makeItem('root')
    const mid = makeItem('mid', {
      origin: {
        type: 'stand_in_task',
        deviceId: 'local-device',
        sourceTaskId: 'root',
        roleDelegation: { root: 'run-1', ancestors: ['root'] },
      },
    })
    const leaf = makeItem('leaf', {
      origin: {
        type: 'stand_in_task',
        deviceId: 'local-device',
        sourceTaskId: 'mid',
        roleDelegation: { root: 'run-1', ancestors: ['root', 'mid'] },
      },
    })
    const sibling = makeItem('sibling', {
      origin: {
        type: 'stand_in_task',
        deviceId: 'local-device',
        sourceTaskId: 'root',
        roleDelegation: { root: 'run-1', ancestors: ['root'] },
      },
    })

    const fullGroups = buildRuntimeSidebarDelegationGroups(
      [root, mid, sibling, leaf],
      [makeDevice('local-device')]
    )
    expect(fullGroups).toHaveLength(1)
    expect(fullGroups[0]?.children.map(item => item.task.taskId)).toEqual([
      'mid',
      'leaf',
      'sibling',
    ])

    // When `mid` is not in the current list, `leaf` still attaches to nearest visible `root`.
    const withoutMid = buildRuntimeSidebarDelegationGroups(
      [root, sibling, leaf],
      [makeDevice('local-device')]
    )
    expect(withoutMid).toHaveLength(1)
    expect(withoutMid[0]?.children.map(item => item.task.taskId)).toEqual(['sibling', 'leaf'])
  })

  test('matches cross-device sourceDeviceId without colliding across unrelated devices or falling back to worker device', () => {
    const dispatcherParent = makeItem('shared-id', { deviceId: 'dispatcher-dev' })
    const remoteChild = makeItem('worker-child', {
      deviceId: 'worker-dev',
      origin: {
        type: 'stand_in_task',
        deviceId: 'worker-dev',
        sourceDeviceId: 'dispatcher-dev',
        sourceTaskId: 'shared-id',
      },
    })
    const otherDeviceTask = makeItem('other-child', {
      deviceId: 'other-dev',
      origin: {
        type: 'stand_in_task',
        deviceId: 'other-dev',
        sourceTaskId: 'shared-id',
      },
    })

    const groups = buildRuntimeSidebarDelegationGroups(
      [dispatcherParent, remoteChild, otherDeviceTask],
      [makeDevice('dispatcher-dev'), makeDevice('worker-dev'), makeDevice('other-dev')]
    )

    expect(groups.map(group => group.parent.task.taskId)).toEqual(['shared-id', 'other-child'])
    expect(groups[0]?.children.map(child => child.task.taskId)).toEqual(['worker-child'])

    const resolve = getSidebarDeviceIndex([
      { ...makeDevice('dispatcher', 'remote'), socket_device_id: 'dispatcher-dev' },
      makeDevice('other-dev', 'other'),
    ])
    const partitions = orderSidebarGroups(indexSidebarTasks(groups, resolve, true))
    expect(partitions.map(group => group.deviceId)).toEqual([
      'local-device',
      'dispatcher',
      'other-dev',
    ])
    expect(partitions[1].items[0].children).toEqual([remoteChild])
    expect(orderSidebarGroups(indexSidebarTasks(groups.slice(1), resolve, false))).toHaveLength(1)

    // When dispatcher-dev's parent is absent, an unrelated task with the same ID on worker-dev
    // must NOT capture remoteChild.
    const unrelatedWorkerParent = makeItem('shared-id', { deviceId: 'worker-dev' })
    const withoutDispatcherParent = buildRuntimeSidebarDelegationGroups(
      [unrelatedWorkerParent, remoteChild],
      [makeDevice('dispatcher-dev'), makeDevice('worker-dev')]
    )
    expect(withoutDispatcherParent.map(group => group.parent.task.taskId)).toEqual([
      'shared-id',
      'worker-child',
    ])
    expect(withoutDispatcherParent[0]?.children).toEqual([])
  })

  test('matches historical same-device delegations after local device-ID rotation without loosening remote rootDevice isolation', () => {
    const historicalParent = makeItem('issue-parent-1', { deviceId: 'rotated-local-device' })
    const historicalChild = makeItem('role-child-1', {
      deviceId: 'rotated-local-device',
      origin: {
        type: 'stand_in_task',
        deviceId: 'legacy-local-device',
        sourceTaskId: 'issue-parent-1',
        roleDelegation: {
          ancestors: ['issue-parent-1'],
          rootDevice: 'legacy-local-device',
        },
      },
    })
    const localCollision = makeItem('remote-root-id', { deviceId: 'worker-dev' })
    const remoteRootChild = makeItem('remote-root-child', {
      deviceId: 'worker-dev',
      origin: {
        type: 'stand_in_task',
        deviceId: 'worker-dev',
        sourceTaskId: 'remote-root-id',
        roleDelegation: {
          ancestors: ['remote-root-id'],
          rootDevice: 'dispatcher-root-dev',
        },
      },
    })

    const groups = buildRuntimeSidebarDelegationGroups(
      [historicalParent, historicalChild, localCollision, remoteRootChild],
      []
    )
    const historicalGroup = groups.find(group => group.parent.task.taskId === 'issue-parent-1')
    expect(historicalGroup?.children.map(child => child.task.taskId)).toEqual(['role-child-1'])

    const collisionGroup = groups.find(group => group.parent.task.taskId === 'remote-root-id')
    expect(collisionGroup?.children).toEqual([])
    expect(groups.some(group => group.parent.task.taskId === 'remote-root-child')).toBe(true)
  })

  test('preserves duplicate canonical task keys consistently even when other delegations exist', () => {
    const parent = makeItem('parent-1')
    const child = makeItem('child-1', {
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'parent-1' },
    })
    const dupA = makeItem('dup-task', { title: 'Dup A' })
    const dupB = makeItem('dup-task', { title: 'Dup B' })

    const groups = buildRuntimeSidebarDelegationGroups(
      [parent, child, dupA, dupB],
      [makeDevice('local-device')]
    )
    expect(groups.map(group => group.parent.task.title)).toEqual(['parent-1', 'Dup A', 'Dup B'])
  })

  test('prevents cycles and self-parenting without dropping tasks', () => {
    const taskA = makeItem('task-a', {
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'task-b' },
    })
    const taskB = makeItem('task-b', {
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'task-a' },
    })
    const selfLoop = makeItem('self-loop', {
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'self-loop' },
    })

    const groups = buildRuntimeSidebarDelegationGroups(
      [taskA, taskB, selfLoop],
      [makeDevice('local-device')]
    )
    const allIds = groups.flatMap(group => [
      group.parent.task.taskId,
      ...group.children.map(child => child.task.taskId),
    ])
    expect(allIds.sort()).toEqual(['self-loop', 'task-a', 'task-b'])
    expect(groups.some(group => group.parent.task.taskId === 'self-loop')).toBe(true)
  })

  test('promotes an off-preview parent when its delegated child is selected, running, or queued and reuses cached parent items', () => {
    const items: RuntimeSidebarTaskItem[] = []
    for (let index = 1; index <= 6; index += 1) {
      items.push(makeItem(`parent-${index}`))
    }
    const childOf6 = makeItem('child-of-6', {
      status: 'running',
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'parent-6' },
    })
    items.push(childOf6)

    const groups = buildRuntimeSidebarDelegationGroups(items, [makeDevice('local-device')])
    expect(groups).toHaveLength(6)
    expect(getDelegationParentItems(groups)).toBe(getDelegationParentItems(groups))

    const bySelection = getVisibleRuntimeSidebarDelegationGroups(groups, 5, 'child-of-6')
    expect(bySelection.map(group => group.parent.task.taskId)).toContain('parent-6')

    const runningKeys = new Set([
      getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(childOf6.workspace, childOf6.task)),
    ])
    const byRunning = getVisibleRuntimeSidebarDelegationGroups(groups, 5, null, runningKeys)
    expect(byRunning.map(group => group.parent.task.taskId)).toContain('parent-6')

    const queuedItems: RuntimeSidebarTaskItem[] = []
    for (let index = 1; index <= 6; index += 1) {
      queuedItems.push(makeItem(`parent-${index}`))
    }
    queuedItems.push(
      makeItem('queued-child-of-6', {
        status: 'queued',
        origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'parent-6' },
      })
    )
    const queuedGroups = buildRuntimeSidebarDelegationGroups(queuedItems, [
      makeDevice('local-device'),
    ])
    const byQueued = getVisibleRuntimeSidebarDelegationGroups(queuedGroups, 5, null)
    expect(byQueued.map(group => group.parent.task.taskId)).toContain('parent-6')

    // Waiting child (from live waitingTaskKeys) also promotes its off-preview parent.
    const waitingKey = getRuntimeTaskLifecycleKey(
      getRuntimeTaskAddress(childOf6.workspace, childOf6.task)
    )
    const byWaiting = getVisibleRuntimeSidebarDelegationGroups(
      groups,
      5,
      null,
      new Set(),
      new Set([waitingKey])
    )
    expect(byWaiting.map(group => group.parent.task.taskId)).toContain('parent-6')

    // Cross-device taskId collision: selecting Device A's off-preview parent `t-1` must keep
    // Device A's parent visible even when Device B has a delegated child also named `t-1`.
    const collisionItems: RuntimeSidebarTaskItem[] = []
    for (let index = 1; index <= 5; index += 1) {
      collisionItems.push(makeItem(`top-${index}`, { deviceId: 'device-a' }))
    }
    const devAParent = makeItem('t-1', { deviceId: 'device-a' })
    const devBParent = makeItem('parent-b', { deviceId: 'device-b' })
    const devBChild = makeItem('t-1', {
      deviceId: 'device-b',
      origin: { type: 'stand_in_task', deviceId: 'device-b', sourceTaskId: 'parent-b' },
    })
    collisionItems.push(devAParent, devBParent, devBChild)
    const collisionGroups = buildRuntimeSidebarDelegationGroups(collisionItems, [
      makeDevice('device-a'),
      makeDevice('device-b'),
    ])
    const visibleCollision = getVisibleRuntimeSidebarDelegationGroups(
      collisionGroups,
      5,
      't-1',
      undefined,
      undefined,
      getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(devAParent.workspace, devAParent.task))
    )
    expect(
      visibleCollision.some(
        group =>
          group.parent.workspace.deviceId === 'device-a' && group.parent.task.taskId === 't-1'
      )
    ).toBe(true)
  })
})

describe('sidebar delegation expansion state machine', () => {
  test('auto-expands active parent once, supports accordion across two full cycles, and respects manual collapse', () => {
    const parentA = makeItem('parent-a')
    const childA = makeItem('child-a', {
      status: 'running',
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'parent-a' },
    })
    const parentB = makeItem('parent-b')
    const childB = makeItem('child-b', {
      status: 'done',
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'parent-b' },
    })
    const groups = buildRuntimeSidebarDelegationGroups(
      [parentA, childA, parentB, childB],
      [makeDevice('local-device')]
    )
    const [keyA, keyB] = groups.map(group => group.key) as [string, string]
    const childALifecycleKey = getRuntimeTaskLifecycleKey(
      getRuntimeTaskAddress(childA.workspace, childA.task)
    )
    const childBLifecycleKey = getRuntimeTaskLifecycleKey(
      getRuntimeTaskAddress(childB.workspace, childB.task)
    )

    // Initial reconciliation auto-expands parentA because childA is running.
    let state = reconcileDelegationExpansionState(
      createInitialDelegationExpansionState('scope-1'),
      'scope-1',
      groups,
      null
    )
    expect([...state.expandedKeys]).toEqual([keyA])

    // Manual collapse via chevron must stay collapsed on subsequent reconciliations even while running.
    state = toggleDelegationParent(state, keyA)
    expect([...state.expandedKeys]).toEqual([])
    state = reconcileDelegationExpansionState(state, 'scope-1', groups, null)
    expect([...state.expandedKeys]).toEqual([])

    // Two full accordion cycles: A -> B -> A -> B
    state = activateDelegationParent(state, keyA, false)
    expect([...state.expandedKeys]).toEqual([keyA])
    state = activateDelegationParent(state, keyB, false)
    expect([...state.expandedKeys]).toEqual([keyB])
    state = activateDelegationParent(state, keyA, false)
    expect([...state.expandedKeys]).toEqual([keyA])
    state = activateDelegationParent(state, keyB, false)
    expect([...state.expandedKeys]).toEqual([keyB])

    // Clicking parent A while parent B is idle must NOT poison future auto-expand on parent B.
    state = activateDelegationParent(state, keyA, false)
    expect([...state.expandedKeys]).toEqual([keyA])
    state = reconcileDelegationExpansionState(
      state,
      'scope-1',
      groups,
      null,
      new Set([
        getDelegationActiveChildKey(keyA, childALifecycleKey),
        getDelegationActiveChildKey(keyB, childBLifecycleKey),
      ])
    )
    expect(state.expandedKeys.has(keyB)).toBe(true)

    // Second delegation cycle: once childA finishes and user focuses parentB, a new active turn
    // under parentA auto-expands parentA again.
    state = reconcileDelegationExpansionState(state, 'scope-1', groups, null, new Set())
    state = activateDelegationParent(state, keyB, false)
    expect([...state.expandedKeys]).toEqual([keyB])
    state = reconcileDelegationExpansionState(
      state,
      'scope-1',
      groups,
      null,
      new Set([getDelegationActiveChildKey(keyA, childALifecycleKey)])
    )
    expect(state.expandedKeys.has(keyA)).toBe(true)

    // Clicking already-selected and expanded parent collapses it.
    state = activateDelegationParent(state, keyB, false)
    state = activateDelegationParent(state, keyB, true)
    expect([...state.expandedKeys]).toEqual([])

    // External selection of a delegated child auto-expands its parent, then manual collapse still works.
    state = reconcileDelegationExpansionState(
      state,
      'scope-1',
      groups,
      getRuntimeTaskAddress(childB.workspace, childB.task),
      new Set()
    )
    expect([...state.expandedKeys]).toEqual([keyB])
    state = toggleDelegationParent(state, keyB)
    expect([...state.expandedKeys]).toEqual([])
    state = reconcileDelegationExpansionState(
      state,
      'scope-1',
      groups,
      getRuntimeTaskAddress(childB.workspace, childB.task),
      new Set()
    )
    expect([...state.expandedKeys]).toEqual([])

    // Clicking child ensures parent opens.
    state = activateDelegationChild(state, keyA)
    expect([...state.expandedKeys]).toEqual([keyA])

    // Scope change resets state cleanly.
    state = reconcileDelegationExpansionState(state, 'scope-2', groups, null)
    expect(state.scope).toBe('scope-2')
    expect([...state.expandedKeys]).toEqual([keyA])
  })

  test('preserves allDelegationGroups reference across unrelated project updates and isolates project archive host deltas', () => {
    const parentA = makeItem('parent-a')
    const childA = makeItem('child-a', {
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'parent-a' },
    })
    const plainB = makeItem('plain-b')
    const parentC = makeItem('parent-c')
    const childC = makeItem('child-c', {
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'parent-c' },
    })

    const groupsA = buildRuntimeSidebarDelegationGroups([parentA, childA], [], 'project:1')
    const groupsB = buildRuntimeSidebarDelegationGroups([plainB], [], 'project:2')
    const groupsC = buildRuntimeSidebarDelegationGroups([parentC, childC], [], 'project:3')

    // Single project with delegated groups returns cached reference directly across unrelated project toggle.
    const map1 = new Map([[1, groupsA]])
    const map2 = new Map([
      [1, groupsA],
      [2, groupsB],
    ])
    const firstSingle = collectNonEmptyDelegationGroups([], map1)
    const secondSingle = collectNonEmptyDelegationGroups([], map2, firstSingle)
    expect(firstSingle).toHaveLength(1)
    expect(secondSingle).toBe(firstSingle)

    // Multiple delegated sources preserve reference when an unrelated non-delegated project changes.
    const mapMulti1 = new Map([
      [1, groupsA],
      [3, groupsC],
    ])
    const mapMulti2 = new Map([
      [1, groupsA],
      [2, groupsB],
      [3, groupsC],
    ])
    const firstMulti = collectNonEmptyDelegationGroups([], mapMulti1)
    const secondMulti = collectNonEmptyDelegationGroups([], mapMulti2, firstMulti)
    expect(firstMulti).toHaveLength(2)
    expect(secondMulti).toBe(firstMulti)

    // Project status source isolates archiveHostTaskKeys updates strictly to the affected project.
    const store = new RuntimeTaskLifecycleStore('archive-delta-scope')
    const projectA: RuntimeProjectWork = {
      project: { id: 1, key: 'local:/project-a', name: 'Project A', stateDeviceId: 'local-device' },
      deviceWorkspaces: [parentA.workspace],
    } as unknown as RuntimeProjectWork
    const projectB: RuntimeProjectWork = {
      project: { id: 2, key: 'local:/project-b', name: 'Project B', stateDeviceId: 'local-device' },
      deviceWorkspaces: [plainB.workspace],
    } as unknown as RuntimeProjectWork
    const source = createRuntimeSidebarProjectStatusSource([projectA, projectB], store)
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)
    const standaloneKey = `${store.notificationScope}:${getRuntimeTaskLifecycleKey({
      deviceId: 'local-device',
      taskId: 'standalone-task',
    })}`
    const projectAKey = `${store.notificationScope}:${getRuntimeTaskLifecycleKey({
      deviceId: 'local-device',
      taskId: 'parent-a',
    })}`
    try {
      const initialProjectBStatus = source.getStatus(projectB)
      schedulePendingRuntimeTaskArchive(standaloneKey, () => {})
      expect(listener).not.toHaveBeenCalled()
      expect(source.getStatus(projectA).archiveHostTaskKeys?.size).toBe(0)

      schedulePendingRuntimeTaskArchive(projectAKey, () => {})
      expect(listener).toHaveBeenCalledTimes(1)
      expect(
        source
          .getStatus(projectA)
          .archiveHostTaskKeys?.has(
            getRuntimeTaskLifecycleKey({ deviceId: 'local-device', taskId: 'parent-a' })
          )
      ).toBe(true)
      expect(source.getStatus(projectB)).toBe(initialProjectBStatus)
    } finally {
      undoPendingRuntimeTaskArchive(standaloneKey)
      undoPendingRuntimeTaskArchive(projectAKey)
      unsubscribe()
    }
  })

  test('preserves manual collapse of running parent and manual expansion of idle parent across two project collapse/re-expand cycles, then prunes on project deletion', () => {
    const runningParent = makeItem('proj-parent-1')
    const runningChild = makeItem('proj-child-1', {
      status: 'running',
      running: true,
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'proj-parent-1' },
    })
    const idleParent = makeItem('proj-parent-2')
    const idleChild = makeItem('proj-child-2', {
      origin: { type: 'stand_in_task', deviceId: 'local-device', sourceTaskId: 'proj-parent-2' },
    })

    const projectGroups = buildRuntimeSidebarDelegationGroups(
      [runningParent, runningChild, idleParent, idleChild],
      [],
      'project:42'
    )
    const runningParentKey = projectGroups[0]!.key
    const idleParentKey = projectGroups[1]!.key
    const runningChildActiveKey = getDelegationActiveChildKey(
      runningParentKey,
      getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(runningChild.workspace, runningChild.task))
    )

    const knownWithProject = new Set(['chats', 'project:42'])
    const mountedWithProject = new Set(['chats', 'project:42'])
    const mountedCollapsed = new Set(['chats'])

    // Initial expanded project: runningParent auto-expands.
    let state = createInitialDelegationExpansionState('project-cycle-scope')
    state = reconcileDelegationExpansionState(
      state,
      'project-cycle-scope',
      projectGroups,
      null,
      new Set([runningChildActiveKey]),
      undefined,
      undefined,
      { mounted: mountedWithProject, known: knownWithProject }
    )
    expect([...state.expandedKeys]).toEqual([runningParentKey])

    // User manually collapses runningParent and manually expands idleParent.
    state = toggleDelegationParent(state, runningParentKey)
    state = toggleDelegationParent(state, idleParentKey)
    expect([...state.expandedKeys]).toEqual([idleParentKey])

    // Two full collapse -> re-expand cycles preserve both decisions (even with intermediate reconciliations).
    for (let cycle = 0; cycle < 2; cycle += 1) {
      state = reconcileDelegationExpansionState(
        state,
        'project-cycle-scope',
        [],
        null,
        new Set(),
        undefined,
        undefined,
        { mounted: mountedCollapsed, known: knownWithProject }
      )
      // Simulate an unrelated selection change while project stays collapsed.
      state = reconcileDelegationExpansionState(
        state,
        'project-cycle-scope',
        [],
        { deviceId: 'local-device', taskId: `other-${cycle}` },
        new Set(),
        undefined,
        undefined,
        { mounted: mountedCollapsed, known: knownWithProject }
      )
      // Re-expand project: runningParent must stay manually collapsed; idleParent stays expanded.
      state = reconcileDelegationExpansionState(
        state,
        'project-cycle-scope',
        projectGroups,
        null,
        new Set([runningChildActiveKey]),
        undefined,
        undefined,
        { mounted: mountedWithProject, known: knownWithProject }
      )
      expect([...state.expandedKeys]).toEqual([idleParentKey])
    }

    // Deleting the project (dropping it from knownContainerKeys) prunes suspended state cleanly.
    state = reconcileDelegationExpansionState(
      state,
      'project-cycle-scope',
      [],
      null,
      new Set(),
      undefined,
      undefined,
      { mounted: mountedCollapsed, known: new Set(['chats']) }
    )
    expect([...state.expandedKeys]).toEqual([])
    expect([...state.seenActiveChildKeys]).toEqual([])

    // Manual collapse of a parent with a currently-selected delegated child also survives
    // project collapse -> re-expand, while switching away and returning to that child re-expands.
    const idleChildAddress = getRuntimeTaskAddress(idleChild.workspace, idleChild.task)
    let selectedState = createInitialDelegationExpansionState('project-selected-cycle-scope')
    selectedState = reconcileDelegationExpansionState(
      selectedState,
      'project-selected-cycle-scope',
      projectGroups,
      idleChildAddress,
      new Set(),
      undefined,
      undefined,
      { mounted: mountedWithProject, known: knownWithProject }
    )
    expect([...selectedState.expandedKeys]).toEqual([idleParentKey])

    selectedState = toggleDelegationParent(selectedState, idleParentKey, 'project:42')
    expect([...selectedState.expandedKeys]).toEqual([])

    // Collapse then re-expand while idleChild stays selected -> idleParent remains manually collapsed.
    selectedState = reconcileDelegationExpansionState(
      selectedState,
      'project-selected-cycle-scope',
      [],
      idleChildAddress,
      new Set(),
      undefined,
      undefined,
      { mounted: mountedCollapsed, known: knownWithProject }
    )
    selectedState = reconcileDelegationExpansionState(
      selectedState,
      'project-selected-cycle-scope',
      projectGroups,
      idleChildAddress,
      new Set(),
      undefined,
      undefined,
      { mounted: mountedWithProject, known: knownWithProject }
    )
    expect([...selectedState.expandedKeys]).toEqual([])

    // Collapse, switch away to another task, then re-expand with idleChild selected again -> auto-expands.
    selectedState = reconcileDelegationExpansionState(
      selectedState,
      'project-selected-cycle-scope',
      [],
      { deviceId: 'local-device', taskId: 'other-task' },
      new Set(),
      undefined,
      undefined,
      { mounted: mountedCollapsed, known: knownWithProject }
    )
    selectedState = reconcileDelegationExpansionState(
      selectedState,
      'project-selected-cycle-scope',
      projectGroups,
      idleChildAddress,
      new Set(),
      undefined,
      undefined,
      { mounted: mountedWithProject, known: knownWithProject }
    )
    expect([...selectedState.expandedKeys]).toEqual([idleParentKey])
  })
})
