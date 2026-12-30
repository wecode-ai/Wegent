import { describe, expect, test } from 'vitest'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import type { DeviceInfo, RuntimeDeviceWorkspace, RuntimeTaskSummary } from '@/types/api'
import { buildRuntimeSidebarDelegationGroups } from './runtimeSidebarDelegationTree'
import {
  getRuntimeTaskAddress,
  RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
  type RuntimeSidebarTaskItem,
} from './runtimeTaskSidebarHelpers'
import { getNextRuntimeSidebarTaskVisibleLimit } from '@wegent/chat-core/runtime-sidebar'
import {
  getNextSidebarLocalTaskVisibleLimit,
  getSidebarLocalTaskPreview,
} from './sidebarLocalTaskPreview'

const DEVICE = {
  id: 1,
  device_id: 'local-device',
  name: 'Local',
  status: 'online',
  device_type: 'local',
  executor_version: '1.8.5',
} as DeviceInfo

function makeItem(
  taskId: string,
  options: {
    sidebarOrder?: number
    pinned?: boolean
    status?: string
    running?: boolean
    interactionStatus?: RuntimeTaskSummary['interactionStatus']
    recencyAt?: string | number
  } = {}
): RuntimeSidebarTaskItem {
  const task: RuntimeTaskSummary = {
    taskId,
    title: taskId,
    runtime: 'codex',
    workspacePath: '/workspace/chats',
    workspaceKind: 'chat',
    status: options.status ?? 'done',
    running: options.running ?? options.status === 'running',
    ...(options.sidebarOrder !== undefined ? { sidebarOrder: options.sidebarOrder } : {}),
    ...(options.pinned ? { pinned: true } : {}),
    ...(options.interactionStatus ? { interactionStatus: options.interactionStatus } : {}),
    ...(options.recencyAt !== undefined ? { recencyAt: options.recencyAt } : {}),
  }
  const workspace: RuntimeDeviceWorkspace = {
    deviceId: DEVICE.device_id,
    available: true,
    workspacePath: '/workspace/chats',
    workspaceKind: 'chat',
    tasks: [task],
  }
  return { workspace, task, pinned: Boolean(options.pinned) }
}

function makeGroups(count: number) {
  const items = Array.from({ length: count }, (_, index) =>
    makeItem(`task-${index + 1}`, { sidebarOrder: index + 1 })
  )
  return {
    items,
    groups: buildRuntimeSidebarDelegationGroups(items, [DEVICE]),
  }
}

