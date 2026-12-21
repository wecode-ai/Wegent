import {
  findModelForSelection,
  restoreProviderModelAlias,
} from '@wegent/chat-core/runtime-model-selection'
import { modelSelectionIdentityOptions } from '@wegent/collaboration/controls/runtimeModelSelection'
import type { RuntimeProviderStandInPolicy } from '../contracts'

export const acpStandInPolicy: RuntimeProviderStandInPolicy = {
  loadNativeCatalogInitially: false,

  indexCatalogEntry(entry, context) {
    const aliases = entry.model.config?.providerModelAliases
    if (!Array.isArray(aliases)) return
    for (const nativeId of aliases) {
      if (typeof nativeId !== 'string') continue
      const identity = { ...entry.identity, model_id: nativeId }
      const key = context.identityKey(identity)
      if (context.byIdentity.has(key)) continue
      const model = restoreProviderModelAlias(entry.model, nativeId, nativeId)
      context.byIdentity.set(key, { model, identity, isDefault: false })
    }
  },

  resolveModelIdentity(model, options, context) {
    const { providerInstanceId, nativeModelId } = modelSelectionIdentityOptions(model, options)
    if (!providerInstanceId || !nativeModelId) return null
    const key = context.identityKey({
      runtime: 'acp',
      provider: providerInstanceId,
      model_id: nativeModelId,
    })
    return context.byIdentity.get(key)?.identity ?? null
  },

  resolveDisplayModel(models, model) {
    return (
      findModelForSelection(models, {
        modelName: model.name,
        modelType: model.type,
        options: modelSelectionIdentityOptions(model),
      }) ?? model
    )
  },
}
