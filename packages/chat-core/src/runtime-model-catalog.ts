import type { UnifiedModel } from './models'
import {
  type CodexOfficialModel,
  type CodexModelProviderType,
  codexOfficialModelName,
  CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME,
} from './codex-official-models'
import { normalizeModelOptionValue } from './local-runtime-model'
const OPENAI_RESPONSES_PROTOCOL = 'openai-responses'
const RESPONSES_API_FORMAT = 'responses'

export function localCodexModelSource(model: {
  providerId: string
  providerName: string
  providerType: CodexModelProviderType
  defaultReasoningEffort?: string | null
  supportedReasoningEfforts?: string[]
}) {
  // The infinity button is an explicit opt-in, never a slider stop.
  const reasoningEfforts = model.supportedReasoningEfforts?.filter(
    effort => effort !== 'persistent'
  )
  const supportsPersistentMode =
    reasoningEfforts?.length !== model.supportedReasoningEfforts?.length
  return {
    provider: 'local',
    config: {
      weworkModelKind: model.providerType === 'provider' ? 'codex-provider' : 'codex-official',
      codexProviderId: model.providerId,
      codexProviderName: model.providerName,
      codexProviderType: model.providerType,
      ui: {
        controls: ['speed'],
        family:
          model.providerType === 'provider'
            ? `codex-provider:${encodeURIComponent(model.providerId.toLowerCase())}`
            : 'codex-official',
        ...(model.providerType === 'provider' ? { familyLabel: model.providerName } : {}),
        ...(model.defaultReasoningEffort && model.defaultReasoningEffort !== 'persistent'
          ? { defaultReasoningEffort: model.defaultReasoningEffort }
          : {}),
        ...(supportsPersistentMode ? { supportsPersistentMode } : {}),
        ...(reasoningEfforts ? { reasoningEfforts } : {}),
      },
    },
  } satisfies Pick<UnifiedModel, 'provider' | 'config'>
}

export function codexPickerDisplayName(displayName: string): string {
  return displayName.replace(/(?<=\d)-(?=[A-Za-z])/g, ' ')
}

const CHATGPT_SLIDER_MODEL_GROUPS = [
  { models: ['gpt-6-luna'], efforts: ['high'] },
  { models: ['gpt-6.2-sol', 'gpt-6.1-sol'], efforts: ['low', 'medium'] },
  {
    models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'],
    efforts: ['low', 'medium', 'xhigh'],
  },
]

function chatgptSliderModelsConfig(officialModels: Map<string, CodexOfficialModel>) {
  const models = CHATGPT_SLIDER_MODEL_GROUPS.flatMap(({ models, efforts }) => {
    const modelId = models.find(id => officialModels.has(id))
    if (!modelId) return []
    const supportedEfforts = officialModels
      .get(modelId)
      ?.supportedReasoningEfforts.map(effort => normalizeModelOptionValue('reasoning', effort))
    return efforts
      .filter(effort => supportedEfforts?.includes(effort))
      .map(effort => ({ model: modelId, reasoning_effort: effort }))
  })
  return {
    defaultPreset: 'recommended',
    presets: [{ name: 'recommended', label: '推荐', description: '推荐模型集', models }],
  }
}

export function localCodexModel(
  model: CodexOfficialModel,
  codexAuthConfigured: boolean
): UnifiedModel {
  const source = localCodexModelSource(model)
  const modelLabel = codexPickerDisplayName(model.displayName)
  return {
    name: codexOfficialModelName(model),
    type: 'runtime',
    displayName: modelLabel,
    ...source,
    modelId: model.modelId,
    config: {
      protocol: OPENAI_RESPONSES_PROTOCOL,
      apiFormat: RESPONSES_API_FORMAT,
      ...source.config,
      codexAuthConfigured,
      codexOfficialModelId: model.id,
      codexIsDefault: model.isDefault,
      ui: {
        ...source.config.ui,
        modelLabel,
      },
    },
    runtime: {
      family: 'openai.openai-responses',
      provider: 'local',
    },
    isActive: true,
  }
}

export function unavailableCodexModel(message: string): UnifiedModel {
  return {
    name: CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME,
    type: 'runtime',
    displayName: 'CodeX 模型不可用',
    provider: 'local',
    modelId: null,
    config: {
      protocol: OPENAI_RESPONSES_PROTOCOL,
      apiFormat: RESPONSES_API_FORMAT,
      weworkModelKind: 'codex-official',
      codexAuthConfigured: false,
      unavailableReason: message,
      ui: {
        family: 'codex-official',
        modelLabel: 'CodeX 模型不可用',
        controls: [],
        sortOrder: 10,
      },
    },
    runtime: {
      family: 'openai.openai-responses',
      provider: 'local',
    },
    isActive: false,
    compatibilityDisabled: true,
    compatibilityDisabledReason: 'unavailable',
  }
}

export function codexRuntimeModels(
  codexOfficialModels: CodexOfficialModel[] = [],
  codexOfficialError: string | null = null,
  codexAuthConfigured = false
): UnifiedModel[] {
  if (
    codexAuthConfigured &&
    !codexOfficialError &&
    codexOfficialModels.some(model => model.providerType === 'official')
  ) {
    const officialCatalogModels = new Map<string, CodexOfficialModel>()
    const runtimeModels = codexOfficialModels.map(model => {
      if (model.providerType === 'official') officialCatalogModels.set(model.modelId, model)
      return localCodexModel(model, true)
    })
    const defaultModel = runtimeModels.find(model => model.config?.codexIsDefault === true)
    if (defaultModel) {
      const defaultUi =
        defaultModel.config?.ui &&
        typeof defaultModel.config.ui === 'object' &&
        !Array.isArray(defaultModel.config.ui)
          ? (defaultModel.config.ui as Record<string, unknown>)
          : {}
      defaultModel.config = {
        ...defaultModel.config,
        ui: {
          ...defaultUi,
          defaultModel: true,
          sliderModelsConfig: chatgptSliderModelsConfig(officialCatalogModels),
        },
      }
    }
    return runtimeModels
  }

  const providerModels = codexOfficialModels
    .filter(model => model.providerType === 'provider')
    .map(model => localCodexModel(model, codexAuthConfigured))
  if (!codexAuthConfigured) return providerModels

  return [
    unavailableCodexModel(codexOfficialError || 'Codex model list returned no available models'),
    ...providerModels,
  ]
}
