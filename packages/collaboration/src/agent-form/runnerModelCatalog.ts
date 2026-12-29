import type { UnifiedModel } from '@wegent/chat-core/models'
import {
  codexPickerDisplayName,
  localCodexModelSource
} from '@wegent/chat-core/runtime-model-catalog'
import {
  foldProviderModelFamilies,
  providerModelDisplayName,
  providerRunnerModelFields
} from '../providers/acp/runner-model-catalog'
import {
  cloudRunnerModelIdentity,
  runnerModelIdentity,
  type RunnerModel,
  type RunnerModelIdentity
} from './runnerRouting'

export interface RunnerModelCatalogEntry {
  model: UnifiedModel
  identity: RunnerModelIdentity
  isDefault: boolean
}

export function runnerModelDisplayName(
  model: RunnerModel,
  translate?: (key: string, fallback: string) => string
): string {
  return providerModelDisplayName(model, translate) ?? (model.label?.trim() || model.model_id)
}

export function conversationRunnerModels(nativeModels: RunnerModel[]): UnifiedModel[] {
  return foldProviderModelFamilies(nativeModels, runnerModelCatalog(nativeModels, []))
}

/** Native catalog DTOs enter the common display catalog once; cloud models stay unchanged. */
export function runnerModelCatalog(
  nativeModels: RunnerModel[],
  cloudModels: UnifiedModel[],
  runtime?: RunnerModelIdentity['runtime']
): RunnerModelCatalogEntry[] {
  const entries: RunnerModelCatalogEntry[] = nativeModels
    .filter((model) => !runtime || model.runtime === runtime)
    .map((nativeModel) => {
      const modelRuntime = nativeModel.runtime
      const providerFields = providerRunnerModelFields(nativeModel)
      const codexSource =
        modelRuntime === 'codex'
          ? localCodexModelSource({
              providerId: nativeModel.provider,
              providerName: nativeModel.account_label,
              providerType: nativeModel.provider === 'openai' ? 'official' : 'provider',
              defaultReasoningEffort: nativeModel.default_reasoning_effort,
              supportedReasoningEfforts: nativeModel.supported_reasoning_efforts ?? undefined
            })
          : null
      const rawDisplayName = runnerModelDisplayName(nativeModel)
      const displayName =
        modelRuntime === 'codex' && !nativeModel.model_id.startsWith('local-model:')
          ? codexPickerDisplayName(rawDisplayName)
          : rawDisplayName
      const source =
        codexSource !== null
          ? {
              ...codexSource,
              config: {
                protocol: 'openai-responses',
                apiFormat: 'responses',
                ...codexSource.config,
                ...(nativeModel.provider === 'openai' ? { codexAuthConfigured: true } : {}),
                codexOfficialModelId: nativeModel.model_id,
                codexIsDefault: nativeModel.is_default,
                ui: {
                  ...codexSource.config.ui,
                  modelLabel: displayName
                },
                ...(nativeModel.model_id.startsWith('local-model:') && nativeModel.provider
                  ? { runnerModelProvider: nativeModel.provider }
                  : {})
              }
            }
          : {
              provider: 'local',
              ...(providerFields && { config: providerFields.config })
            }
      return {
        model: {
          ...source,
          name: providerFields?.name ?? nativeModel.model_id,
          type: 'runtime',
          displayName,
          modelId: nativeModel.model_id,
          runtime: {
            family: modelRuntime,
            provider: providerFields?.runtimeProvider ?? nativeModel.provider
          },
          isActive: true
        },
        identity: runnerModelIdentity(nativeModel),
        isDefault: nativeModel.is_default
      }
    })
  if (!runtime) return entries
  for (const model of cloudModels) {
    const identity = cloudRunnerModelIdentity(model, runtime)
    if (identity) entries.push({ model, identity, isDefault: false })
  }
  return entries
}
