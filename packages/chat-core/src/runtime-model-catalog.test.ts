import { describe, expect, test } from 'vitest'
import type { CodexOfficialModel } from './codex-official-models'
import { codexRuntimeModels, localCodexModelSource } from './runtime-model-catalog'

function officialModel(
  modelId: string,
  {
    isDefault = false,
    defaultReasoningEffort = 'medium',
  }: {
    isDefault?: boolean
    defaultReasoningEffort?: string
  } = {}
): CodexOfficialModel {
  return {
    id: modelId,
    displayName: modelId,
    modelId,
    providerId: 'openai',
    providerName: 'OpenAI',
    providerType: 'official',
    providerCurrent: true,
    description: null,
    hidden: false,
    isDefault,
    defaultReasoningEffort,
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    supportsFastMode: false,
  }
}

describe('codexRuntimeModels', () => {
  test('declares native speed controls once for both runner and desktop catalogs', () => {
    const model = officialModel('future-native-model')
    const [desktopModel] = codexRuntimeModels([model], null, true)
    const source = localCodexModelSource(model)

    expect(source.config.ui.controls).toEqual(['speed'])
    expect(desktopModel.config?.ui).toMatchObject(source.config.ui)
  })

  test('keeps Persistent separate from fixed efforts and never selects it by default', () => {
    const model = officialModel('gpt-6.3-astra')
    model.defaultReasoningEffort = 'persistent'
    model.supportedReasoningEfforts = [
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
      'persistent',
    ]
    const [runtimeModel] = codexRuntimeModels([model], null, true)

    expect(runtimeModel.config?.ui).toMatchObject({
      supportsPersistentMode: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    })
    expect(runtimeModel.config?.ui).not.toHaveProperty('defaultReasoningEffort')
    const [withoutSupport] = codexRuntimeModels([officialModel(model.modelId)], null, true)
    expect(withoutSupport.config?.ui).not.toMatchObject({ supportsPersistentMode: true })
  })

  test.each([
    ['gpt-6.1-sol', 'gpt-6-astra', 'xhigh'],
    ['gpt-6.2-sol', 'gpt-6.2-astra', 'xhigh'],
    ['gpt-6.2-sol', 'gpt-6.3-astra', 'extra_high'],
  ])('recommends the available %s and %s with %s', (sol, astra, highestEffort) => {
    const astraModel = officialModel(astra)
    astraModel.supportedReasoningEfforts = ['low', 'medium', 'high', highestEffort]
    const models = codexRuntimeModels(
      [
        officialModel('gpt-6-luna'),
        officialModel(sol, {
          isDefault: true,
          defaultReasoningEffort: 'medium',
        }),
        astraModel,
        ...(astra !== 'gpt-6-astra' ? [officialModel('gpt-6-astra')] : []),
        ...(astra === 'gpt-6.3-astra' ? [officialModel('gpt-6.2-astra')] : []),
      ],
      null,
      true
    )
    const defaultModel = models.find(model => model.config?.codexIsDefault === true)

    expect(defaultModel?.config?.ui).toMatchObject({
      defaultModel: true,
      sliderModelsConfig: {
        defaultPreset: 'recommended',
        presets: [
          {
            name: 'recommended',
            label: '推荐',
            description: '推荐模型集',
            models: [
              { model: 'gpt-6-luna', reasoning_effort: 'high' },
              { model: sol, reasoning_effort: 'low' },
              { model: sol, reasoning_effort: 'medium' },
              { model: astra, reasoning_effort: 'low' },
              { model: astra, reasoning_effort: 'medium' },
              { model: astra, reasoning_effort: 'xhigh' },
            ],
          },
        ],
      },
    })
  })
})
