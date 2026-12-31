import { createContext, type RefObject } from 'react'
import type { FirstUseSession } from '../discovery/useFirstUseGuide'
import type { UserPreferences } from '@/types/api'
import type { WorkbenchContextValue, WorkbenchPaneContextValue } from './workbenchContextTypes'
import type { RuntimeTaskReminderState, SidebarUnread } from './runtimeTaskReminders'

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null)
export const WorkbenchPaneContext = createContext<WorkbenchPaneContextValue | null>(null)
export const TaskHomeContext = createContext<
  (FirstUseSession & { inventory: 'empty' | 'populated' | undefined }) | null
>(null)
export const ComposerPreferencesContext = createContext<
  Pick<UserPreferences, 'send_key' | 'follow_up_behavior'>
>({})
export const RuntimeTaskRemindersContext = createContext<RuntimeTaskReminderState | null>(null)
export const WorkbenchQueueActionsContext = createContext<Pick<
  WorkbenchContextValue,
  'forceStartRuntimeTask' | 'reorderQueuedRuntimeTask' | 'setWorkbenchError'
> | null>(null)

export const WorkbenchTaskStatusContext = createContext<
  | (Pick<
      WorkbenchPaneContextValue,
      'setWorkbenchError' | 'sendRuntimePaneGuidance' | 'sendRuntimePaneMessage'
    > & {
      deviceApi?: WorkbenchPaneContextValue['services']['deviceApi']
    })
  | null
>(null)

export const SidebarUnreadReaderContext = createContext<(() => SidebarUnread) | null>(null)

export const WorkbenchSidebarRemindersContext = createContext<
  | (Pick<
      RuntimeTaskReminderState,
      'unreadTaskKeys' | 'markRuntimeTaskRead' | 'unreadKeySource'
    > & { unreadByView: SidebarUnread })
  | null
>(null)

export const WorkbenchOwnerLeaseContext = createContext<(() => () => void) | null>(null)

// Switching to the task view commits its actions before the originating sidebar continues.
export type TaskNavigation = Pick<
  WorkbenchPaneContextValue,
  | 'startNewChat'
  | 'startStandaloneChat'
  | 'startNewProjectChat'
  | 'selectStandaloneDevice'
  | 'openStandaloneWorkspace'
  | 'openRuntimeTask'
>
export const ActiveTaskNavigationContext = createContext<RefObject<TaskNavigation | null> | null>(
  null
)
