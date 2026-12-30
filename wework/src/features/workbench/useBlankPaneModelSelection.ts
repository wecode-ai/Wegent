import { useCallback, useMemo, useState } from 'react'
import { RUNTIME_COMMAND_APPROVAL_OPTION } from '@wegent/chat-core/runtime-permission'
import { isSameModelSelection, normalizeModelOptions } from '@/lib/model-ui'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import { isDeviceRuntimeProject } from '@/lib/runtime-project-state'
import type {
  ModelOptions,
  ModelSelectionConfig,
  RuntimeWorkListResponse,
  UnifiedModel,
  User,
} from '@/types/api'
import { findModelForSelection } from './runtimeContextUsage'
import { defaultNewChatModelSelection, resolveAutomaticModel } from './runtimeModelSelection'
import type { BlankPaneModelSelectionControls } from './workbenchContextTypes'
import {
  EMPTY_MODEL_OPTIONS,
  fixedProjectModelSelection,
  getSelectionKey,
} from './workbenchModelSelection'
import { getNewChatModelSelection } from './workbenchProviderHelpers'

const BLANK_SCOPE_PATTERN = /^blank:(\d+)$/
const EMPTY_PROJECT_MODEL_SELECTION_MAP: ReadonlyMap<number, ModelSelectionConfig> = new Map()

interface BlankPaneModelStore {
  models: UnifiedModel[]
  isCatalogReady: boolean
  isSelectionReady: boolean
  selectedModelAvailable: boolean
  hasSelectionForScope: (scopeKey: string) => boolean
  getSelectedModelForScope: (scopeKey: string) => UnifiedModel | null
  getSelectedModelOptionsForScope: (scopeKey: string) => ModelOptions
  setSelectionForScope: (
    scopeKey: string,
    model: UnifiedModel | null,
    options?: ModelOptions,
    restoredSelectionConfig?: ModelSelectionConfig | null,
    persist?: boolean
  ) => void
  setSelectedModelForScope: (
    scopeKey: string,
    model: UnifiedModel | null,
    persist?: boolean
  ) => void
  setSelectedModelAndOptionsForScope: (
    scopeKey: string,
    model: UnifiedModel,
    options: ModelOptions,
    persist?: boolean
  ) => void
  setSelectedModelOptionForScope: (
    scopeKey: string,
    optionId: string,
    value: string,
    persist?: boolean
  ) => void
}

interface UseBlankPaneModelSelectionOptions {
  userId: number
  currentUser: User | null | undefined
  runtimeWork: RuntimeWorkListResponse | null
  isBootstrapping: boolean
  activeBlankModelSelectionScopeKey: string | null
  activeBlankProjectId?: number | null
  modelStore: BlankPaneModelStore
}

/**
 * Derive a model store scope key for a blank new-conversation pane that can
 * never alias an existing runtime task scope.
 */
export function getBlankPaneModelScopeKey(
  userId: number,
  scopeKey: string,
  projectId: number | null = null
): string {
  const trimmed = scopeKey.trim()
  const safeScope = !trimmed || trimmed.startsWith('runtime:') ? 'blank:0' : trimmed
  const blankMatch = BLANK_SCOPE_PATTERN.exec(safeScope)
  const suffix = blankMatch ? blankMatch[1] : safeScope
  return projectId === null
    ? `user:${userId}:new-task:standalone:${suffix}`
    : `user:${userId}:new-task:project:${projectId}:${suffix}`
}

function resolveConfiguredBlankSelection(
  models: UnifiedModel[],
  projectSelection: ModelSelectionConfig | null,
  newChatSelection: ModelSelectionConfig | null
): {
  effectiveSelectionConfig: ModelSelectionConfig | null
  model: UnifiedModel | null
  options: ModelOptions
} {
  const configuredSelection = projectSelection
    ? fixedProjectModelSelection(projectSelection)
    : newChatSelection
  const configuredModel = findModelForSelection(models, configuredSelection)
  const resolvedSelectionConfig = configuredModel
    ? configuredSelection
    : (defaultNewChatModelSelection(models) ?? configuredSelection ?? null)
  const commandApproval = configuredSelection?.options?.[RUNTIME_COMMAND_APPROVAL_OPTION]
  const effectiveSelectionConfig =
    commandApproval !== undefined &&
    resolvedSelectionConfig !== configuredSelection &&
    resolvedSelectionConfig
      ? {
          ...resolvedSelectionConfig,
          options: {
            ...resolvedSelectionConfig.options,
            [RUNTIME_COMMAND_APPROVAL_OPTION]: commandApproval,
          },
        }
      : resolvedSelectionConfig
  const model =
    findModelForSelection(models, effectiveSelectionConfig) ?? resolveAutomaticModel(models)
  const rawOptions = effectiveSelectionConfig?.options ?? EMPTY_MODEL_OPTIONS
  const options = model ? normalizeModelOptions(model, rawOptions) : rawOptions
  return { effectiveSelectionConfig, model, options }
}

