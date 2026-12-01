import { useCallback, useMemo, useState } from 'react'

import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import type { RuntimeProjectWork } from '@/types/api'
import { getRuntimeSidebarTaskItems } from './runtimeTaskSidebarHelpers'

interface RunningProjectCollapseState {
  scope: string
  observedRunningTaskKeys: ReadonlySet<string>
  observedSelectionKey: string | null
  collapsedProjectIds: ReadonlySet<number>
}

function sameKeys(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  if (left.size !== right.size) return false
  for (const key of left) {
    if (!right.has(key)) return false
  }
  return true
}

export function useAutoCollapseRunningProjects({
  scope,
  projects,
  runningTaskKeys,
  selectedProjectId,
  selectionKey,
}: {
  scope: string
  projects: RuntimeProjectWork[]
  runningTaskKeys: ReadonlySet<string>
  selectedProjectId: number | null
  selectionKey: string | null
}) {
  const projectIdByTaskKey = useMemo(() => {
    const projectIdByTaskKey = new Map<string, number>()
    for (const projectWork of projects) {
      const projectId = runtimeProjectUiId(projectWork.project)
      for (const { workspace, task } of getRuntimeSidebarTaskItems(projectWork.deviceWorkspaces)) {
        projectIdByTaskKey.set(
          getRuntimeTaskLifecycleKey({
            deviceId: workspace.deviceId,
            taskId: task.taskId,
          }),
          projectId
        )
      }
    }
    return projectIdByTaskKey
  }, [projects])
  const projectIds = useMemo(
    () => new Set(projects.map(projectWork => runtimeProjectUiId(projectWork.project))),
    [projects]
  )
  const projectRunningTaskKeys = useMemo(
    () => new Set([...runningTaskKeys].filter(key => projectIdByTaskKey.has(key))),
    [projectIdByTaskKey, runningTaskKeys]
  )
  const [state, setState] = useState<RunningProjectCollapseState>(() => ({
    scope,
    observedRunningTaskKeys: new Set(),
    observedSelectionKey: selectionKey,
    collapsedProjectIds: new Set(),
  }))

  let current = state
  if (state.scope !== scope) {
    current = {
      scope,
      observedRunningTaskKeys: new Set(),
      observedSelectionKey: selectionKey,
      collapsedProjectIds: new Set(),
    }
  }
  const startedProjectIds = new Set<number>()
  if (!sameKeys(current.observedRunningTaskKeys, projectRunningTaskKeys)) {
    const collapsedProjectIds = new Set(
      [...current.collapsedProjectIds].filter(projectId => projectIds.has(projectId))
    )
    for (const taskKey of projectRunningTaskKeys) {
      if (current.observedRunningTaskKeys.has(taskKey)) continue
      const projectId = projectIdByTaskKey.get(taskKey)
      if (projectId !== undefined) {
        collapsedProjectIds.add(projectId)
        startedProjectIds.add(projectId)
      }
    }
    current = {
      scope,
      observedRunningTaskKeys: projectRunningTaskKeys,
      observedSelectionKey: current.observedSelectionKey,
      collapsedProjectIds,
    }
  }
  if (current.observedSelectionKey !== selectionKey) {
    const collapsedProjectIds = new Set(current.collapsedProjectIds)
    if (
      selectedProjectId !== null &&
      !startedProjectIds.has(selectedProjectId) &&
      collapsedProjectIds.has(selectedProjectId)
    ) {
      collapsedProjectIds.delete(selectedProjectId)
    }
    current = { ...current, observedSelectionKey: selectionKey, collapsedProjectIds }
  }
  if (current !== state) setState(current)

  const autoCollapsedProjectIds = useMemo(
    () => new Set([...current.collapsedProjectIds].filter(projectId => projectIds.has(projectId))),
    [current.collapsedProjectIds, projectIds]
  )
  const runningProjectIds = useMemo(
    () =>
      new Set(
        [...projectRunningTaskKeys].flatMap(taskKey => {
          const projectId = projectIdByTaskKey.get(taskKey)
          return projectId === undefined ? [] : [projectId]
        })
      ),
    [projectIdByTaskKey, projectRunningTaskKeys]
  )
  const setProjectAutoCollapsed = useCallback((projectId: number, collapsed: boolean) => {
    setState(previous => {
      const wasCollapsed = previous.collapsedProjectIds.has(projectId)
      if (wasCollapsed === collapsed) return previous
      const next = new Set(previous.collapsedProjectIds)
      if (collapsed) next.add(projectId)
      else next.delete(projectId)
      return { ...previous, collapsedProjectIds: next }
    })
  }, [])

  return { autoCollapsedProjectIds, runningProjectIds, setProjectAutoCollapsed }
}
