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
  lifecycleTaskAtRead?: RuntimeTaskSummary | null
}

function threadIdFromTask(
  threadId: string | null | undefined,
  runtimeHandle: Record<string, unknown> | null | undefined
): string | null {
  return threadId ?? (typeof runtimeHandle?.threadId === 'string' ? runtimeHandle.threadId : null)
}

/**
 * Unify conversation detail and task lifecycle snapshots by server freshness so neither
 * a stale list entry nor an unrefreshed detail read can override a newer session state.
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
  let preferLifecycle = false
  if (confirmed.task) {
    const freshness = compareRuntimeTaskSnapshotFreshness(lifecycleTask, confirmed.task)
    if (freshness > 0) {
      preferLifecycle = true
    } else if (
      freshness === 0 &&
      lifecycleTask !== confirmed.lifecycleTaskAtRead &&
      Boolean(lifecycleThreadId && lifecycleThreadId !== confirmedThreadId)
    ) {
      preferLifecycle = true
    }
  } else if (
    lifecycleTask !== confirmed.lifecycleTaskAtRead &&
    (Boolean(lifecycleTask.snapshotRevision) ||
      Boolean(lifecycleTask.executionState) ||
      Boolean(lifecycleThreadId && lifecycleThreadId !== confirmedThreadId))
  ) {
    preferLifecycle = true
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
    lifecycleTaskAtRead: lifecycleTask,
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
