import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'

export function isHomeAssignee(
  item: Pick<WorkspaceMyWorkItem, 'assignee_user_id'>,
  viewer: string | number | ReadonlySet<string>
): boolean {
  if (item.assignee_user_id == null) return false
  const id = String(item.assignee_user_id)
  return typeof viewer === 'object' ? viewer.has(id) : id === String(viewer)
}

export function isOpenHomeAssignment(
  item: Pick<WorkspaceMyWorkItem, 'status' | 'archived_at' | 'assignee_user_id'>,
  viewer: string | number | ReadonlySet<string>
): boolean {
  return (
    !item.archived_at &&
    item.status !== 'completed' &&
    item.status !== 'cancelled' &&
    item.status !== 'archived' &&
    isHomeAssignee(item, viewer)
  )
}

type HomeAssignment = Pick<
  WorkspaceMyWorkItem,
  'assignee_user_id' | 'assignment_history' | 'assignment_context'
>

/** Age belongs to the current human assignment, never the Issue's creation date. */
export function currentAssignmentTime(issue: HomeAssignment) {
  if (issue.assignee_user_id == null) return null
  const last = issue.assignment_history?.at(-1)
  const raw =
    issue.assignment_context?.created_at ??
    (last?.to_type === 'user' && String(last.to_id) === String(issue.assignee_user_id)
      ? last.at
      : null)
  if (!raw) return null
  const instant = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`
  const milliseconds = Date.parse(instant)
  return Number.isFinite(milliseconds) ? { instant, milliseconds } : null
}

export function personalHomeAssignmentAt(
  issue: HomeAssignment,
  viewers: readonly (string | number)[]
): string | null {
  if (!viewers.some(id => isHomeAssignee(issue, id))) return null
  return currentAssignmentTime(issue)?.instant ?? null
}

export function personalHomeAssignmentDuration(
  at: string,
  locale: string,
  now = Date.now()
): string {
  const minutes = Math.max(1, Math.floor((now - Date.parse(at)) / 60_000))
  const [unit, count] =
    minutes >= 1440
      ? (['day', Math.floor(minutes / 1440)] as const)
      : minutes >= 60
        ? (['hour', Math.floor(minutes / 60)] as const)
        : (['minute', minutes] as const)
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(count)
}
