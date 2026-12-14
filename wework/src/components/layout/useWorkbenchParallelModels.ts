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
  setError,
}: {
  enabled: boolean
  projectChat: ProjectChatControls
  submit: (
    value?: string,
    options?: ChatSubmitOptions & Pick<RuntimePaneSendOptions, 'parallelModels'>
  ) => Promise<boolean | undefined>
  setError: (message: string) => void
}) {
  const { t } = useTranslation('common')
  const [selection, setSelection] = useState<ReadonlyMap<string, UnifiedModel>>(() => new Map())
  const primaryModel = projectChat.selectedModel
  const primaryKey = primaryModel ? modelSelectionKey(primaryModel) : null
  const choices = useMemo(
    () =>
      enabled
        ? projectChat.models.filter(
            model =>
              !model.compatibilityDisabled &&
              supportsRuntimeCapability(inferRuntimeName(model), 'supportsParallelLaunch') &&
              modelSelectionKey(model) !== primaryKey
          )
        : [],
    [enabled, projectChat.models, primaryKey]
  )
  const available = useMemo(
    () => new Map(choices.map(model => [modelSelectionKey(model), model])),
    [choices]
  )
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
  const submitSelected = async (value?: string, options?: ChatSubmitOptions) => {
    if (!enabled || !selected.size) return submit(value, options)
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
    const parallelModels = []
    for (const [key, previous] of selected) {
      const model = available.get(key)
      if (!model) {
        setError(
          t('workbench.parallel_model_unavailable', {
            model: getModelUiMetadata(previous).modelLabel,
          })
        )
        return false
      }
      parallelModels.push({
        label: getModelUiMetadata(model).modelLabel,
        selection: toSelectionConfig(model, {
          ...getDefaultModelOptions(model),
          ...policy,
          [MODEL_SELECTION_OPTION]: 'model',
        }),
      })
    }
    const accepted = await submit(value, { ...options, parallelModels })
    if (accepted) setSelection(current => (current === selection ? new Map() : current))
    return accepted
  }
  const selectionControl = useMemo<ParallelModelSelection | undefined>(
    () =>
      enabled && (available.size > 0 || selected.size > 0)
        ? {
            maxModels: MAX_PARALLEL_MODELS,
            eligibleKeys: new Set(available.keys()),
            selectedKeys: new Set(selected.keys()),
            unavailableModels: [...selected].flatMap(([key, model]) =>
              available.has(key) ? [] : [model]
            ),
            onToggle: toggle,
          }
        : undefined,
    [available, enabled, selected, toggle]
  )
  return { submit: submitSelected, selection: selectionControl }
}
