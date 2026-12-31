import type { ExecutorClient } from '@/api/executorAccess'
import type { User } from '@/types/api'
import type { WorkbenchSessionState } from './workbenchSessionState'
import type { WorkbenchServices } from './workbenchServices'

export interface WorkbenchDataRefreshOptions {
  user: User
  ownershipKey?: string
  stateSource: Pick<
    WorkbenchSessionState,
    'getSnapshot' | 'dispatch' | 'applyRuntimeTaskSnapshot' | 'lifecycleStore'
  >
  executorClient: ExecutorClient
  services: WorkbenchServices
  canNavigate?: () => boolean
  /** Only read the device inventory; a read-only surface never loads runtime work. */
  devicesOnly?: boolean
}
