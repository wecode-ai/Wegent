import type { UnifiedModel } from '@wegent/chat-core/models'
import { providerModelCatalogName } from '@wegent/chat-core/runtime-model-selection'
import { normalizeModelOptionValue } from '@wegent/chat-core/local-runtime-model'
import { reasoningOption } from '../../controls/model-reasoning'
import type { RunnerModel } from '../../agent-form/runnerRouting'

export function providerModelDisplayName(
  model: RunnerModel,
  translate?: (key: string, fallback: string) => string
): string | undefined {
  if (model.runtime !== 'acp') return undefined
  const family = model.model_family
  if (family && translate) {
    const effort = normalizeModelOptionValue('reasoning', family.effort.id) ?? family.effort.id
    const { labelKey, label } = reasoningOption(effort)
    if (labelKey) return `${family.label} ${translate(labelKey, label)}`
  }

  const instanceLabel = model.account_label
  if (!instanceLabel || !model.label.startsWith(`${instanceLabel}/`)) return model.label

  return model.label.slice(instanceLabel.length + 1).trim() || model.label
}

interface Variant {
  native: RunnerModel
  model: UnifiedModel
  effort: string
  order: number
}

// agy lists thought_level for the current family only. Keep unmatched flat
// variants as standalone rows until the same provider confirms the family.
function antigravityVariant(native: RunnerModel) {
  const provider = native.provider_instance_id ?? native.provider
  if (native.runtime !== 'acp' || (provider !== 'antigravity' && provider !== 'antigravity_app'))
    return
  const split = native.model_id.lastIndexOf('-')
  if (split <= 0) return
  const effort = native.model_id.slice(split + 1)
  if (!['low', 'medium', 'high', 'xhigh'].includes(effort)) return
  return { id: native.model_id.slice(0, split), effort }
}

/** Conversation composers select a model family and its reasoning effort independently. */
export function foldProviderModelFamilies(
  nativeModels: RunnerModel[],
  catalog: readonly { model: UnifiedModel }[]
): UnifiedModel[] {
  const models = new Map<string, UnifiedModel>()
  const families = new Map<string, Variant[]>()
  const standalone = new Map<string, (Variant & { key: string })[]>()
  for (const [index, native] of nativeModels.entries()) {
    const model = catalog[index].model
    const family = native.runtime === 'acp' ? native.model_family : undefined
    const key = family
      ? JSON.stringify([model.runtime?.provider, family.id])
      : JSON.stringify([native.runtime, native.provider, native.model_id])
    if (!models.has(key)) models.set(key, model)
    if (!family) {
      const variant = antigravityVariant(native)
      if (!variant) continue
      const familyKey = JSON.stringify([model.runtime?.provider, variant.id])
      const pending = standalone.get(familyKey) ?? []
      pending.push({
        native,
        model,
        key,
        effort: variant.effort,
        order: reasoningOption(variant.effort).order
      })
      standalone.set(familyKey, pending)
      continue
    }
    const group = families.get(key) ?? []
    group.push({ native, model, effort: family.effort.id, order: family.effort.order })
    families.set(key, group)
  }
  for (const [key, variants] of families) {
    const family = variants[0].native.model_family!
    const additional = standalone.get(key)
    if (additional) {
      for (const variant of variants) variant.order = reasoningOption(variant.effort).order
      for (const variant of additional) {
        models.delete(variant.key)
        variants.push(variant)
      }
    }
    if (variants.length < 2) continue
    const preferred = variants.find(({ native }) => native.is_default) ?? variants[0]
    const byEffort = new Map<string, string>()
    const byNativeId = new Map<string, string>()
    const aliases = new Set<string>()
    const ordered = variants.sort((a, b) => a.order - b.order)
    for (const { native, effort: rawEffort } of ordered) {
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
          defaultReasoningEffort: byNativeId.get(preferred.native.model_id)
        }
      }
    })
  }
  return [...models.values()]
}

export function providerRunnerModelFields(nativeModel: RunnerModel) {
  if (nativeModel.runtime !== 'acp') return undefined
  const instanceId = nativeModel.provider_instance_id ?? nativeModel.provider
  return {
    name: providerModelCatalogName(instanceId, nativeModel.model_id),
    runtimeProvider: instanceId,
    config: {
      providerInstanceId: instanceId,
      harnessProviderLabel: nativeModel.account_label,
      nativeModelId: nativeModel.model_id,
      providerModelAliases: nativeModel.provider_model_aliases,
      modelPickerDefault: nativeModel.is_default,
      supportedPermissionModes: nativeModel.supported_permission_modes,
      supportedCommandApprovals: nativeModel.supported_command_approvals,
      ui: {
        family: `harness-provider:${instanceId}`,
        familyLabel: nativeModel.account_label
      }
    }
  }
}
