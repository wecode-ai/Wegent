import { getCloudModelUpstreamApiFormat } from '@wegent/chat-core/model-execution'
import { providerModelCatalogName } from '@wegent/chat-core/runtime-model-selection'
import type { UnifiedModel } from '@/types/api'

const protocol = 'openai-chat-completions'

export function resolveAntigravityCommandApprovals(
  models: readonly UnifiedModel[]
): readonly unknown[] | null {
  for (const candidate of models) {
    if (
      candidate.runtime?.family === 'acp' &&
      (candidate.runtime?.provider === 'antigravity' ||
        candidate.runtime?.provider === 'antigravity_app') &&
      Array.isArray(candidate.config?.supportedCommandApprovals)
    ) {
      return Object.freeze([...candidate.config.supportedCommandApprovals])
    }
  }
  return null
}

/** Project one cloud or local OpenAI model into Antigravity's model picker in O(1). */
export function projectAntigravityCatalogModel(
  model: UnifiedModel,
  supportedCommandApprovals?: readonly unknown[] | null
): UnifiedModel | null {
  if (model.isActive === false || model.compatibilityDisabled || model.runtime?.family === 'acp')
    return null
  const local = model.config?.weworkModelKind === 'model-interface'
  const cloud = model.type === 'public' || model.type === 'user' || model.type === 'group'
  if (!local && !cloud) return null
  const primary = local ? model.config?.upstreamApiFormat : getCloudModelUpstreamApiFormat(model)
  const interfaces = model.config?.interfaceProtocols
  const matches = Array.isArray(interfaces) && interfaces.includes(protocol)
  if (!(local && Array.isArray(interfaces) ? matches : primary === protocol || matches)) return null
  const id = JSON.stringify([model.type, model.namespace, model.resourceUserId, model.name])
  const sharedApprovals = supportedCommandApprovals
    ? Object.isFrozen(supportedCommandApprovals)
      ? supportedCommandApprovals
      : [...supportedCommandApprovals]
    : undefined
  return {
    ...model,
    name: providerModelCatalogName('antigravity', id),
    modelId: id,
    runtime: { family: 'acp', provider: 'antigravity' },
    config: {
      ...model.config,
      providerInstanceId: 'antigravity',
      nativeModelId: id,
      harnessProviderLabel: 'Antigravity',
      weworkAntigravityModel: model.name,
      ...(sharedApprovals ? { supportedCommandApprovals: sharedApprovals } : {}),
      ui: { modelLabel: model.displayName ?? model.name },
    },
  }
}

/** Project the same model identity into Antigravity's existing model picker. */
export function antigravityCatalogModels(
  models: UnifiedModel[],
  supportedCommandApprovals?: readonly unknown[] | null
): UnifiedModel[] {
  const rawApprovals =
    supportedCommandApprovals === undefined
      ? resolveAntigravityCommandApprovals(models)
      : supportedCommandApprovals
  const approvals = rawApprovals
    ? Object.isFrozen(rawApprovals)
      ? rawApprovals
      : Object.freeze([...rawApprovals])
    : null
  const projected: UnifiedModel[] = []
  for (const model of models) {
    const entry = projectAntigravityCatalogModel(model, approvals)
    if (entry) projected.push(entry)
  }
  return projected
}
