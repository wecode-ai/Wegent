import type {
  ModelProvider,
  ProviderModel,
} from '../../../electron/src/host/model-configuration-contract'
import {
  LOCAL_MODEL_PROVIDER_PROFILES,
  findLocalModelProviderProfile,
} from '../../../electron/src/shared/model-provider-profiles'
export {
  LOCAL_MODEL_PROVIDER_PROFILES,
  findLocalModelProviderProfile,
  findConfiguredLocalModelProviderProfile,
} from '../../../electron/src/shared/model-provider-profiles'
export type {
  LocalModelProviderProfileId,
  LocalModelProviderProfile,
  DiscoveredLocalModel,
  LocalModelProviderConnectionTest,
} from '../../../electron/src/shared/model-provider-profiles'

export function localModelSupportsImageInput(config: {
  catalogEntry?: ProviderModel['catalog_entry']
  providerProfileId?: ProviderModel['provider_profile_id']
  modelId: ProviderModel['model_id']
  baseUrl: ModelProvider['base_url']
  apiFormat: ModelProvider['api_format']
}): boolean {
  const declaredModalities = config.catalogEntry?.input_modalities
  if (Array.isArray(declaredModalities) && declaredModalities.includes('image')) return true

  const profile = findLocalModelProviderProfile(config.providerProfileId)
  if (profile.modelDefaults?.[config.modelId]?.inputModalities?.includes('image') === true) {
    return true
  }

  const normalizedBaseUrl = config.baseUrl.replace(/\/+$/, '').toLowerCase()
  return LOCAL_MODEL_PROVIDER_PROFILES.some(
    candidate =>
      candidate.id !== 'custom' &&
      candidate.apiFormat === config.apiFormat &&
      candidate.baseUrl.replace(/\/+$/, '').toLowerCase() === normalizedBaseUrl &&
      candidate.modelDefaults?.[config.modelId]?.inputModalities?.includes('image') === true
  )
}
