export const RUNTIME_PROJECT_TASK_PREVIEW_LIMIT = 5
export const RUNTIME_PROJECT_TASK_EXPAND_STEP = 10

export function getNextRuntimeSidebarTaskVisibleLimit(currentLimit: number, totalCount: number) {
  return Math.min(
    Math.max(RUNTIME_PROJECT_TASK_PREVIEW_LIMIT, currentLimit) + RUNTIME_PROJECT_TASK_EXPAND_STEP,
    totalCount
  )
}

export function isRuntimeTaskQueued(task: { status?: string | null }): boolean {
  return task.status?.trim().toLowerCase() === 'queued'
}
