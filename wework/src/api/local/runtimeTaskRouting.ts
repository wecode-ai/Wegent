import type { RuntimeTaskCreateRequest, RuntimeTaskMaterializeResponse } from '@/types/api'

export interface RuntimeTaskRouting {
  materializeRuntimeTask?: (
    request: RuntimeTaskCreateRequest
  ) => Promise<RuntimeTaskMaterializeResponse>
  resolveCloudDeviceId?: (boundDeviceId?: string) => Promise<string>
}

type ExecutionTarget = Pick<
  RuntimeTaskCreateRequest,
  'origin' | 'cloudProjectId' | 'wegentTeamId' | 'deviceId' | 'executionDeviceId'
>

export function executionDeviceFor(
  { origin, cloudProjectId, wegentTeamId, deviceId, executionDeviceId }: ExecutionTarget,
  { resolveCloudDeviceId }: RuntimeTaskRouting
): string | undefined | Promise<string> {
  if (!resolveCloudDeviceId || origin?.projectStore === 'local') return executionDeviceId
  if (cloudProjectId || origin?.cloudProjectId || wegentTeamId) {
    return resolveCloudDeviceId(executionDeviceId)
  }
  return executionDeviceId ?? deviceId
}

export function usesBackendTeamWorkspace(data: RuntimeTaskCreateRequest): boolean {
  return Boolean(
    data.wegentTeamId && data.origin?.projectStore !== 'local' && data.projectId != null
  )
}

export async function materializeTeamRuntimeTask(
  request: RuntimeTaskCreateRequest,
  materializeRuntimeTask?: RuntimeTaskRouting['materializeRuntimeTask']
): Promise<RuntimeTaskMaterializeResponse> {
  if (!materializeRuntimeTask) {
    throw new Error('Wegent Team execution requires a cloud connection')
  }
  return materializeRuntimeTask({
    ...request,
    schemaVersion: 3,
  })
}