export function useBlankPaneModelSelection({
  userId,
  currentUser,
  runtimeWork,
  isBootstrapping,
  activeBlankModelSelectionScopeKey,
  activeBlankProjectId = null,
  modelStore,
}: UseBlankPaneModelSelectionOptions) {
  const {
    getSelectedModelForScope,
    getSelectedModelOptionsForScope,
    hasSelectionForScope,
    isCatalogReady,
    isSelectionReady,
    models,
    selectedModelAvailable: activeSelectedModelAvailable,
    setSelectedModelAndOptionsForScope,
    setSelectedModelForScope,
    setSelectedModelOptionForScope,
    setSelectionForScope,
  } = modelStore

  const { projectModelSelectionPairs, projectModelSelectionsSignature } = useMemo(() => {
    const pairs: Array<[number, ModelSelectionConfig]> = []
    let signature = ''
    for (const item of runtimeWork?.projects ?? []) {
      const project = item.project
      const selection = isDeviceRuntimeProject(project)
        ? (project.aiSettings?.modelSelection ?? null)
        : null
      if (!selection) continue
      const projectUiId = runtimeProjectUiId(project)
      pairs.push([projectUiId, selection])
      signature += `${projectUiId}=${getSelectionKey(selection)};`
    }
    return { projectModelSelectionPairs: pairs, projectModelSelectionsSignature: signature }
  }, [runtimeWork])

  const [projectModelSelectionCache, setProjectModelSelectionCache] = useState<{
    signature: string
    byProjectId: ReadonlyMap<number, ModelSelectionConfig>
  }>(() => ({ signature: '', byProjectId: EMPTY_PROJECT_MODEL_SELECTION_MAP }))

  let projectModelSelectionByProjectId = projectModelSelectionCache.byProjectId
  if (projectModelSelectionCache.signature !== projectModelSelectionsSignature) {
    const nextMap =
      projectModelSelectionPairs.length === 0
        ? EMPTY_PROJECT_MODEL_SELECTION_MAP
        : new Map<number, ModelSelectionConfig>(projectModelSelectionPairs)
    projectModelSelectionByProjectId = nextMap
    setProjectModelSelectionCache({
      signature: projectModelSelectionsSignature,
      byProjectId: nextMap,
    })
  }

  const newChatModelSelection = useMemo(
    () => getNewChatModelSelection(currentUser ?? null) ?? null,
    [currentUser]
  )

  const resolveBlankPaneModelSelection = useCallback(
    (scopeKey: string, projectId?: number | null): BlankPaneModelSelectionControls => {
      const effectiveProjectId = projectId === undefined ? activeBlankProjectId : projectId
      const modelScopeKey = getBlankPaneModelScopeKey(userId, scopeKey, effectiveProjectId)
      const projectModelSelection =
        effectiveProjectId !== null
          ? (projectModelSelectionByProjectId.get(effectiveProjectId) ?? null)
          : null
      const scopedModel = getSelectedModelForScope(modelScopeKey)
      const hasScopedModel = Boolean(scopedModel)
      const hasScopedSelection = hasSelectionForScope(modelScopeKey)
      const rawScopedOptions = getSelectedModelOptionsForScope(modelScopeKey)
      const hasScopedOptions = hasScopedSelection || Object.keys(rawScopedOptions).length > 0
      const fallback = resolveConfiguredBlankSelection(
        models,
        projectModelSelection,
        newChatModelSelection
      )
      const effectiveModel = scopedModel ?? fallback.model
      const effectiveOptions = !hasScopedOptions
        ? fallback.options
        : hasScopedModel
          ? rawScopedOptions
          : { ...fallback.options, ...rawScopedOptions }
      const catalogModel = effectiveModel
        ? models.find(candidate => isSameModelSelection(candidate, effectiveModel))
        : null
      const selectedModelAvailable = Boolean(
        effectiveModel &&
        !(catalogModel?.compatibilityDisabled ?? effectiveModel.compatibilityDisabled)
      )
      const selectionReady =
        activeBlankModelSelectionScopeKey !== null &&
        modelScopeKey === activeBlankModelSelectionScopeKey
          ? isSelectionReady && activeSelectedModelAvailable
          : !isBootstrapping && isCatalogReady && selectedModelAvailable
      return {
        selectionReady,
        selectedModel: effectiveModel,
        selectedModelOptions: effectiveOptions,
      }
    },
    [
      activeBlankModelSelectionScopeKey,
      activeBlankProjectId,
      activeSelectedModelAvailable,
      getSelectedModelForScope,
      getSelectedModelOptionsForScope,
      hasSelectionForScope,
      isBootstrapping,
      isCatalogReady,
      isSelectionReady,
      models,
      newChatModelSelection,
      projectModelSelectionByProjectId,
      userId,
    ]
  )

  const ensureBlankPaneSelection = useCallback(
    (scopeKey: string, projectId?: number | null) => {
      const effectiveProjectId = projectId === undefined ? activeBlankProjectId : projectId
      const modelScopeKey = getBlankPaneModelScopeKey(userId, scopeKey, effectiveProjectId)
      const projectModelSelection =
        effectiveProjectId !== null
          ? (projectModelSelectionByProjectId.get(effectiveProjectId) ?? null)
          : null
      const persist =
        activeBlankModelSelectionScopeKey !== null &&
        modelScopeKey === activeBlankModelSelectionScopeKey &&
        projectModelSelection === null
      if (!hasSelectionForScope(modelScopeKey) || !getSelectedModelForScope(modelScopeKey)) {
        const fallback = resolveConfiguredBlankSelection(
          models,
          projectModelSelection,
          newChatModelSelection
        )
        const existingOptions = getSelectedModelOptionsForScope(modelScopeKey)
        const seededOptions =
          Object.keys(existingOptions).length > 0
            ? { ...fallback.options, ...existingOptions }
            : fallback.options
        if (fallback.model) {
          setSelectionForScope(
            modelScopeKey,
            fallback.model,
            seededOptions,
            fallback.effectiveSelectionConfig,
            false
          )
        }
      }
      return { modelScopeKey, persist }
    },
    [
      activeBlankModelSelectionScopeKey,
      activeBlankProjectId,
      getSelectedModelForScope,
      getSelectedModelOptionsForScope,
      hasSelectionForScope,
      models,
      newChatModelSelection,
      projectModelSelectionByProjectId,
      setSelectionForScope,
      userId,
    ]
  )

  const setBlankPaneSelectedModel = useCallback(
    (scopeKey: string, model: UnifiedModel | null, projectId?: number | null) => {
      const { modelScopeKey, persist } = ensureBlankPaneSelection(scopeKey, projectId)
      setSelectedModelForScope(modelScopeKey, model, persist)
    },
    [ensureBlankPaneSelection, setSelectedModelForScope]
  )

  const setBlankPaneSelectedModelAndOptions = useCallback(
    (scopeKey: string, model: UnifiedModel, options: ModelOptions, projectId?: number | null) => {
      const { modelScopeKey, persist } = ensureBlankPaneSelection(scopeKey, projectId)
      setSelectedModelAndOptionsForScope(modelScopeKey, model, options, persist)
    },
    [ensureBlankPaneSelection, setSelectedModelAndOptionsForScope]
  )

  const setBlankPaneSelectedModelOption = useCallback(
    (scopeKey: string, optionId: string, value: string, projectId?: number | null) => {
      const { modelScopeKey, persist } = ensureBlankPaneSelection(scopeKey, projectId)
      setSelectedModelOptionForScope(modelScopeKey, optionId, value, persist)
    },
    [ensureBlankPaneSelection, setSelectedModelOptionForScope]
  )

  return {
    resolveBlankPaneModelSelection,
    setBlankPaneSelectedModel,
    setBlankPaneSelectedModelAndOptions,
    setBlankPaneSelectedModelOption,
  }
}
