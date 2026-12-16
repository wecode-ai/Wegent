import type { NotificationTaskRegistry } from './notificationTaskRegistry'
import { createContext, useContext } from 'react'
import type { RuntimeTaskReminderState } from '@/features/workbench/runtimeTaskReminders'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeTaskAddress, DeviceInfo } from '@/types/api'

export type TaskSource = Pick<
  RuntimeTaskReminderState,
  | 'items'
  | 'runningProjectIssues'
  | 'unreadTaskKeys'
  | 'markRuntimeTaskRead'
  | 'unreadMessageCounts'
> & {
  services?: WorkbenchServices
  devices?: DeviceInfo[]
  currentAddress?: RuntimeTaskAddress | null
  userId?: number
  refresh?: () => Promise<unknown>
}

/**
 * The assignment binding every task started from an Issue dispatch shares,
 * whether the user opened a notification or replied in the Issue timeline.
 */
export interface IssueTaskDispatchInput {
  humanAssignmentId: string
  dispatchId: string
  roundId: string
  assignmentId: string
  taskTitle: string
  instructions: string
  workflowStageId?: string
}

export interface IssueDispatchPersonalTaskAction extends IssueTaskDispatchInput {
  projectId: string
  itemId: string
  issueId: string
  dispatchTaskId: string
  idempotencyKey: string
}

export function issueDispatchPersonalTaskInput(
  action: Pick<IssueTaskDispatchInput, 'taskTitle' | 'instructions'>
): string {
  return `${action.taskTitle}\n\n${action.instructions}`
}

export interface NotificationTaskContextValue {
  taskSource: TaskSource | null
}

export const NotificationTaskRegistryContext = createContext<NotificationTaskRegistry | null>(null)

export const NotificationTaskContext = createContext<NotificationTaskContextValue | null>(null)

export function useNotificationTaskSource(): TaskSource | null {
  return useContext(NotificationTaskContext)?.taskSource ?? null
}
