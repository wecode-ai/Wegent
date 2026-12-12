import type { StandInRole } from '@/api/personalStandIn'
import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'
import { listAcpSubAdapters } from './adapters/registry'

export function usesReadOnlyAcpModelBinding(
  role: Pick<StandInRole, 'model' | 'taskPermissions'>
): boolean {
  return listAcpSubAdapters().some(adapter => adapter.usesReadOnlyModelBinding?.(role))
}

export function resolveProtectedAcpTaskModelName(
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
