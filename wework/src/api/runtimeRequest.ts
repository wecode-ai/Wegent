import type {
  HandoffTargetPayload,
  RuntimeSendResponse,
  RuntimeSupervisorCreateInput,
  RuntimeTaskCreateRequest,
} from '@/types/api'

export function supervisorRequestParams<T extends RuntimeSupervisorCreateInput>(config: T) {
  // Older executors reject unknown modes but silently ignore manual triggers and review limits.
  if (
    config.reviewMode === undefined &&
    config.triggerMode === undefined &&
    config.reviewTargets === undefined &&
    config.maxAutoCorrectionsPerUserTurn === undefined &&
    config.dataEgressAcknowledged === undefined
  ) {
    return config
  }
  const { mode, ...settings } = config
  return { ...settings, mode: `v2_${mode}` as const }
}

export function runtimeTaskCreateParams(data: RuntimeTaskCreateRequest) {
  return data.initialSupervisor
    ? { ...data, initialSupervisor: supervisorRequestParams(data.initialSupervisor) }
    : data
}

function runtimeAddressForRequest(address: Record<string, unknown>): Record<string, unknown> {
  const handle = address.runtimeHandle
  if (typeof handle !== 'object' || handle === null || !('connectionEventSubscriptions' in handle))
    return address

  // The Executor owns subscription state. The renderer only uses its returned projection.
  const runtimeHandle: Record<string, unknown> = { ...handle }
  delete runtimeHandle.connectionEventSubscriptions
  return { ...address, runtimeHandle }
}

export function runtimeRequestParams(params: Record<string, unknown>): Record<string, unknown> {
  const request = runtimeAddressForRequest(params)
  const address = request.address
  if (typeof address !== 'object' || address === null || Array.isArray(address)) return request

  const requestAddress = runtimeAddressForRequest(address as Record<string, unknown>)
  return address === requestAddress ? request : { ...request, address: requestAddress }
}

export function confirmsRuntimeHandoff(
  response: RuntimeSendResponse & {
    handoffSegmentId?: string
    runtime?: string
    providerInstanceId?: string
  },
  taskId: string,
  target: HandoffTargetPayload,
  activeSegmentId?: string | null
): boolean {
  // A replay returns the original committed segment instead of a launch receipt.
  const segment = response.replayed ? response.segment : undefined
  if (response.replayed && (!segment || segment.taskId !== taskId || segment.endedAt != null)) {
    return false
  }
  const id = segment ? segment.segmentId : response.handoffSegmentId
  const provider = segment ? segment.providerInstanceId : response.providerInstanceId
  return (
    response.accepted === true &&
    response.taskId === taskId &&
    !response.recoveryRequired &&
    !response.guided &&
    !response.guidanceId &&
    !response.sequenceQueued &&
    typeof id === 'string' &&
    id.trim().length > 0 &&
    id !== target.expectedSegmentId &&
    // The stream may still show the source or already show this launch, but never a later switch.
    (activeSegmentId == null ||
      activeSegmentId === target.expectedSegmentId ||
      activeSegmentId === id) &&
    (segment ? segment.runtime : response.runtime) === target.runtime &&
    (target.runtime !== 'acp' ||
      (Boolean(provider) &&
        provider ===
          (target.providerInstanceId ?? target.modelSelection?.options?.providerInstanceId)))
  )
}
