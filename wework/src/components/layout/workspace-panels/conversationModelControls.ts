import { modelSelectionFromRuntimeHandle } from '@/features/workbench/runtimeContextUsage'
import { compareRuntimeTaskSnapshotFreshness } from '@/features/workbench/runtimeTaskLifecycle/projection'
import type {
  ModelOptions,
  ModelSelectionConfig,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/api'

export interface ConversationActiveModelState {
  taskId?: string | null
  selection: ModelSelectionConfig | null
  runtimeHandle?: Record<string, unknown> | null
  threadId?: string | null
  task?: RuntimeTaskSummary | null
  /** Lifecycle snapshot already present when the last detail read started (happens-before proof). */
  revalidatedLifecycleTask?: RuntimeTaskSummary | null
  /** Set when detail and lifecycle disagree on threadId with no verifiable ordering. */
  needsRevalidation?: boolean
}

function threadIdFromTask(
  threadId: string | null | undefined,
  runtimeHandle: Record<string, unknown> | null | undefined
): string | null {
  return threadId ?? (typeof runtimeHandle?.threadId === 'string' ? runtimeHandle.threadId : null)
}

function sameModelSelectionConfig(
  left: ModelSelectionConfig | null | undefined,
  right: ModelSelectionConfig | null | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  if ((left.modelName ?? null) !== (right.modelName ?? null)) return false
  if ((left.modelType ?? null) !== (right.modelType ?? null)) return false
  const leftOptions = left.options ?? {}
  const rightOptions = right.options ?? {}
  const leftKeys = Object.keys(leftOptions)
  const rightKeys = Object.keys(rightOptions)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (leftOptions[key] !== rightOptions[key]) return false
  }
  return true
}

function activeProviderKey(runtimeHandle: Record<string, unknown> | null | undefined): string {
  const value = runtimeHandle?.activeModelProvider
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  return `${typeof record.threadId === 'string' ? record.threadId : ''}\0${typeof record.provider === 'string' ? record.provider : ''}`
}

export function sameConversationActiveModelState(
  left: ConversationActiveModelState | undefined,
  right: ConversationActiveModelState | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    (left.taskId ?? null) === (right.taskId ?? null) &&
    (left.threadId ?? null) === (right.threadId ?? null) &&
    Boolean(left.needsRevalidation) === Boolean(right.needsRevalidation) &&
    sameModelSelectionConfig(left.selection, right.selection) &&
    activeProviderKey(left.runtimeHandle) === activeProviderKey(right.runtimeHandle) &&
    (left.runtimeHandle?.modelProviderRouting ?? null) ===
      (right.runtimeHandle?.modelProviderRouting ?? null)
  )
}

/**
 * Unify conversation detail and task lifecycle snapshots strictly by verifiable server ordering.
 * When order cannot be verified and threadIds disagree, keep the confirmed detail and request
 * a fresh detail read rather than letting an unverified list entry overwrite the active thread.
 */
export function resolveConversationActiveModelState(
  confirmed: ConversationActiveModelState | undefined,
  lifecycleTask: RuntimeTaskSummary | null | undefined
): ConversationActiveModelState | undefined {
  if (!confirmed) return undefined
  if (
    !lifecycleTask ||
    lifecycleTask.optimistic === true ||
    lifecycleTask.cachedProjection === true
  ) {
    return confirmed
  }
  if (lifecycleTask === confirmed.task) {
    return confirmed
  }
  if (confirmed.taskId && lifecycleTask.taskId && lifecycleTask.taskId !== confirmed.taskId) {
    return confirmed
  }
  const confirmedThreadId = threadIdFromTask(confirmed.threadId, confirmed.runtimeHandle)
  const lifecycleThreadId = threadIdFromTask(lifecycleTask.threadId, lifecycleTask.runtimeHandle)
  const threadConflict =
    Boolean(lifecycleThreadId && lifecycleThreadId !== confirmedThreadId) &&
    lifecycleTask !== confirmed.revalidatedLifecycleTask
  let preferLifecycle = false
  if (confirmed.task) {
    const freshness = compareRuntimeTaskSnapshotFreshness(lifecycleTask, confirmed.task)
    if (freshness > 0) {
      preferLifecycle = true
    } else if (freshness === 0 && threadConflict) {
      return { ...confirmed, needsRevalidation: true }
    }
  } else if (Boolean(lifecycleTask.snapshotRevision) || Boolean(lifecycleTask.executionState)) {
    preferLifecycle = true
  } else if (threadConflict) {
    return { ...confirmed, needsRevalidation: true }
  }
  if (!preferLifecycle) {
    return confirmed
  }
  return {
    taskId: lifecycleTask.taskId || confirmed.taskId,
    selection:
      lifecycleTask.modelSelection ??
      modelSelectionFromRuntimeHandle(lifecycleTask.runtimeHandle) ??
      null,
    runtimeHandle: lifecycleTask.runtimeHandle ?? null,
    threadId: lifecycleThreadId,
    task: lifecycleTask,
    revalidatedLifecycleTask: lifecycleTask,
    needsRevalidation: false,
  }
}

export interface ConversationModelControls {
  models: UnifiedModel[]
  findModel?(selection?: ModelSelectionConfig | null): UnifiedModel | null
  confirmedActiveModel?: ConversationActiveModelState
  selectedModel: UnifiedModel | null
  selectedModelOptions: ModelOptions
  loading: boolean
  unavailable?: boolean
  unavailableReason?: 'conversation_runtime_unsupported'
  error?: string | null
  onModelSelectorOpenChange?(open: boolean): void
  setSelectedModel(model: UnifiedModel | null): void
  setSelectedModelAndOptions(model: UnifiedModel, options: ModelOptions): void
  setSelectedModelOption(optionId: string, value: string): void
}
