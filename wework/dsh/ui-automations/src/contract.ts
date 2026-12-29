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

export function scheduleOwnerKey(owner: Pick<ScheduleOwner, 'roleId' | 'deviceId'>) {
  return JSON.stringify([owner.roleId, owner.deviceId])
}

export interface ScheduleDirectory {
  userId: number
  members: ReadonlyMap<string, ScheduleOwner>
  /** Includes previous executors for reads. Only current members can own new schedules. */
  deviceIds: readonly string[]
  preferred?: string
}

export interface AutomationPageProps {
  embedded?: boolean
  active?: boolean
  scheduleDirectory?: ScheduleDirectory
  /** The host is displaying a pending or failed assistant lookup. */
  directoryIncomplete?: boolean
  ref?: Ref<AutomationNavigationHandle>
  onEditorChange?(open: boolean, dirty: boolean): void
  onNavigate?(action: () => void): void
  standInDeviceId?: string
  initialSchedule?: { prompt: string }
  scheduleOwnerName?: string
  standInOwner?: { userId: number; roleId: string }
}
