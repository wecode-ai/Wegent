import { useCallback, useMemo, useState } from 'react'
import {
  runtimePermissionMode as resolveRuntimePermissionMode,
  runtimePermissionProfile,
  RUNTIME_PERMISSION_MODE_OPTION,
  runtimePermissionModeFromProfile,
} from '@wegent/chat-core/runtime-permission'
import { selectedModelExecutionFields } from '@wegent/collaboration/controls/runtimeModelSelection'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type {
  HandoffSegmentRecord,
  HandoffTargetPayload,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/api'
import {
  EMPTY_HANDOFF_SEGMENTS,
  setRuntimeConversationHandoffSegments,
} from '@/features/workbench/runtimeConversationCache'
import { useRuntimeConversationHandoffSegments } from '@/features/workbench/useRuntimeConversationSnapshot'

const RESTRICTED_HANDOFF_ORIGIN_TYPES = new Set([
  'stand_in_task',
  'stand_in_coordinator',
  'stand_in_identity',
  'stand_in_schedule',
  'issue_dispatch',
  'board_task',
  'board_comment',
  'dingtalk_work',
  'connection_work',
  'project_automation',
  'project_coordinator',
  'project_chat',
])

export function isHandoffCapableRuntimeTask(params: {
  currentRuntimeTask: RuntimeTaskAddress | null
  usesLocalDevice: boolean
  summary: RuntimeTaskSummary | null | undefined
}): boolean {
  const { currentRuntimeTask, usesLocalDevice, summary } = params
  if (!currentRuntimeTask || !usesLocalDevice || currentRuntimeTask.projectSession || !summary) {
    return false
  }
  if (summary.status === 'archived') return false
  const summaryMeta = summary as RuntimeTaskSummary & {
    ephemeral?: boolean
    parent?: unknown
    executionBackend?: { taskId?: unknown } | null
  }
  if (summaryMeta.ephemeral || summaryMeta.parent || summaryMeta.executionBackend?.taskId != null) {
    return false
  }
  const handle = summary.runtimeHandle as
    | {
        origin?: {
          type?: unknown
          initiatedBy?: unknown
          dispatchRole?: unknown
          dispatch_role?: unknown
          dispatchId?: unknown
          dispatch_id?: unknown
        }
        protectedAcpCloudModel?: unknown
        protectedAcpSession?: unknown
        personalPipeline?: { phase?: unknown }
        taskPermissions?: { permissionMode?: unknown }
      }
    | null
    | undefined
  if (handle?.protectedAcpCloudModel != null || handle?.protectedAcpSession != null) {
    return false
  }
  const origin = handle?.origin
  const originType = origin?.type
  if (typeof originType === 'string' && RESTRICTED_HANDOFF_ORIGIN_TYPES.has(originType)) {
    return false
  }
  if (
    origin?.initiatedBy === 'stand_in' ||
    origin?.initiatedBy === 'stand_in_identity' ||
    origin?.dispatchRole != null ||
    origin?.dispatch_role != null ||
    origin?.dispatchId != null ||
    origin?.dispatch_id != null
  ) {
    return false
  }
  if (
    typeof handle?.taskPermissions?.permissionMode === 'string' &&
    handle.taskPermissions.permissionMode.trim().length > 0
  ) {
    return false
  }
  const pipelinePhase = handle?.personalPipeline?.phase
  if (
    pipelinePhase === 'active' ||
    pipelinePhase === 'dispatching' ||
    pipelinePhase === 'waiting_input'
  ) {
    return false
  }
  return true
}

export function isHandoffEligibleRuntimeTask(params: {
  currentRuntimeTask: RuntimeTaskAddress | null
  usesLocalDevice: boolean
  isBusy: boolean
  hasQueuedMessages?: boolean
  summary: RuntimeTaskSummary | null | undefined
}): boolean {
  const { currentRuntimeTask, usesLocalDevice, isBusy, hasQueuedMessages, summary } = params
  if (!isHandoffCapableRuntimeTask({ currentRuntimeTask, usesLocalDevice, summary })) {
    return false
  }
  if (hasQueuedMessages) {
    return false
  }
  // Fail closed on ANY active interaction status (approvals, user input, user reply).
  const hasPendingInteraction =
    typeof summary?.interactionStatus === 'string' && summary.interactionStatus.trim().length > 0
  if (isBusy || summary?.running || hasPendingInteraction) {
    return false
  }
  return true
}

export function useDesktopPaneHandoff(params: {
  currentRuntimeTask: RuntimeTaskAddress | null
  supervisorTaskKey: string | null
  runtimeWorkApi: WorkbenchServices['runtimeWorkApi']
  handoffCount?: number
  pendingRuntime: HandoffTargetPayload['runtime'] | undefined
  pendingToolLabel: string | undefined
  pendingProviderInstanceId: string | null
  pendingModel?: UnifiedModel | null
  runtimeExecutablePath?: string
  runtimePermissionMode?: HandoffTargetPayload['runtimePermissionMode']
  selectedModelOptions: Record<string, unknown> | undefined
  activeSegmentId: string | null | undefined
  onRetrySucceeded?: (
    address: RuntimeTaskAddress,
    segment: HandoffSegmentRecord,
    restoredOptions: Record<string, string>
  ) => void
}) {
  const [handoffSegmentsState, setHandoffSegmentsState] = useState<{
    taskKey: string
    segments: readonly HandoffSegmentRecord[]
  } | null>(null)
  const [retryingSegmentKey, setRetryingSegmentKey] = useState<string | null>(null)

  const {
    currentRuntimeTask,
    supervisorTaskKey,
    runtimeWorkApi,
    handoffCount,
    pendingRuntime,
    pendingToolLabel,
    pendingProviderInstanceId,
    pendingModel,
    runtimeExecutablePath,
    runtimePermissionMode,
    selectedModelOptions,
    activeSegmentId,
    onRetrySucceeded,
  } = params

  // Subscribe to live segment metadata only when the task has committed segments
  // or a handoff is armed, keeping 0 extra subscribers on normal streaming tasks.
  const shouldObserveLiveSegments = Boolean(
    currentRuntimeTask &&
    ((handoffCount ?? 0) > 0 ||
      Boolean(pendingRuntime) ||
      (supervisorTaskKey &&
        handoffSegmentsState?.taskKey === supervisorTaskKey &&
        handoffSegmentsState.segments.length > 0))
  )
  const liveHandoffSegments = useRuntimeConversationHandoffSegments(
    shouldObserveLiveSegments ? currentRuntimeTask : null
  )

  const pendingHandoffTarget = useMemo<HandoffTargetPayload | undefined>(() => {
    if (!currentRuntimeTask || !pendingRuntime || !pendingToolLabel) {
      return undefined
    }
    const targetOptions: Record<string, string> = {}
    if (selectedModelOptions) {
      for (const [key, value] of Object.entries(selectedModelOptions)) {
        if (typeof value !== 'string') continue
        if (key === 'providerInstanceId' && pendingRuntime !== 'acp') continue
        if (
          (key === 'reasoningEffort' || key === 'reasoning_effort' || key === 'serviceTier') &&
          pendingRuntime !== 'codex'
        ) {
          continue
        }
        targetOptions[key] = value
      }
    }
    const execution = pendingModel
      ? selectedModelExecutionFields(pendingModel, targetOptions)
      : null
    const modelOptions = execution?.modelOptions ?? targetOptions
    const explicitPermissionMode =
      typeof targetOptions.permissionMode === 'string'
        ? targetOptions.permissionMode
        : typeof targetOptions.permission_mode === 'string'
          ? targetOptions.permission_mode
          : undefined
    const resolvedPermissionProfile = explicitPermissionMode
      ? runtimePermissionProfile(
          resolveRuntimePermissionMode({
            ...targetOptions,
            permissionMode: explicitPermissionMode,
          })
        )
      : undefined
    const hasTargetOptions = Object.keys(modelOptions).length > 0
    return {
      expectedSegmentId: activeSegmentId ?? null,
      runtime: pendingRuntime,
      ...(runtimeExecutablePath ? { runtimeExecutablePath } : {}),
      ...(runtimePermissionMode ? { runtimePermissionMode } : {}),
      ...(pendingProviderInstanceId ? { providerInstanceId: pendingProviderInstanceId } : {}),
      ...(resolvedPermissionProfile ? { permissionProfile: resolvedPermissionProfile } : {}),
      ...(hasTargetOptions ? { modelOptions } : {}),
      modelSelection: execution?.modelId
        ? {
            modelName: execution.modelId,
            modelType: execution.modelType ?? null,
            options: modelOptions,
          }
        : null,
      modelLabel: pendingModel?.displayName
        ? `${pendingToolLabel} · ${pendingModel.displayName}`
        : pendingToolLabel,
      reason: 'provider_switch',
    }
  }, [
    activeSegmentId,
    currentRuntimeTask,
    pendingModel,
    runtimeExecutablePath,
    runtimePermissionMode,
    pendingProviderInstanceId,
    pendingRuntime,
    pendingToolLabel,
    selectedModelOptions,
  ])

  const refreshHandoffSegments = useCallback(async () => {
    if (!currentRuntimeTask || !supervisorTaskKey || !runtimeWorkApi?.listHandoffSegments) return
    const res = await runtimeWorkApi.listHandoffSegments(currentRuntimeTask).catch(() => null)
    if (res?.success) {
      setHandoffSegmentsState({ taskKey: supervisorTaskKey, segments: res.segments })
      if (res.segments.length > 0) {
        setRuntimeConversationHandoffSegments(currentRuntimeTask, res.segments)
      }
    }
  }, [currentRuntimeTask, runtimeWorkApi, supervisorTaskKey])

  const fetchedSegments =
    supervisorTaskKey && handoffSegmentsState?.taskKey === supervisorTaskKey
      ? handoffSegmentsState.segments
      : EMPTY_HANDOFF_SEGMENTS
  const handoffSegments =
    liveHandoffSegments.length >= fetchedSegments.length ? liveHandoffSegments : fetchedSegments
  const activeSegment =
    handoffSegments.length > 0 ? handoffSegments[handoffSegments.length - 1] : null
  const recoverableHandoffSegment =
    activeSegment &&
    !activeSegment.nativeSessionId &&
    (activeSegment.executionState === 'failed' ||
      activeSegment.executionState === 'recovery_required')
      ? activeSegment
      : null
  const activeRetryKey =
    supervisorTaskKey && recoverableHandoffSegment
      ? `${supervisorTaskKey}:${recoverableHandoffSegment.segmentId}`
      : null
  const retryingHandoffSegment = Boolean(activeRetryKey && retryingSegmentKey === activeRetryKey)

  const retryActiveHandoffSegment = useCallback(async () => {
    if (
      !currentRuntimeTask ||
      !recoverableHandoffSegment ||
      !activeRetryKey ||
      !runtimeWorkApi?.retryHandoffSegment ||
      retryingHandoffSegment
    ) {
      return false
    }
    const retryKey = activeRetryKey
    setRetryingSegmentKey(retryKey)
    try {
      const currentHandle =
        currentRuntimeTask.runtimeHandle && typeof currentRuntimeTask.runtimeHandle === 'object'
          ? (currentRuntimeTask.runtimeHandle as Record<string, unknown>)
          : {}
      const runtimeChanged = currentRuntimeTask.runtime !== recoverableHandoffSegment.runtime
      const providerChanged = Boolean(
        recoverableHandoffSegment.providerInstanceId &&
        currentHandle.providerInstanceId !== recoverableHandoffSegment.providerInstanceId
      )
      const handoffMeta = recoverableHandoffSegment.handoffMeta as
        | {
            modelSelection?: Record<string, unknown>
            modelOptions?: Record<string, string>
            permissionProfile?: string
          }
        | null
        | undefined
      const retryHandle: Record<string, unknown> = {
        ...currentHandle,
        runtime: recoverableHandoffSegment.runtime,
        ...(recoverableHandoffSegment.providerInstanceId
          ? { providerInstanceId: recoverableHandoffSegment.providerInstanceId }
          : {}),
      }
      if (runtimeChanged || providerChanged) {
        delete retryHandle.modelSelection
        delete retryHandle.model_selection
        delete retryHandle.modelOptions
        if (!recoverableHandoffSegment.providerInstanceId) {
          delete retryHandle.providerInstanceId
        }
      }
      if (handoffMeta?.modelSelection && typeof handoffMeta.modelSelection === 'object') {
        retryHandle.modelSelection = handoffMeta.modelSelection
      }
      if (handoffMeta?.modelOptions && typeof handoffMeta.modelOptions === 'object') {
        retryHandle.modelOptions = handoffMeta.modelOptions
      }
      if (
        typeof handoffMeta?.permissionProfile === 'string' &&
        handoffMeta.permissionProfile.trim()
      ) {
        retryHandle.runtimePermissionProfile = handoffMeta.permissionProfile
      }
      const retryAddress: RuntimeTaskAddress = {
        ...currentRuntimeTask,
        runtime: recoverableHandoffSegment.runtime,
        threadId: undefined,
        runtimeHandle: retryHandle,
      }
      const res = await runtimeWorkApi.retryHandoffSegment({
        address: retryAddress,
        segmentId: recoverableHandoffSegment.segmentId,
        // The executor owns the original prompt and attachment references.
        message: '',
      })
      await refreshHandoffSegments()
      if (!res?.accepted) {
        throw new Error(res?.error || 'Failed to retry handoff segment')
      }
      const selectionOptions =
        handoffMeta?.modelSelection &&
        typeof handoffMeta.modelSelection === 'object' &&
        'options' in handoffMeta.modelSelection &&
        handoffMeta.modelSelection.options &&
        typeof handoffMeta.modelSelection.options === 'object'
          ? (handoffMeta.modelSelection.options as Record<string, string>)
          : {}
      const restoredPermissionMode = runtimePermissionModeFromProfile(
        handoffMeta?.permissionProfile
      )
      const mergedRestoredOptions: Record<string, string> = {
        ...(restoredPermissionMode
          ? { [RUNTIME_PERMISSION_MODE_OPTION]: restoredPermissionMode }
          : {}),
        ...selectionOptions,
        ...(handoffMeta?.modelOptions ?? {}),
      }
      onRetrySucceeded?.(retryAddress, recoverableHandoffSegment, mergedRestoredOptions)
      return true
    } finally {
      setRetryingSegmentKey(prev => (prev === retryKey ? null : prev))
    }
  }, [
    activeRetryKey,
    currentRuntimeTask,
    onRetrySucceeded,
    recoverableHandoffSegment,
    refreshHandoffSegments,
    retryingHandoffSegment,
    runtimeWorkApi,
  ])

  return {
    pendingHandoffTarget,
    handoffSegments,
    recoverableHandoffSegment,
    retryingHandoffSegment,
    retryActiveHandoffSegment,
    refreshHandoffSegments,
  }
}
