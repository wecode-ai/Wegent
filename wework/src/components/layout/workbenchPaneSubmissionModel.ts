import {
  runtimeCommandApprovalMode,
  runtimePermissionMode,
} from '@wegent/chat-core/runtime-permission'
import {
  composerLaunchOptions,
  inferRuntimeName,
  resolveAutomaticModel,
} from '@/features/workbench/runtimeModelSelection'
import { toSelectionConfig } from '@/features/workbench/workbenchModelSelection'
import type { PaneCommandContext } from './workbenchPaneCommandContext'
import type { RuntimePaneSendOptions } from './workbenchPaneSessionTypes'

/** Resolve once before admitting a new task. A null result leaves the draft in place. */
export function resolveSubmissionModelSelection(
  frame: PaneCommandContext['frame'],
  options: RuntimePaneSendOptions,
  relaunch: boolean
) {
  const { currentRuntimeTask, projectChat, inputScopeKey, projectId } = frame
  const explicit = Object.prototype.hasOwnProperty.call(options, 'modelSelection')
  // A retry must repeat the exact request already admitted by the device.
  if (explicit && (relaunch || !options.runtime || currentRuntimeTask)) {
    return {
      modelSelection: options.modelSelection,
      nativeModelOptions: options.nativeModelOptions,
    }
  }
  if (currentRuntimeTask) return {}
  const blank = projectChat?.resolveBlankPaneModelSelection?.(inputScopeKey, projectId)
  if (explicit) {
    // The launcher's model can differ from the pane's. Inherit the draft
    // permissions without copying the pane's provider or credentials.
    const selection = options.modelSelection
    const draft =
      blank?.selectedModelOptions ??
      projectChat?.getSelectedModelOptions?.() ??
      projectChat?.selectedModelOptions ??
      selection?.options
    const launch = composerLaunchOptions(
      null,
      {
        ...(!selection && draft?.collaborationMode
          ? { collaborationMode: draft.collaborationMode }
          : {}),
        ...selection?.options,
        permissionMode: runtimePermissionMode(draft),
        commandApproval: runtimeCommandApprovalMode(draft),
      },
      options.runtime
    )
    if (!launch) return null
    return selection
      ? { modelSelection: { ...selection, options: launch } }
      : { modelSelection: null, nativeModelOptions: launch }
  }
  if (!blank) return {}
  const model = blank.selectedModel ?? resolveAutomaticModel(projectChat.models)
  if (!model) {
    return projectChat.activeModelDeviceId && !blank.selectionReady ? { modelSelection: null } : {}
  }
  const launch = composerLaunchOptions(model, blank.selectedModelOptions, options.runtime)
  if (!launch) return null
  return {
    modelSelection: toSelectionConfig(model, launch),
    ...(!options.runtime ? { runtime: inferRuntimeName(model) } : {}),
  }
}
