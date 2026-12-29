import { createContext, useContext, type RefObject } from 'react'
import type {
  ScheduleOwner,
  AutomationNavigationHandle,
} from '@/features/dsh-runtime/EmbeddedAutomations'

export type Scope = 'assistant' | 'personal'
export type InitialSchedule = { prompt: string; owner: ScheduleOwner }

export interface ScheduleController {
  mode: Scope | null
  initialSchedule?: InitialSchedule
  show(mode: Scope, draft?: InitialSchedule): void
  requestLeave(action: () => void): void
}

export const ScheduleEditorContext =
  createContext<RefObject<AutomationNavigationHandle | null> | null>(null)
export const ScheduleContext = createContext<ScheduleController | null>(null)

export function useStandInSchedules() {
  return useContext(ScheduleContext)
}
