import type { StandInRole } from '@/api/personalStandIn'
import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'

export function usesReadOnlyModelBinding(
  role: Pick<StandInRole, 'model' | 'taskPermissions'>
): boolean {
  return (
    role.model?.runtime === 'acp' &&
    role.model.provider === 'acp-opencode' &&
    (role.taskPermissions?.permissionMode ?? 'read-only') === 'read-only' &&
    (role.taskPermissions?.commandApproval ?? 'manual') === 'manual'
  )
}

export function protectedTaskModelName(
  address: RuntimeTaskAddress,
  task: RuntimeTaskSummary | null
): string | undefined {
  if ((task?.runtime ?? address.runtime) !== 'acp') return
  const modelName = (handle: RuntimeTaskAddress['runtimeHandle']) => {
    const model = handle?.protectedAcpCloudModel
    if (typeof model === 'object' && model !== null && 'name' in model) {
      return typeof model.name === 'string' ? model.name.trim() || undefined : undefined
    }
  }
  return modelName(task?.runtimeHandle) ?? modelName(address.runtimeHandle)
}
