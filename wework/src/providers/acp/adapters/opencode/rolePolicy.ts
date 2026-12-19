import type { StandInRole } from '@/api/personalStandIn'
import { OPENCODE_ACP_PROVIDER_ID } from '../../../contracts'

export function usesReadOnlyOpenCodeModelBinding(
  role: Pick<StandInRole, 'model' | 'taskPermissions'>
): boolean {
  return (
    role.model?.runtime === 'acp' &&
    role.model.provider === OPENCODE_ACP_PROVIDER_ID &&
    (role.taskPermissions?.permissionMode ?? 'read-only') === 'read-only' &&
    (role.taskPermissions?.commandApproval ?? 'manual') === 'manual'
  )
}
