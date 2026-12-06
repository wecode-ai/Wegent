import type { UnifiedModel } from '@wegent/chat-core/models'
import { localCodexModelSource } from '@wegent/chat-core/runtime-model-catalog'
import { normalizeModelOptionValue } from '@wegent/chat-core/local-runtime-model'
import { reasoningOption } from '../controls/model-reasoning'
import {
  cloudRunnerModelIdentity,
  runnerModelIdentity,
  type RunnerModel,
  type RunnerModelIdentity,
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
  const family = model.runtime === 'acp' ? model.model_family : undefined
  if (family && translate) {
    const effort = normalizeModelOptionValue('reasoning', family.effort.id) ?? family.effort.id
    const { labelKey, label } = reasoningOption(effort)
    if (labelKey) return `${family.label} ${translate(labelKey, label)}`
  }

  const instanceLabel = model.account_label
  if (model.runtime !== 'acp' || !instanceLabel || !model.label.startsWith(`${instanceLabel}/`))
    return model.label

  return model.label.slice(instanceLabel.length + 1).trim() || model.label
}

/** Conversation composers select a model family and its reasoning effort independently. */
export function conversationRunnerModels(nativeModels: RunnerModel[]): UnifiedModel[] {
  const catalog = runnerModelCatalog(nativeModels, [])
  const models = new Map<string, UnifiedModel>()
  const families = new Map<string, { native: RunnerModel; model: UnifiedModel }[]>()
  for (const [index, native] of nativeModels.entries()) {
    const model = catalog[index].model
    const family = native.runtime === 'acp' ? native.model_family : undefined
    const key = family
      ? JSON.stringify([model.runtime?.provider, family.id])
      : JSON.stringify([native.runtime, native.provider, native.model_id])
    if (!models.has(key)) models.set(key, model)
    if (!family) continue
    const group = families.get(key)
    if (group) group.push({ native, model })
    else families.set(key, [{ native, model }])
  }
  for (const [key, variants] of families) {
    if (variants.length < 2) continue
    const preferred = variants.find(({ native }) => native.is_default) ?? variants[0]
    const family = preferred.native.model_family!
    const byEffort = new Map<string, string>()
    const byNativeId = new Map<string, string>()
    const aliases = new Set<string>()
    const ordered = variants
      .slice()
      .sort((a, b) => a.native.model_family!.effort.order - b.native.model_family!.effort.order)
    for (const { native } of ordered) {
      const rawEffort = native.model_family!.effort.id
      const effort = normalizeModelOptionValue('reasoning', rawEffort) ?? rawEffort
      byEffort.set(effort, native.model_id)
      byNativeId.set(native.model_id, effort)
      if (native.model_id !== preferred.native.model_id) aliases.add(native.model_id)
      for (const alias of native.provider_model_aliases ?? []) aliases.add(alias)
    }
    models.set(key, {
      ...preferred.model,
      displayName: family.label,
      config: {
        ...preferred.model.config,
        providerModelAliases: [...aliases],
        providerModelFamilyId: family.id,
        providerModelByReasoning: Object.fromEntries(byEffort),
        providerReasoningByModelId: Object.fromEntries(byNativeId),
        ui: {
          ...(preferred.model.config?.ui as Record<string, unknown> | undefined),
          reasoningEfforts: [...byEffort.keys()],
          defaultReasoningEffort: byNativeId.get(preferred.native.model_id),
        },
      },
    })
  }
  return [...models.values()]
}

/** Native catalog DTOs enter the common display catalog once; cloud models stay unchanged. */
export function runnerModelCatalog(
  nativeModels: RunnerModel[],
  cloudModels: UnifiedModel[],
  runtime?: RunnerModelIdentity['runtime']
): RunnerModelCatalogEntry[] {
  const entries: RunnerModelCatalogEntry[] = nativeModels
    .filter(model => !runtime || model.runtime === runtime)
    .map(nativeModel => {
      const modelRuntime = nativeModel.runtime
      const instanceId = nativeModel.provider_instance_id ?? nativeModel.provider
      const source =
        modelRuntime === 'codex'
          ? localCodexModelSource({
              providerId: nativeModel.provider,
              providerName: nativeModel.account_label,
              providerType: nativeModel.provider === 'openai' ? 'official' : 'provider',
              defaultReasoningEffort: nativeModel.default_reasoning_effort,
              supportedReasoningEfforts: nativeModel.supported_reasoning_efforts ?? undefined,
            })
          : modelRuntime === 'acp'
            ? {
                provider: 'local',
                config: {
                  providerInstanceId: instanceId,
                  harnessProviderLabel: nativeModel.account_label,
                  nativeModelId: nativeModel.model_id,
                  providerModelAliases: nativeModel.provider_model_aliases,
                  modelPickerDefault: nativeModel.is_default,
                  supportedPermissionModes: nativeModel.supported_permission_modes,
                  ui: {
                    family: `harness-provider:${instanceId}`,
                    familyLabel: nativeModel.account_label,
                  },
                },
              }
            : { provider: 'local' }
      return {
        model: {
          ...source,
          name:
            modelRuntime === 'acp'
              ? `acp:${JSON.stringify([instanceId, nativeModel.model_id])}`
              : nativeModel.model_id,
          type: 'runtime',
          displayName: runnerModelDisplayName(nativeModel),
          modelId: nativeModel.model_id,
          runtime: {
            family: modelRuntime,
            provider: modelRuntime === 'acp' ? instanceId : nativeModel.provider,
          },
        },
        identity: runnerModelIdentity(nativeModel),
        isDefault: nativeModel.is_default,
      }
    })
  if (!runtime) return entries
  for (const model of cloudModels) {
    const identity = cloudRunnerModelIdentity(model, runtime)
    if (identity) entries.push({ model, identity, isDefault: false })
  }
  return entries
}
