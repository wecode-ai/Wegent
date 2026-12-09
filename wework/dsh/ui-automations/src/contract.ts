import type { Ref } from 'react'

export interface AutomationNavigationHandle {
  requestLeave(action: () => void): void
  returnToList?(): void
}

export interface AutomationPageProps {
  embedded?: boolean
  ref?: Ref<AutomationNavigationHandle>
  onEditorChange?(open: boolean, dirty: boolean): void
  onNavigate?(action: () => void): void
  standInDeviceId?: string
  initialAutomationId?: string
  detailOnly?: boolean
  onClose?(): void
  standInOwner?: { userId: number; roleId: string }
}
