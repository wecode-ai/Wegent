import { createModelFieldCatalog } from '@wegent/collaboration/controls/model-selector-utils'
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

function createHarnessCatalog() {
  return createModelFieldCatalog<LocalHarnessModelOption>(
    option => option.model,
    option => option.key
  )
}
const catalogs = new WeakMap<LocalHarnessModelOption[], ReturnType<typeof createHarnessCatalog>>()

export function harnessOptionCatalog(options: LocalHarnessModelOption[]) {
  let catalog = catalogs.get(options)
  if (!catalog) {
    catalog = createHarnessCatalog()
    options.forEach(catalog.add)
    catalogs.set(options, catalog)
  }
  return catalog
}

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

function localHarnessModelSource(model: UnifiedModel) {
  if (model.isActive === false || model.compatibilityDisabled || model.runtime?.family === 'acp')
    return null
  if (model.provider === 'local')
    return model.config?.weworkModelKind === 'model-interface' ? 'local' : null
  return ['public', 'user', 'group'].includes(model.type) &&
    model.namespace &&
    typeof model.resourceUserId === 'number'
    ? 'cloud'
    : null
}

export function localHarnessModelOption(
  model: UnifiedModel,
  selection?: { key: string; options: ModelOptions }
): LocalHarnessModelOption | null {
  const source = localHarnessModelSource(model)
  if (!source) return null
  let label: string | undefined
  const key = localHarnessModelOptionKey(model)
  let options = selection?.key === key ? selection.options : undefined
  return {
    key,
    source,
    model,
    get label() {
      return (label ??= getModelDisplayLabel(model))
    },
    get options() {
      return (options ??= getDefaultModelOptions(model))
    },
  }
}

export function listLocalHarnessModelOptions(
  _harnessId: LocalHarnessId,
  models: UnifiedModel[],
  selectedModel: UnifiedModel | null = null,
  selectedModelOptions: ModelOptions = {}
): LocalHarnessModelOption[] {
  const options: LocalHarnessModelOption[] = []
  const selection = selectedModel
    ? { key: localHarnessModelOptionKey(selectedModel), options: selectedModelOptions }
    : undefined
  for (const model of models) {
    const option = localHarnessModelOption(model, selection)
    if (option) options.push(option)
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
