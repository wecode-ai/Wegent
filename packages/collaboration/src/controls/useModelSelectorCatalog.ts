import { useMemo } from 'react'
import { MODEL_WINDOW_THRESHOLD, useModelGroupPreview } from './modelSourceCatalog'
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
  const deferred = open && grouped && field?.resolveValue && models.length > MODEL_WINDOW_THRESHOLD
  const preview = useModelGroupPreview(deferred ? models : undefined, true)
  const visibleModels = (isField && !open) || (deferred && !preview.data) ? empty : models
  const getValue = field?.getValue
  const resolveValue = field?.resolveValue
  return useMemo(() => {
    if (isField)
      return {
        ...(deferred && preview.data && getValue && resolveValue
          ? {
              familyGroups: preview.data,
              choiceKey: getValue,
              resolveChoice: resolveValue,
            }
          : fieldCatalog(visibleModels, grouped)),
        preparation: deferred && preview.status !== 'ready' ? preview.status : undefined,
        desktopModels: visibleModels,
        defaultModel: null,
        powerPresets: [],
      }
    return { ...pickerCatalog(visibleModels), preparation: undefined }
  }, [isField, visibleModels, grouped, deferred, preview, getValue, resolveValue])
}

// Both entry points receive immutable catalog snapshots. Keep query, translation
// and selection state local, and avoid building presets for slash-only consumers.
const orders = new WeakMap<UnifiedModel[], ReturnType<typeof buildOrder>>()
const pickers = new WeakMap<UnifiedModel[], ReturnType<typeof buildPicker>>()

function buildOrder(models: UnifiedModel[]) {
  const familyGroups = groupModelsByFamily(models)
  return {
    familyGroups,
    desktopModels: familyGroups.flatMap(group => group.models),
  }
}

export function modelPickerOrder(models: UnifiedModel[]) {
  let order = orders.get(models)
  if (!order) {
    order = buildOrder(models)
    orders.set(models, order)
  }
  return order
}

function buildPicker(models: UnifiedModel[]) {
  const order = modelPickerOrder(models)
  const defaultModel = defaultNewChatModel(models)
  return {
    ...order,
    defaultModel,
    powerPresets: getModelPowerPresets(order.desktopModels, defaultModel),
    choiceKey: modelSelectionKey,
    resolveChoice: (key: string) => modelCatalogIndex(models).byKey.get(key),
  }
}

function pickerCatalog(models: UnifiedModel[]) {
  let catalog = pickers.get(models)
  if (!catalog) {
    catalog = buildPicker(models)
    pickers.set(models, catalog)
  }
  return catalog
}
