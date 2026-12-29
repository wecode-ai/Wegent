import { useCallback, useMemo, useState } from 'react'
import {
  runtimePermissionMode as resolveRuntimePermissionMode,
  runtimePermissionProfile,
} from '@wegent/chat-core/runtime-permission'
import {
  selectedModelExecutionFields,
  restoreSessionPermissions,
} from '@/features/workbench/runtimeModelSelection'
import {
  modelSelectionFromRuntimeHandle,
  runtimeModelSelectionIndex,
} from '@/features/workbench/runtimeContextUsage'
import {
  retainQueuedHandoffRetry,
  type RuntimeHandoffSubmission,
} from '@/features/workbench/runtimeQueuedMessageSender'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimePaneStatus } from '@/features/workbench/runtimePaneStatus'
import { retryMessageId } from '@/features/workbench/runtimeHandoffIndex'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { isSameRuntimeTaskIdentity } from '@/features/workbench/workbenchRuntimeHelpers'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type {
  HandoffSegmentRecord,
  HandoffTargetPayload,
  ModelOptions,
  RuntimeSendResponse,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/api'
import {
  beginRuntimeConversationOperation,
  getRuntimeConversationHandoffSegments,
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
  paneStatus: RuntimePaneStatus
  hasQueuedMessages?: boolean
  summary: RuntimeTaskSummary | null | undefined
}): boolean {
  const { currentRuntimeTask, usesLocalDevice, paneStatus, hasQueuedMessages, summary } = params
  if (!isHandoffCapableRuntimeTask({ currentRuntimeTask, usesLocalDevice, summary })) {
    return false
  }
  if (hasQueuedMessages || paneStatus.isBusy) return false
  // The pane can settle from a transcript or a Goal event before the task list refreshes.
  if (!paneStatus.taskExecution.known && summary?.running) return false
  // Async questions can outlive the turn and still require the original tool.
  const interaction = paneStatus.taskExecution.interactionStatus ?? summary?.interactionStatus
  return interaction == null || (typeof interaction === 'string' && interaction.trim().length === 0)
}

// A retry keeps its segment ID but gets a fresh message ID. Compare with the
// merged live state since an event can supersede the response during refresh.
function matchesActiveRetry(
  previous: HandoffSegmentRecord,
  active: HandoffSegmentRecord,
  receipt: RuntimeSendResponse & { handoffSegmentId?: string; clientUserMessageId?: string }
): receipt is RuntimeSendResponse & { clientUserMessageId: string } {
  return (
    active.segmentId === previous.segmentId &&
    active.endedAt == null &&
    active.firstTurnId !== previous.firstTurnId &&
    receipt.taskId === active.taskId &&
    receipt.handoffSegmentId === active.segmentId &&
    typeof receipt.clientUserMessageId === 'string' &&
    receipt.clientUserMessageId.length > 0 &&
    retryMessageId(active) === receipt.clientUserMessageId
  )
}

