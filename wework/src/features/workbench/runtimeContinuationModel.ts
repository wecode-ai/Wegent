import { runtimeContinuationModelFields } from '@wegent/chat-core/runtime-conversation-api'
import i18n from '@/i18n'
import { withoutPersistentMode } from '@/lib/model-ui'
import type { RuntimeSendRequest, RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/api'
import { modelSelectionFromRuntimeHandle } from './runtimeContextUsage'
import { pickFresherRuntimeTaskSummary } from './runtimeTaskLifecycle/projection'
import { findRuntimeTask } from './workbenchRuntimeHelpers'

// A queued request or a restored task may predate the current device preference.
export function applyPersistentModePreference<
  T extends Pick<RuntimeSendRequest, 'modelOptions' | 'modelSelection'>,
>(request: T, enabled: boolean): T {
  if (enabled) return request
  const { modelOptions, modelSelection } = request
  const options = modelOptions && withoutPersistentMode(modelOptions)
  const saved = modelSelection?.options
  const selected = saved === modelOptions ? options : saved && withoutPersistentMode(saved)
  if (options === modelOptions && selected === saved) return request
  return {
    ...request,
    modelOptions: options,
    modelSelection: modelSelection && { ...modelSelection, options: selected },
  }
}

/** Resolve against the destination task, never the active pane or new-chat defaults. */
export async function prepareRuntimeContinuationModel(
  request: RuntimeSendRequest,
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  listRuntimeWork: () => Promise<RuntimeWorkListResponse>,
  persistentModeEnabled = false,
  lifecycleTask?: RuntimeTaskSummary | null
): Promise<RuntimeSendRequest> {
  if (request.requestUserInputResponse || request.request_user_input_response) return request

  if (request.modelId) {
    return applyPersistentModePreference(
      {
        ...request,
        modelSelection: {
          modelName: request.modelId,
          modelType: request.modelType ?? null,
          options: request.modelOptions ?? {},
        },
      },
      persistentModeEnabled
    )
  }

  let selection = request.modelSelection
  if (!selection?.modelName) {
    // sendRequested may create an empty lifecycle entry. Only a confirmed handoff
    // can replace the listed task here, including its deliberate native model choice.
    let task = pickFresherRuntimeTaskSummary(
      findRuntimeTask(runtimeWork, request.address),
      (lifecycleTask?.handoffCount ?? 0) > 0 ? lifecycleTask : null
    )
    selection =
      task?.modelSelection ??
      modelSelectionFromRuntimeHandle(
        (task?.handoffCount ?? 0) > 0
          ? task?.runtimeHandle
          : (task?.runtimeHandle ?? request.address.runtimeHandle)
      )
    if (!task && !selection?.modelName) {
      task = findRuntimeTask(await listRuntimeWork(), request.address)
      selection = task?.modelSelection ?? modelSelectionFromRuntimeHandle(task?.runtimeHandle)
    }
    // A task with no Wework model override deliberately uses native runtime
    // configuration. Only preserve that behavior after resolving its owner.
    if (task && !selection?.modelName)
      return applyPersistentModePreference(request, persistentModeEnabled)
  }
  if (!selection?.modelName) {
    throw new Error(i18n.t('workbench.harness_model_required'))
  }

  return applyPersistentModePreference(
    { ...request, ...runtimeContinuationModelFields(selection) },
    persistentModeEnabled
  )
}
