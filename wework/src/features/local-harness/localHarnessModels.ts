import {
  findHarnessLaunchPolicy,
  type HarnessProxyRegistration,
  type LocalHarnessModelLaunchConfig,
  type LocalHarnessModelOption,
} from '@/providers'
import type { LocalHarnessId } from '@/lib/local-harness'
import { getDefaultModelOptions, getModelDisplayLabel } from '@/lib/model-ui'
import type { ModelOptions, UnifiedModel } from '@/types/api'

export type { HarnessProxyRegistration, LocalHarnessModelLaunchConfig, LocalHarnessModelOption }

const HARNESS_MODEL_ALIAS = 'wework-selected'

export function localHarnessModelOptionKey(model: UnifiedModel): string {
  return [
    'wework',
    model.type,
    model.namespace ?? '',
    String(model.resourceUserId ?? ''),
    model.name,
  ]
    .map(encodeURIComponent)
    .join(':')
}

export function listLocalHarnessModelOptions(
  _harnessId: LocalHarnessId,
  models: UnifiedModel[],
  selectedModel: UnifiedModel | null = null,
  selectedModelOptions: ModelOptions = {}
): LocalHarnessModelOption[] {
  const options: LocalHarnessModelOption[] = []
  for (const model of models) {
    if (model.isActive === false || model.compatibilityDisabled || model.runtime?.family === 'acp')
      continue
    if (model.provider === 'local') {
      const modelKind =
        typeof model.config?.weworkModelKind === 'string' ? model.config.weworkModelKind : ''
      if (modelKind !== 'model-interface') continue
      options.push({
        key: localHarnessModelOptionKey(model),
        label: getModelDisplayLabel(model),
        source: 'local',
        model,
        options:
          selectedModel?.name === model.name && selectedModel.type === model.type
            ? selectedModelOptions
            : getDefaultModelOptions(model),
      })
      continue
    }
    if (
      !['public', 'user', 'group'].includes(model.type) ||
      !model.namespace ||
      typeof model.resourceUserId !== 'number'
    ) {
      continue
    }
    options.push({
      key: localHarnessModelOptionKey(model),
      label: getModelDisplayLabel(model),
      source: 'cloud',
      model,
      options:
        selectedModel?.name === model.name && selectedModel.type === model.type
          ? selectedModelOptions
          : getDefaultModelOptions(model),
    })
  }
  return options
}

export function harnessLaunchThroughMessagesProxy(
  harnessId: LocalHarnessId,
  option: LocalHarnessModelOption,
  registration: HarnessProxyRegistration
): LocalHarnessModelLaunchConfig {
  const providerLaunch = findHarnessLaunchPolicy(harnessId)
  if (providerLaunch) {
    return providerLaunch.buildProxyLaunchConfig(option, registration)
  }
  return {
    modelId: '__kimi_env_model__',
    proxyToken: registration.token,
    baseUrl: registration.baseUrl,
    env: {
      KIMI_MODEL_NAME: HARNESS_MODEL_ALIAS,
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_BASE_URL: registration.baseUrl,
      KIMI_MODEL_API_KEY: 'wework-local-router',
      KIMI_MODEL_DISPLAY_NAME: option.label,
      ...(option.model.contextWindow
        ? { KIMI_MODEL_MAX_CONTEXT_SIZE: String(option.model.contextWindow) }
        : {}),
      ...(option.model.maxOutputTokens
        ? { KIMI_MODEL_MAX_OUTPUT_SIZE: String(option.model.maxOutputTokens) }
        : {}),
    },
  }
}