export function useDesktopPaneHandoff(params: {
  currentRuntimeTask: RuntimeTaskAddress | null
  lifecycleStore: RuntimeTaskLifecycleStore
  supervisorTaskKey: string | null
  runtimeWorkApi: WorkbenchServices['runtimeWorkApi']
  handoffCount?: number
  pendingRuntime: HandoffTargetPayload['runtime'] | undefined
  pendingToolLabel: string | undefined
  pendingProviderInstanceId: string | null
  pendingModel?: UnifiedModel | null
  runtimeExecutablePath?: string
  runtimePermissionMode?: HandoffTargetPayload['runtimePermissionMode']
  selectedModelOptions: ModelOptions | undefined
  activeSegmentId: string | null | undefined
  resolveTaskSelection: WorkbenchContextValue['projectChat']['resolveRuntimeTaskModelSelection']
  paneModels: Pick<
    WorkbenchContextValue['projectChat'],
    'models' | 'setRuntimeTaskSelectedModelAndOptions'
  >
}) {
  const [retryingSegmentKey, setRetryingSegmentKey] = useState<string | null>(null)

  const {
    currentRuntimeTask,
    lifecycleStore,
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
    resolveTaskSelection,
    paneModels: { models, setRuntimeTaskSelectedModelAndOptions },
  } = params

  const handoffSegments = useRuntimeConversationHandoffSegments(
    (handoffCount ?? 0) > 0 || pendingRuntime || activeSegmentId ? currentRuntimeTask : null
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

  const createHandoffSubmission = useCallback(
    (clearSubmittedDraft: () => void): RuntimeHandoffSubmission | undefined => {
      if (!currentRuntimeTask || !pendingHandoffTarget) return
      // The segment event can unlock next-turn edits before the send receipt arrives.
      const { selectionRevision } = resolveTaskSelection(currentRuntimeTask)
      return {
        target: pendingHandoffTarget,
        onAccepted: address => {
          if (!isSameRuntimeTaskIdentity(currentRuntimeTask, address)) return
          if (
            selectionRevision !== undefined &&
            resolveTaskSelection(address).selectionRevision === selectionRevision
          ) {
            const options = restoreSessionPermissions(
              pendingHandoffTarget.modelOptions ?? selectedModelOptions ?? {},
              pendingHandoffTarget.permissionProfile,
              pendingHandoffTarget.runtime === 'claude_code'
                ? pendingHandoffTarget.runtimePermissionMode
                : undefined
            )
            setRuntimeTaskSelectedModelAndOptions(address, pendingModel ?? null, options, 'handoff')
          }
          clearSubmittedDraft()
        },
      }
    },
    [
      currentRuntimeTask,
      pendingHandoffTarget,
      pendingModel,
      resolveTaskSelection,
      selectedModelOptions,
      setRuntimeTaskSelectedModelAndOptions,
    ]
  )

  // Opening the panel and retrying only refresh the live segment. Rows request
  // missing historical sequences when their page enters the viewport.
  const refreshHandoffSegments = useCallback(
    async (segmentSeqs?: readonly number[]) => {
      if (!currentRuntimeTask || !supervisorTaskKey || !runtimeWorkApi?.listHandoffSegments)
        return false
      const operation = beginRuntimeConversationOperation(currentRuntimeTask)
      try {
        const res = await runtimeWorkApi.listHandoffSegments(
          currentRuntimeTask,
          segmentSeqs ? { segmentSeqs } : { activeOnly: true }
        )
        if (!operation.isCurrent() || !res.success) return false
        setRuntimeConversationHandoffSegments(currentRuntimeTask, res.segments)
        if (!segmentSeqs) return true
        const updated = getRuntimeConversationHandoffSegments(currentRuntimeTask)
        return segmentSeqs.every(seq => updated.currentBySequence(seq))
      } catch {
        return false
      } finally {
        operation.dispose()
      }
    },
    [currentRuntimeTask, runtimeWorkApi, supervisorTaskKey]
  )

  const activeSegment = handoffSegments.active
  const recoverableHandoffSegment =
    activeSegment?.firstTurnId &&
    activeSegment.endedAt == null &&
    !activeSegment.nativeSessionId &&
    (activeSegment.executionState === 'failed' ||
      activeSegment.executionState === 'recovery_required')
      ? activeSegment
      : null
  const activeRetryKey =
    currentRuntimeTask && supervisorTaskKey && recoverableHandoffSegment
      ? JSON.stringify([
          currentRuntimeTask.deviceId,
          currentRuntimeTask.taskId,
          recoverableHandoffSegment.segmentId,
          recoverableHandoffSegment.firstTurnId,
        ])
      : null
  const retryingHandoffSegment = Boolean(activeRetryKey && retryingSegmentKey === activeRetryKey)

  const retryActiveHandoffSegment = useCallback(async () => {
    if (
      !currentRuntimeTask ||
      !recoverableHandoffSegment?.firstTurnId ||
      !activeRetryKey ||
      !runtimeWorkApi?.retryHandoffSegment ||
      retryingHandoffSegment
    ) {
      return false
    }
    const retryKey = activeRetryKey
    const operation = beginRuntimeConversationOperation(currentRuntimeTask)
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
            claudePermissionMode?: string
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
      const { selectionRevision } = resolveTaskSelection(currentRuntimeTask)
      const res = await runtimeWorkApi.retryHandoffSegment({
        address: retryAddress,
        segmentId: recoverableHandoffSegment.segmentId,
        expectedFirstTurnId: recoverableHandoffSegment.firstTurnId,
        // The executor owns the original prompt and attachment references.
        message: '',
      })
      if (!operation.isCurrent()) return false
      await refreshHandoffSegments()
      if (!operation.isCurrent()) return false
      if (!res?.accepted) {
        throw new Error(res?.error || 'Failed to retry handoff segment')
      }
      const active = getRuntimeConversationHandoffSegments(currentRuntimeTask).active
      if (
        !active?.firstTurnId ||
        res.taskId !== currentRuntimeTask.taskId ||
        !matchesActiveRetry(recoverableHandoffSegment, active, res)
      ) {
        return true
      }
      const current = resolveTaskSelection(currentRuntimeTask)
      if (current.activeSegmentId != null && current.activeSegmentId !== active.segmentId)
        return true
      if (res.status === 'queued') {
        retainQueuedHandoffRetry(
          lifecycleStore,
          retryAddress,
          res.clientUserMessageId,
          { segmentId: active.segmentId, firstTurnId: active.firstTurnId },
          res.queuePosition
        )
      }
      if (selectionRevision === undefined || current.selectionRevision !== selectionRevision) {
        return true
      }
      const selectionOptions = handoffMeta?.modelSelection?.options
      const mergedRestoredOptions = restoreSessionPermissions(
        {
          ...(selectionOptions && typeof selectionOptions === 'object'
            ? (selectionOptions as Record<string, string>)
            : {}),
          ...handoffMeta?.modelOptions,
        },
        handoffMeta?.permissionProfile,
        handoffMeta?.claudePermissionMode
      )
      const selection = modelSelectionFromRuntimeHandle(retryAddress.runtimeHandle)
      const matchedModel = selection
        ? runtimeModelSelectionIndex(models).find({
            ...selection,
            options: mergedRestoredOptions,
          })
        : null
      setRuntimeTaskSelectedModelAndOptions(
        retryAddress,
        matchedModel,
        mergedRestoredOptions,
        'handoff'
      )
      return true
    } finally {
      operation.dispose()
      setRetryingSegmentKey(prev => (prev === retryKey ? null : prev))
    }
  }, [
    activeRetryKey,
    currentRuntimeTask,
    lifecycleStore,
    resolveTaskSelection,
    models,
    setRuntimeTaskSelectedModelAndOptions,
    recoverableHandoffSegment,
    refreshHandoffSegments,
    retryingHandoffSegment,
    runtimeWorkApi,
  ])

  return {
    pendingHandoffTarget,
    createHandoffSubmission,
    handoffSegments,
    recoverableHandoffSegment,
    retryingHandoffSegment,
    retryActiveHandoffSegment,
    refreshHandoffSegments,
  }
}
