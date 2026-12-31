import { supportsRuntimeCapability } from '@/providers'
import { useCallback, useMemo, useState } from 'react'
import {
  RUNTIME_COMMAND_APPROVAL_OPTION,
  RUNTIME_PERMISSION_MODE_OPTION,
} from '@wegent/chat-core/runtime-permission'
import {
  getDefaultModelOptions,
  getModelUiMetadata,
  modelSelectionKey,
  MODEL_SELECTION_OPTION,
} from '@/lib/model-ui'
import type { ChatSubmitOptions, ProjectChatControls } from '@/components/chat/ChatInput'
import { inferRuntimeName } from '@/features/workbench/runtimeModelSelection'
import { toSelectionConfig } from '@/features/workbench/workbenchModelSelection'
import { useTranslation } from '@/hooks/useTranslation'
import type { UnifiedModel } from '@/types/api'
import type { RuntimePaneSendOptions } from './workbenchPaneSessionTypes'
import type { ParallelModelSelection } from '@wegent/collaboration/controls/model-selector-types'

const MAX_PARALLEL_MODELS = 4

export function useWorkbenchParallelModels({
  enabled,
  projectChat,
  submit,
}: {
  enabled: boolean
  projectChat: Pick<ProjectChatControls, 'models' | 'selectedModel' | 'selectedModelOptions'>
  submit: (
    value?: string,
    options?: ChatSubmitOptions & Pick<RuntimePaneSendOptions, 'parallelModels'>
  ) => Promise<boolean | undefined>
}) {
  const { t } = useTranslation('common')
  const [selection, setSelection] = useState<ReadonlyMap<string, UnifiedModel>>(() => new Map())
  const primaryModel = projectChat.selectedModel
  const primaryKey = primaryModel ? modelSelectionKey(primaryModel) : null
  const { available, eligibleKeys } = useMemo(() => {
    const available = new Map<string, UnifiedModel>()
    if (enabled) {
      for (const model of projectChat.models) {
        if (
          model.compatibilityDisabled ||
          !supportsRuntimeCapability(inferRuntimeName(model), 'supportsParallelLaunch')
        )
          continue
        const key = modelSelectionKey(model)
        if (key !== primaryKey) available.set(key, model)
      }
    }
    return { available, eligibleKeys: new Set(available.keys()) }
  }, [enabled, projectChat.models, primaryKey])
  const selected = useMemo(() => {
    if (!primaryKey || !selection.has(primaryKey)) return selection
    const next = new Map(selection)
    next.delete(primaryKey)
    return next
  }, [selection, primaryKey])
  const toggle = useCallback(
    (model: UnifiedModel, checked: boolean) => {
      setSelection(current => {
        const key = modelSelectionKey(model)
        if (key === primaryKey || checked === current.has(key)) return current
        const next = new Map(current)
        if (primaryKey) next.delete(primaryKey)
        if (checked) {
          if (next.size >= MAX_PARALLEL_MODELS - 1) return current
          next.set(key, model)
        } else next.delete(key)
        return next
      })
    },
    [primaryKey]
  )
  const selectionControl = useMemo<ParallelModelSelection | undefined>(
    () =>
      enabled && (available.size > 0 || selected.size > 0)
        ? {
            maxModels: MAX_PARALLEL_MODELS,
            eligibleKeys,
            selectedKeys: new Set(selected.keys()),
            unavailableModels: [...selected].flatMap(([key, model]) =>
              available.has(key) ? [] : [model]
            ),
            onToggle: toggle,
          }
        : undefined,
    [available, eligibleKeys, enabled, selected, toggle]
  )
  const unavailable = selectionControl?.unavailableModels[0]
  const selectionError = unavailable
    ? t('workbench.parallel_model_unavailable', {
        model: getModelUiMetadata(unavailable).modelLabel,
      })
    : undefined
  const submitSelected = async (value?: string, options?: ChatSubmitOptions) => {
    if (!enabled || !selected.size) return submit(value, options)
    if (unavailable) return false
    const policy = Object.fromEntries(
      [
        RUNTIME_PERMISSION_MODE_OPTION,
        RUNTIME_COMMAND_APPROVAL_OPTION,
        'collaborationMode',
      ].flatMap(key => {
        const option = projectChat.selectedModelOptions[key]
        return option === undefined ? [] : [[key, option]]
      })
    )
    const parallelModels = Array.from(selected.keys(), key => {
      // The same selection snapshot drives the picker, admission and error banner.
      const model = available.get(key)!
      return {
        label: getModelUiMetadata(model).modelLabel,
        selection: toSelectionConfig(model, {
          ...getDefaultModelOptions(model),
          ...policy,
          [MODEL_SELECTION_OPTION]: 'model',
        }),
      }
    })
    const accepted = await submit(value, { ...options, parallelModels })
    if (accepted) setSelection(current => (current === selection ? new Map() : current))
    return accepted
  }
  return { submit: submitSelected, selection: selectionControl, selectionError }
}
