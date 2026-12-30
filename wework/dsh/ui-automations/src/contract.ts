import type { Ref } from 'react'

export interface AutomationNavigationHandle {
  requestLeave(action: () => void): void
  returnToList?(): void
}

export interface ScheduleOwnerAddress {
  userId: number
  roleId: string
  deviceId: string
}

export interface ScheduleOwner extends ScheduleOwnerAddress {
  name: string
}

export function scheduleOwnerKey(owner: Pick<ScheduleOwnerAddress, 'roleId' | 'deviceId'>) {
  return JSON.stringify([owner.roleId, owner.deviceId])
}

export interface ScheduleDirectory {
  userId: number
  members: ReadonlyMap<string, ScheduleOwner>
  /** Includes previous executors for reads. Only current members can own new schedules. */
  deviceIds: readonly string[]
}

export interface AutomationPageProps {
  embedded?: boolean
  active?: boolean
  scheduleDirectory?: ScheduleDirectory
  /** Only used when creating a draft without an explicit executor. */
  preferredScheduleOwner?: ScheduleOwnerAddress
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