describe('local task preview', () => {
  test('shows all tasks without controls up to five tasks', () => {
    const { groups } = makeGroups(RUNTIME_PROJECT_TASK_PREVIEW_LIMIT)
    const preview = getSidebarLocalTaskPreview(
      groups,
      RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
      null,
      new Set(),
      new Set()
    )
    expect(preview.visibleGroups).toHaveLength(5)
    expect(preview.hasHiddenTasks).toBe(false)
    expect(preview.canCollapse).toBe(false)
    expect(preview.dropAnchorGroup).toBeNull()
  })

  test('reveals six tasks only after expanding and allows collapsing back to five', () => {
    const { groups } = makeGroups(6)
    const initial = getSidebarLocalTaskPreview(groups, 5, null, new Set(), new Set())
    expect(initial.visibleGroups.map(group => group.parent.task.taskId)).toEqual([
      'task-1',
      'task-2',
      'task-3',
      'task-4',
      'task-5',
    ])
    expect(initial.hasHiddenTasks).toBe(true)
    expect(initial.canCollapse).toBe(false)
    expect(initial.parentCount).toBe(6)
    expect(initial.dropAnchorGroup?.parent.task.taskId).toBe('task-6')

    const expandedLimit = getNextRuntimeSidebarTaskVisibleLimit(5, initial.parentCount)
    expect(expandedLimit).toBe(6)
    const expanded = getSidebarLocalTaskPreview(groups, expandedLimit, null, new Set(), new Set())
    expect(expanded.visibleGroups).toHaveLength(6)
    expect(expanded.hasHiddenTasks).toBe(false)
    expect(expanded.canCollapse).toBe(true)

    const collapsed = getSidebarLocalTaskPreview(groups, 5, null, new Set(), new Set())
    expect(collapsed.visibleGroups).toHaveLength(5)
    expect(collapsed.hasHiddenTasks).toBe(true)
    expect(collapsed.canCollapse).toBe(false)
  })

  test('expands in ten-task steps until all tasks are visible', () => {
    const { groups } = makeGroups(22)
    let limit = RUNTIME_PROJECT_TASK_PREVIEW_LIMIT
    const counts: number[] = []
    for (let step = 0; step < 3; step += 1) {
      const preview = getSidebarLocalTaskPreview(groups, limit, null, new Set(), new Set())
      counts.push(preview.visibleGroups.length)
      expect(preview.hasHiddenTasks).toBe(step < 2)
      expect(preview.canCollapse).toBe(step > 0)
      limit = getNextRuntimeSidebarTaskVisibleLimit(limit, preview.parentCount)
    }
    expect(counts).toEqual([5, 15, 22])
    const finalPreview = getSidebarLocalTaskPreview(groups, limit, null, new Set(), new Set())
    expect(finalPreview.hasHiddenTasks).toBe(false)
    expect(finalPreview.canCollapse).toBe(true)
  })

  test('keeps running, queued, waiting, selected, and pinned tasks visible beyond the preview', () => {
    const items = Array.from({ length: 12 }, (_, index) =>
      makeItem(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    items[7] = makeItem('task-8-running', { sidebarOrder: 8, running: true, status: 'running' })
    items[8] = makeItem('task-9-queued', { sidebarOrder: 9, status: 'queued' })
    items[9] = makeItem('task-10-waiting', {
      sidebarOrder: 10,
      interactionStatus: 'waitingForUserInput',
    })
    items[10] = makeItem('task-11-pinned', { sidebarOrder: 11, pinned: true })
    const selectedItem = items[11]!
    const groups = buildRuntimeSidebarDelegationGroups(items, [DEVICE])
    const runningKeys = new Set([
      getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(items[7]!.workspace, items[7]!.task)),
    ])
    const waitingKeys = new Set([
      getRuntimeTaskLifecycleKey(getRuntimeTaskAddress(items[9]!.workspace, items[9]!.task)),
    ])
    const preview = getSidebarLocalTaskPreview(
      groups,
      5,
      getRuntimeTaskAddress(selectedItem.workspace, selectedItem.task),
      runningKeys,
      waitingKeys
    )
    const visibleIds = preview.visibleGroups.map(group => group.parent.task.taskId)
    expect(visibleIds).toContain('task-8-running')
    expect(visibleIds).toContain('task-9-queued')
    expect(visibleIds).toContain('task-10-waiting')
    expect(visibleIds).toContain('task-11-pinned')
    expect(visibleIds).toContain('task-12')
    expect(preview.hasHiddenTasks).toBe(true)
    expect(preview.canCollapse).toBe(false)
  })

  test('promotes a native waiting task even without a live waiting key', () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      makeItem(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    items[6] = makeItem('task-7-waiting', {
      sidebarOrder: 7,
      status: 'waiting_input',
    })
    const groups = buildRuntimeSidebarDelegationGroups(items, [DEVICE])

    const preview = getSidebarLocalTaskPreview(groups, 5, null, new Set(), new Set())
    expect(preview.visibleGroups.map(group => group.parent.task.taskId)).toContain('task-7-waiting')
  })

  test('uses the next hidden task as the drop anchor and keeps the selected last task at the end', () => {
    const { groups, items } = makeGroups(12)
    const defaultPreview = getSidebarLocalTaskPreview(groups, 5, null, new Set(), new Set())
    expect(defaultPreview.dropAnchorGroup?.parent.task.taskId).toBe('task-6')

    const selectedMiddle = items[9]!
    const middlePreview = getSidebarLocalTaskPreview(
      groups,
      5,
      getRuntimeTaskAddress(selectedMiddle.workspace, selectedMiddle.task),
      new Set(),
      new Set()
    )
    expect(middlePreview.visibleGroups.map(group => group.parent.task.taskId)).toContain('task-10')
    expect(middlePreview.dropAnchorGroup?.parent.task.taskId).toBe('task-11')

    const selectedLast = items[11]!
    const lastPreview = getSidebarLocalTaskPreview(
      groups,
      5,
      getRuntimeTaskAddress(selectedLast.workspace, selectedLast.task),
      new Set(),
      new Set()
    )
    expect(lastPreview.visibleGroups.at(-1)?.parent.task.taskId).toBe('task-12')
    expect(lastPreview.dropAnchorGroup).toBeNull()
  })

  test('ignores a stale running flag when building the visible task projection', () => {
    const items = Array.from({ length: 6 }, (_, index) =>
      makeItem(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    items[5] = makeItem('task-6-stale-running', {
      sidebarOrder: 6,
      running: true,
      status: 'running',
    })
    const groups = buildRuntimeSidebarDelegationGroups(items, [DEVICE])
    const preview = getSidebarLocalTaskPreview(groups, 5, null, new Set(), new Set())
    expect(preview.visibleGroups).toHaveLength(5)
    expect(preview.visibleGroups.map(group => group.parent.task.taskId)).not.toContain(
      'task-6-stale-running'
    )
    expect(preview.hasHiddenTasks).toBe(true)
  })

  test('advances show more past promoted tasks so each click reveals up to ten more hidden tasks', () => {
    const items = Array.from({ length: 30 }, (_, index) =>
      makeItem(`task-${index + 1}`, { sidebarOrder: index + 1 })
    )
    const runningKeys = new Set<string>()
    for (let index = 5; index < 15; index += 1) {
      items[index] = makeItem(`task-${index + 1}`, {
        sidebarOrder: index + 1,
        running: true,
        status: 'running',
      })
      runningKeys.add(
        getRuntimeTaskLifecycleKey(
          getRuntimeTaskAddress(items[index]!.workspace, items[index]!.task)
        )
      )
    }
    const groups = buildRuntimeSidebarDelegationGroups(items, [DEVICE])
    const initial = getSidebarLocalTaskPreview(groups, 5, null, runningKeys, new Set())
    expect(initial.visibleGroups).toHaveLength(15)
    expect(initial.hasHiddenTasks).toBe(true)

    const nextLimit = getNextSidebarLocalTaskVisibleLimit(groups, 5, null, runningKeys, new Set())
    expect(nextLimit).toBe(25)
    const expanded = getSidebarLocalTaskPreview(groups, nextLimit, null, runningKeys, new Set())
    expect(expanded.visibleGroups).toHaveLength(25)
    expect(expanded.visibleGroups.map(group => group.parent.task.taskId)).toContain('task-16')
    expect(expanded.hasHiddenTasks).toBe(true)

    const finalLimit = getNextSidebarLocalTaskVisibleLimit(
      groups,
      nextLimit,
      null,
      runningKeys,
      new Set()
    )
    expect(finalLimit).toBe(30)
    expect(
      getSidebarLocalTaskPreview(groups, finalLimit, null, runningKeys, new Set()).hasHiddenTasks
    ).toBe(false)
  })
})
