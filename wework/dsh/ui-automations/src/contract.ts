import type { Ref } from 'react'

export interface AutomationNavigationHandle {
  requestLeave(action: () => void): void
  returnToList?(): void
}

export interface ScheduleOwner {
  userId: number
  roleId: string
  name: string
  deviceId: string
}

export interface AutomationPageProps {
  embedded?: boolean
  active?: boolean
  scheduleDirectory?: {
    userId: number
    members: ReadonlyMap<string, ScheduleOwner>
    byRole: ReadonlyMap<string, ScheduleOwner>
    preferred?: string
    open(id: string, owner: ScheduleOwner): void
  }
  ref?: Ref<AutomationNavigationHandle>
  onEditorChange?(open: boolean, dirty: boolean): void
  onNavigate?(action: () => void): void
  standInDeviceId?: string
  initialAutomationId?: string
  initialSchedule?: { prompt: string }
  scheduleOwnerName?: string
  detailOnly?: boolean
  onClose?(): void
  standInOwner?: { userId: number; roleId: string }
}
