import { createContext } from 'react'
import type { UserPreferences } from '@/types/api'
import type { WorkbenchContextValue, WorkbenchPaneContextValue } from './workbenchContextTypes'
import type { RuntimeTaskReminderState } from './runtimeTaskReminders'

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null)
export const WorkbenchPaneContext = createContext<WorkbenchPaneContextValue | null>(null)
export const ComposerPreferencesContext = createContext<
  Required<Pick<UserPreferences, 'send_key' | 'follow_up_behavior'>>
>({ send_key: 'enter', follow_up_behavior: 'queue' })
export const RuntimeTaskRemindersContext = createContext<RuntimeTaskReminderState | null>(null)
export const WorkbenchQueueActionsContext = createContext<Pick<
  WorkbenchContextValue,
  'forceStartRuntimeTask' | 'reorderQueuedRuntimeTask' | 'setWorkbenchError'
> | null>(null)

export const WorkbenchSidebarRemindersContext = createContext<Pick<
  RuntimeTaskReminderState,
  'unreadTaskKeys' | 'unreadMessageCounts' | 'markRuntimeTaskRead'
> | null>(null)

export const WorkbenchOwnerLeaseContext = createContext<(() => () => void) | null>(null)
