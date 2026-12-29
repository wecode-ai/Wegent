import type { WeworkNotification } from '@/api/notifications'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import {
  normalizeRuntimeTaskSummary,
  runtimeTaskTrackingExecutionStatus,
  runtimeTaskSummaryTrackingExecutionStatus,
} from '@/features/workbench/runtimeTaskLifecycle/projection'
import { weworkIssueScheme, weworkPersonalIssueScheme } from './scheme'
import type { TFunction } from 'i18next'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'

export function standInStartFailureCopy(t: TFunction<'common'>, itemTitle: string, code?: string) {
  return {
    title: t('notifications.stand_in_start_failure_title', { itemTitle }),
    body:
      code === 'workspace_unavailable' || code === 'workspace_not_git'
        ? getStandInErrorMessage({ code })
        : t('notifications.stand_in_start_failure_detail'),
  }
}

export interface StandInNotificationState {
  deviceId: string
  taskId: string
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'
  summary: string
  updatedAt: string
  turnId?: string
}

export type StandInNotification = Omit<WeworkNotification, 'payload'> & {
  payload: WeworkNotification['payload'] & {
    standIn?: StandInNotificationState
    standInLookupPending?: boolean
    standInLookupError?: string
  }
  runtimeItem?: RuntimeTaskReminderItem
}

function runtimeTimestamp(value: string | number | null | undefined): number {
  const parsed = value == null ? 0 : new Date(value).getTime()
  return Number.isFinite(parsed) ? parsed : 0
}

export function standInOrigin(item: RuntimeTaskReminderItem) {
  const origin = item.task.runtimeHandle?.origin
  if (
    !origin ||
    typeof origin !== 'object' ||
    !('initiatedBy' in origin) ||
    origin.initiatedBy !== 'stand_in'
  )
    return null
  const record = origin as Record<string, unknown>
  if (
    typeof record.cloudProjectId !== 'string' ||
    !record.cloudProjectId.trim() ||
    typeof record.loopItemId !== 'string' ||
    !record.loopItemId.trim()
  )
    return null
  return record as Record<string, unknown> & { cloudProjectId: string; loopItemId: string }
}

export function standInIndependentIssueOrigin(item: RuntimeTaskReminderItem) {
  const origin = item.task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (
    origin?.type !== 'issue_dispatch' ||
    origin.initiatedBy !== 'stand_in' ||
    origin.projectStore !== 'independent' ||
    typeof origin.loopItemId !== 'string' ||
    !/^[a-zA-Z0-9-]+$/.test(origin.loopItemId)
  )
    return null
  return origin as Record<string, unknown> & { projectStore: 'independent'; loopItemId: string }
}

export function standInIssueLink(item: RuntimeTaskReminderItem): string | null {
  const independent = standInIndependentIssueOrigin(item)
  if (independent) return weworkPersonalIssueScheme(independent.loopItemId)
  const project = standInOrigin(item)
  if (!project) return null
  return weworkIssueScheme(
    project.cloudProjectId,
    project.loopItemId,
    project.projectStore === 'local' ? 'local' : 'backend'
  )
}

export function standInState(
  item: Pick<RuntimeTaskReminderItem, 'task' | 'address' | 'lifecycle'>
): StandInNotificationState {
  const task = normalizeRuntimeTaskSummary(item.task)
  const lifecycle = item.lifecycle
  const executionStatus =
    (lifecycle && runtimeTaskTrackingExecutionStatus(lifecycle)) ??
    runtimeTaskSummaryTrackingExecutionStatus(task)
  const interactionStatus = lifecycle ? lifecycle.interactionStatus : task.interactionStatus
  const status = interactionStatus
    ? 'waiting'
    : executionStatus === 'cancelled'
      ? 'cancelled'
      : executionStatus === 'failed'
        ? 'failed'
        : executionStatus === 'succeeded' || executionStatus === 'archived'
          ? 'completed'
          : 'running'
  const timestamp = status === 'waiting' ? task.updatedAt : (task.completedAt ?? task.updatedAt)
  const taskTurnId = task.runtimeHandle?.lastTurnId
  return {
    ...item.address,
    turnId:
      item.lifecycle?.turn.latestId ?? (typeof taskTurnId === 'string' ? taskTurnId : undefined),
    status,
    summary: task.error ?? '',
    updatedAt: new Date(runtimeTimestamp(timestamp)).toISOString(),
  }
}

export function standInVersion(state: StandInNotificationState): string {
  if (state.turnId) {
    return `${state.status}:turn:${state.turnId}${state.status === 'waiting' ? `:${state.updatedAt}` : ''}`
  }
  return `${state.status}:${state.updatedAt}`
}

export function matchesStandInVersion(
  version: string | undefined,
  state: StandInNotificationState
): boolean {
  // Accept existing timestamp markers while migrating to turn identity.
  return version === standInVersion(state) || version === `${state.status}:${state.updatedAt}`
}

export function assignmentKey(projectId: string, itemId: string, humanAssignmentId: unknown) {
  return `${projectId}\0${itemId}\0${humanAssignmentId ?? ''}`
}

export function cloudAssignmentKey(origin: NonNullable<ReturnType<typeof standInOrigin>>) {
  return origin.projectStore === 'local'
    ? undefined
    : assignmentKey(origin.cloudProjectId, origin.loopItemId, origin.humanAssignmentId)
}

// Each cloud notice can own at most one execution. Consume duplicate notices in inbox order.
function assignmentIndexes(notifications: WeworkNotification[]) {
  const indexes = new Map<string, number[]>()
  for (let i = notifications.length - 1; i >= 0; i--) {
    const { kind, payload } = notifications[i]
    if (kind !== 'issue_dispatch_assignment' || !payload.projectId || !payload.itemId) continue
    const key = assignmentKey(payload.projectId, payload.itemId, payload.humanAssignmentId)
    const entries = indexes.get(key)
    if (entries) entries.push(i)
    else indexes.set(key, [i])
  }
  return indexes
}

export function mergeStandInNotifications(
  notifications: WeworkNotification[],
  items: RuntimeTaskReminderItem[]
): StandInNotification[] {
  const result: StandInNotification[] = [...notifications]
  const indexes = assignmentIndexes(notifications)
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item.key)) continue
    seen.add(item.key)
    const origin = standInOrigin(item)
    if (!origin) continue
    const key = cloudAssignmentKey(origin)
    const index = key ? indexes.get(key)?.pop() : undefined
    const state = standInState(item)
    const url = weworkIssueScheme(
      origin.cloudProjectId,
      origin.loopItemId,
      origin.projectStore === 'local' ? 'local' : 'backend'
    )
    const notification: StandInNotification =
      index !== undefined
        ? result[index]
        : {
            id: `stand-in:${encodeURIComponent(item.key)}`,
            kind: 'issue_dispatch_assignment',
            title: item.task.title,
            body: '',
            url,
            created_at: new Date(runtimeTimestamp(item.task.createdAt)).toISOString(),
            read_at: 'read',
            payload: {
              projectId: origin.cloudProjectId,
              itemId: origin.loopItemId,
              humanAssignmentId: String(origin.humanAssignmentId),
              taskTitle: item.task.title,
              projectName: item.projectName,
            },
          }
    const merged = {
      ...notification,
      runtimeItem: item,
      url,
      payload: {
        ...notification.payload,
        projectName: notification.payload.projectName || item.projectName,
        standIn: state,
      },
    }
    result[index ?? result.length] = merged
  }
  return result
}
