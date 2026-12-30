import {
  RUNTIME_PROJECT_TASK_EXPAND_STEP,
  RUNTIME_PROJECT_TASK_PREVIEW_LIMIT,
} from '@wegent/chat-core/runtime-sidebar'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  getDelegationParentItems,
  getVisibleRuntimeSidebarDelegationGroups,
  type RuntimeSidebarDelegationGroup,
} from './runtimeSidebarDelegationTree'
import {
  hasExpandedRuntimeSidebarTaskItems,
  hasHiddenRuntimeSidebarTaskItems,
} from './runtimeTaskSidebarHelpers'

export interface SidebarLocalTaskPreview {
  visibleGroups: RuntimeSidebarDelegationGroup[]
  dropAnchorGroup: RuntimeSidebarDelegationGroup | null
  parentCount: number
  hasHiddenTasks: boolean
  canCollapse: boolean
}

export const EMPTY_SIDEBAR_LOCAL_TASK_PREVIEW: SidebarLocalTaskPreview = {
  visibleGroups: [],
  dropAnchorGroup: null,
  parentCount: 0,
  hasHiddenTasks: false,
  canCollapse: false,
}

export function getSidebarLocalTaskPreview(
  groups: RuntimeSidebarDelegationGroup[],
  visibleLimit: number,
  currentRuntimeTask: RuntimeTaskAddress | null | undefined,
  runningTaskKeys?: ReadonlySet<string>,
  waitingTaskKeys?: ReadonlySet<string>
): SidebarLocalTaskPreview {
  if (groups.length === 0) return EMPTY_SIDEBAR_LOCAL_TASK_PREVIEW
  const visibleGroups = getVisibleRuntimeSidebarDelegationGroups(
    groups,
    visibleLimit,
    currentRuntimeTask?.taskId,
    runningTaskKeys,
    waitingTaskKeys,
    currentRuntimeTask ? getRuntimeTaskLifecycleKey(currentRuntimeTask) : null,
    true
  )
  const parentItems = getDelegationParentItems(groups)
  const visibleParentItems = getDelegationParentItems(visibleGroups)
  return {
    visibleGroups,
    dropAnchorGroup: getDropAnchorGroup(groups, visibleGroups),
    parentCount: parentItems.length,
    hasHiddenTasks: hasHiddenRuntimeSidebarTaskItems(parentItems, visibleParentItems),
    canCollapse: hasExpandedRuntimeSidebarTaskItems(parentItems, visibleLimit),
  }
}

export function getNextSidebarLocalTaskVisibleLimit(
  groups: RuntimeSidebarDelegationGroup[],
  visibleLimit: number,
  currentRuntimeTask: RuntimeTaskAddress | null | undefined,
  runningTaskKeys?: ReadonlySet<string>,
  waitingTaskKeys?: ReadonlySet<string>
): number {
  const totalCount = getDelegationParentItems(groups).length
  if (totalCount === 0) return RUNTIME_PROJECT_TASK_PREVIEW_LIMIT
  const currentLimit = Math.max(RUNTIME_PROJECT_TASK_PREVIEW_LIMIT, visibleLimit)
  if (currentLimit >= totalCount) return totalCount
  const currentVisibleCount = getSidebarLocalTaskPreview(
    groups,
    currentLimit,
    currentRuntimeTask,
    runningTaskKeys,
    waitingTaskKeys
  ).visibleGroups.length
  const targetVisibleCount = Math.min(
    currentVisibleCount + RUNTIME_PROJECT_TASK_EXPAND_STEP,
    totalCount
  )
  let nextLimit = Math.min(currentLimit + RUNTIME_PROJECT_TASK_EXPAND_STEP, totalCount)
  while (nextLimit < totalCount) {
    const nextVisibleCount = getSidebarLocalTaskPreview(
      groups,
      nextLimit,
      currentRuntimeTask,
      runningTaskKeys,
      waitingTaskKeys
    ).visibleGroups.length
    if (nextVisibleCount >= targetVisibleCount) return nextLimit
    nextLimit = Math.min(nextLimit + RUNTIME_PROJECT_TASK_EXPAND_STEP, totalCount)
  }
  return totalCount
}

function getDropAnchorGroup(
  groups: RuntimeSidebarDelegationGroup[],
  visibleGroups: RuntimeSidebarDelegationGroup[]
): RuntimeSidebarDelegationGroup | null {
  if (visibleGroups.length === 0) return groups[0] ?? null
  const visibleKeys = new Set(visibleGroups.map(group => group.key))
  const lastVisibleKey = visibleGroups[visibleGroups.length - 1]!.key
  let lastVisibleIndex = -1
  for (let index = 0; index < groups.length; index += 1) {
    if (groups[index]!.key === lastVisibleKey) {
      lastVisibleIndex = index
      break
    }
  }
  for (let index = lastVisibleIndex + 1; index < groups.length; index += 1) {
    const group = groups[index]!
    if (!visibleKeys.has(group.key)) return group
  }
  return null
}
