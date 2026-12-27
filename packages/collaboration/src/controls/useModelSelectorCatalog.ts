import { useMemo } from 'react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import { groupModelsByFamily, modelSelectionKey } from './model-ui'
import { getModelPowerPresets, modelCatalogIndex } from './model-selector-utils'
import type { ModelSelectorProps } from './model-selector-types'
import { defaultNewChatModel } from './runtimeModelSelection'

// Field owners already restrict their catalogs to eligible models. Share the display
// order across fields that reference the same immutable catalog (e.g. installed apps).
function fieldCatalog(models: UnifiedModel[], grouped: boolean) {
  const fields = grouped ? groupedFields : orderedFields
  const cached = fields.get(models)
  if (cached) return cached
  const familyGroups = grouped ? groupModelsByFamily(models, true) : []
  const keys = new Map(models.map((model, index) => [model, String(index)]))
  const catalog = {
    familyGroups,
    choiceKey: (model: UnifiedModel) => keys.get(model)!,
    resolveChoice: (key: string) => models[Number(key)],
  }
  fields.set(models, catalog)
  return catalog
}

interface DisplayCatalog {
  familyGroups: ReturnType<typeof groupModelsByFamily>
  choiceKey(model: UnifiedModel): string
  resolveChoice(key: string): UnifiedModel | undefined
}
const orderedFields = new WeakMap<UnifiedModel[], DisplayCatalog>()
const groupedFields = new WeakMap<UnifiedModel[], DisplayCatalog>()
const empty: UnifiedModel[] = []

export function useModelSelectorCatalog(
  models: UnifiedModel[],
  field: ModelSelectorProps['field'],
  open: boolean
) {
  const isField = Boolean(field)
  const grouped = field?.grouped !== false
  const visibleModels = isField && !open ? empty : models
  return useMemo(() => {
    if (isField)
      return {
        ...fieldCatalog(visibleModels, grouped),
        desktopModels: visibleModels,
        defaultModel: null,
        powerPresets: [],
      }
    const familyGroups = groupModelsByFamily(visibleModels)
    const desktopModels = familyGroups.flatMap(group => group.models)
    const defaultModel = defaultNewChatModel(visibleModels)
    return {
      familyGroups,
      desktopModels,
      defaultModel,
      powerPresets: getModelPowerPresets(desktopModels, defaultModel),
      choiceKey: modelSelectionKey,
      resolveChoice: (key: string) => modelCatalogIndex(visibleModels).byKey.get(key),
    }
  }, [isField, visibleModels, grouped])
}
