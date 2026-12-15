import { getCloudModelUpstreamApiFormat } from '@wegent/chat-core/model-execution'
import { providerModelCatalogName } from '@wegent/chat-core/runtime-model-selection'
import type { UnifiedModel } from '@/types/api'

const protocol = 'openai-chat-completions'

/** Project the same model identity into Antigravity's existing model picker. */
export function antigravityCatalogModels(
  models: UnifiedModel[],
  sourceModels: readonly UnifiedModel[] = models
): UnifiedModel[] {
  const nativeApprovals = sourceModels.find(
    candidate =>
      candidate.runtime?.family === 'acp' &&
      candidate.runtime?.provider === 'antigravity' &&
      Array.isArray(candidate.config?.supportedCommandApprovals)
  )?.config?.supportedCommandApprovals

  return models.flatMap(model => {
    if (model.isActive === false || model.compatibilityDisabled || model.runtime?.family === 'acp')
      return []
    const local = model.config?.weworkModelKind === 'model-interface'
    const cloud = model.type === 'public' || model.type === 'user' || model.type === 'group'
    if (!local && !cloud) return []
    const primary = local ? model.config?.upstreamApiFormat : getCloudModelUpstreamApiFormat(model)
    const interfaces = model.config?.interfaceProtocols
    const matches = Array.isArray(interfaces) && interfaces.includes(protocol)
    if (!(local && Array.isArray(interfaces) ? matches : primary === protocol || matches)) return []
    const id = JSON.stringify([model.type, model.namespace, model.resourceUserId, model.name])
    return [
      {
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
          ...(nativeApprovals ? { supportedCommandApprovals: nativeApprovals } : {}),
          ui: { modelLabel: model.displayName ?? model.name },
        },
      },
    ]
  })
}
