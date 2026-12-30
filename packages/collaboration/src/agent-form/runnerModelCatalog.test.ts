import { describe, expect, it } from 'vitest'
import { localCodexModelSource } from '@wegent/chat-core/runtime-model-catalog'
import type { UnifiedModel } from '@wegent/chat-core/models'
import { runnerModelKey, type RunnerModel } from './runnerRouting'
import {
  conversationRunnerModels,
  runnerModelCatalog,
  runnerModelDisplayName,
} from './runnerModelCatalog'
import { findModelForSelection } from '@wegent/chat-core/runtime-model-selection'
import {
  defaultNewChatModel,
  inferRuntimeName,
  selectedModelExecutionFields,
} from '../controls/runtimeModelSelection'
import { modelMessages } from '../controls/modelMessages'
import {
  getSelectedModelDisplayLabel,
  getControlsForModel,
  getDefaultModelOptions,
  groupModelsByFamily,
  isModelPickerDefault,
  isSameModelSelection,
  modelSelectionKey,
} from '../controls/model-ui'

const native: RunnerModel = {
  runtime: 'codex',
  provider: 'openai',
  model_id: 'gpt-sol',
  label: 'GPT Sol',
  local_model_id: 'gpt-sol',
  account_label: 'ChatGPT',
  is_default: true,
}

describe('runner model picker catalog', () => {
  it('shows a qualifying ACP instance label only once in the selected model', () => {
    const [model] = conversationRunnerModels([
      {
        ...native,
        runtime: 'acp',
        provider: 'acp-opencode',
        provider_instance_id: 'acp-opencode',
        account_label: 'OpenCode',
        label: 'OpenCode/Example Model',
      },
    ])

    expect(model.displayName).toBe('Example Model')
    expect(getSelectedModelDisplayLabel(model, {})).toBe('OpenCode · Example Model')
    expect(selectedModelExecutionFields(model, {}).modelOptions?.providerInstanceId).toBe(
      'acp-opencode'
    )
  })

  it('uses the shared reasoning control and preserves every native Antigravity model ID', () => {
    const ids = ['low', 'medium', 'high', 'xhigh']
    const nativeModels: RunnerModel[] = ids.map((effort, order) => ({
      ...native,
      runtime: 'acp',
      provider: 'antigravity',
      provider_instance_id: 'antigravity',
      account_label: 'Antigravity',
      model_id: `hydrogen-${effort}`,
      local_model_id: `hydrogen-${effort}`,
      label: `Hydrogen (${effort})`,
      is_default: effort === 'high',
      provider_model_aliases: effort === 'high' ? ['hydrogen'] : undefined,
      model_family: { id: 'hydrogen', label: 'Hydrogen', effort: { id: effort, label: effort, order } },
    }))
    const catalog = conversationRunnerModels(nativeModels)
    expect(catalog).toHaveLength(1)
    const [model] = catalog
    expect(model.displayName).toBe('Hydrogen')
    const reasoning = getControlsForModel(model).find(control => control.id === 'reasoning')
    expect(reasoning?.defaultValue).toBe('high')
    expect(reasoning?.options.map(option => option.value)).toEqual(ids)
    for (const effort of ids) {
      const fields = selectedModelExecutionFields(model, { reasoning: effort })
      const restored = findModelForSelection(catalog, {
        modelName: fields.modelId!,
        modelType: fields.modelType!,
        options: fields.modelOptions!,
      })
      expect(fields.modelOptions?.nativeModelId).toBe(`hydrogen-${effort}`)
      expect(isSameModelSelection(restored, model)).toBe(true)
      expect(selectedModelExecutionFields(restored, {}).modelOptions?.nativeModelId).toBe(
        `hydrogen-${effort}`
      )
    }
    const legacy = findModelForSelection(catalog, {
      modelName: 'acp:["antigravity","hydrogen"]',
      modelType: 'runtime',
      options: { providerInstanceId: 'antigravity', nativeModelId: 'hydrogen' },
    })
    expect(selectedModelExecutionFields(legacy, getDefaultModelOptions(legacy)).modelOptions)
      .toMatchObject({ nativeModelId: 'hydrogen' })
    expect(runnerModelCatalog(nativeModels, []).map(entry => entry.identity.model_id))
      .toEqual(nativeModels.map(entry => entry.model_id))
  })

  it('localizes a known ACP effort while preserving provider labels without a shared translation', () => {
    const family = {
      id: 'hydrogen',
      label: 'Hydrogen',
      effort: { id: 'low', label: 'Low', order: 0 },
    }
    const model: RunnerModel = {
      ...native,
      runtime: 'acp',
      provider: 'antigravity',
      account_label: 'Antigravity',
      model_id: 'hydrogen-low',
      label: 'Hydrogen (Low)',
      model_family: family,
    }
    const translate = (key: string, fallback: string) =>
      modelMessages['zh-CN'][key] ?? fallback

    expect(runnerModelDisplayName(model, translate)).toBe('Hydrogen 轻度')
    expect(runnerModelDisplayName(model)).toBe('Hydrogen (Low)')
    expect(runnerModelDisplayName({ ...model, model_family: undefined }, translate)).toBe(
      'Hydrogen (Low)'
    )
    expect(
      runnerModelDisplayName(
        {
          ...model,
          label: 'Hydrogen (Balanced Plus)',
          model_family: {
            ...family,
            effort: { id: 'balanced-plus', label: 'Balanced Plus', order: 1 },
          },
        },
        translate
      )
    ).toBe('Hydrogen (Balanced Plus)')
  })

  it.each(['openai', 'custom'])('preserves the shared Codex speed control for %s', provider => {
    const [entry] = runnerModelCatalog([{ ...native, provider }], [], 'codex')

    expect(getControlsForModel(entry.model).find(control => control.id === 'speed')).toMatchObject({
      defaultValue: 'standard',
      options: [
        expect.objectContaining({ value: 'standard' }),
        expect.objectContaining({ value: 'fast' }),
      ],
    })
    expect(getDefaultModelOptions(entry.model).speed).toBe('standard')
  })

  it('uses native reasoning metadata for default labels and explicit selections', () => {
    const [entry] = runnerModelCatalog(
      [
        {
          ...native,
          default_reasoning_effort: 'low',
          supported_reasoning_efforts: ['low', 'high'],
        },
      ],
      [],
      'codex'
    )
    expect(getDefaultModelOptions(entry.model)).toMatchObject({
      reasoning: 'low',
    })
    expect(getSelectedModelDisplayLabel(entry.model)).toBe('GPT Sol Low')
    expect(getSelectedModelDisplayLabel(entry.model, { reasoning: 'high' })).toBe('GPT Sol High')
    expect(entry.model.config?.ui).toMatchObject({
      reasoningEfforts: ['low', 'high'],
    })
    expect(entry.identity).toEqual({
      runtime: 'codex',
      provider: 'openai',
      model_id: 'gpt-sol',
    })
  })

  it('uses the unchanged common catalog for network labels and ordering', () => {
    const catalog: UnifiedModel[] = ['公网', '内网', '海外'].map(region => ({
      name: `kimi-k3(${region})`,
      type: 'public',
      namespace: 'default',
      resourceUserId: 0,
      displayName: `${region}:Kimi-K3`,
      modelId: 'kimi-k3',
      provider: 'openai',
      config: { protocol: 'openai-responses' },
    }))
    const entries = runnerModelCatalog([], catalog, 'codex')
    const models = entries.map(entry => entry.model)

    models.forEach((model, index) => {
      expect(model).toBe(catalog[index])
      expect(model.config?.ui).toBeUndefined()
      expect(getSelectedModelDisplayLabel(model)).toBe(getSelectedModelDisplayLabel(catalog[index]))
    })
    expect(
      groupModelsByFamily(models)
        .find(group => group.config.id === 'kimi')
        ?.models.map(model => model.displayName)
    ).toEqual(['内网:Kimi-K3', '公网:Kimi-K3', '海外:Kimi-K3'])
  })

  it.each([
    { name: 'kimi-k3(内网)', displayName: 'Kimi-K3', region: 'intranet' },
    { name: 'kimi-k3', displayName: 'Kimi-K3', region: null },
    { name: 'kimi-k3(公网)', displayName: '公网:Kimi-K3', region: 'intranet' },
  ])('does not rewrite network metadata or the catalog name: $name', example => {
    const catalogModel: UnifiedModel = {
      name: example.name,
      displayName: example.displayName,
      type: 'public',
      namespace: 'default',
      resourceUserId: 0,
      modelId: 'kimi-k3',
      config: {
        protocol: 'openai-responses',
        ...(example.name.includes('公网') ? { ui: { region: example.region } } : {}),
      },
    }
    const originalConfig = structuredClone(catalogModel.config)
    const entry = runnerModelCatalog([], [catalogModel], 'codex')[0]
    expect(entry.model).toBe(catalogModel)
    expect(getSelectedModelDisplayLabel(entry.model)).toBe(
      getSelectedModelDisplayLabel(catalogModel)
    )
    expect(catalogModel.config).toEqual(originalConfig)
  })

  it.each(['openai', 'custom'])(
    'adapts native %s metadata once without replacing the model name',
    provider => {
      const model = { ...native, provider }
      const [entry] = runnerModelCatalog([model], [], 'codex')
      expect(entry.model).toMatchObject({
        ...localCodexModelSource({
          providerId: provider,
          providerName: 'ChatGPT',
          providerType: provider === 'openai' ? 'official' : 'provider',
        }),
        name: model.model_id,
      })
      expect(entry.identity).toEqual({
        runtime: model.runtime,
        provider,
        model_id: model.model_id,
      })
      expect(entry.isDefault).toBe(true)
    }
  )

  it('preserves cloud metadata and keeps same-name models from different owners distinct', () => {
    const catalog: UnifiedModel[] = [1, 2].map(resourceUserId => ({
      name: 'sol',
      type: 'user',
      namespace: 'default',
      resourceUserId,
      modelId: 'gpt-sol',
      provider: 'openai',
      config: {
        protocol: 'openai-responses',
        ui: { reasoningEfforts: ['low', 'high'] },
      },
    }))
    const entries = runnerModelCatalog([native], catalog, 'codex')
    expect(entries).toHaveLength(3)
    entries.slice(1).forEach((entry, index) => {
      const model = catalog[index]
      expect(entry.model).toBe(model)
      expect(entry.identity).toEqual({
        runtime: 'codex',
        provider: 'openai',
        model_id: 'gpt-sol',
        source: 'cloud',
        cloud_model: {
          name: model.name,
          type: 'user',
          namespace: model.namespace!,
          resource_user_id: model.resourceUserId!,
        },
      })
    })
    expect(entries[1].model.name).toBe(entries[2].model.name)
    expect(modelSelectionKey(entries[1].model)).not.toBe(modelSelectionKey(entries[2].model))
    expect(runnerModelKey(entries[1].identity)).not.toBe(runnerModelKey(entries[2].identity))
    expect(isSameModelSelection(entries[0].model, entries[1].model)).toBe(false)
  })

  it('keeps matching native model IDs on different ACP instances routable', () => {
    const entries = runnerModelCatalog(
      ['antigravity', 'local-agent'].map((instance, index) => ({
        ...native,
        runtime: 'acp',
        provider: instance,
        provider_instance_id: instance,
        is_default: index === 0,
      })),
      []
    )
    expect(entries.map(entry => entry.model.config?.nativeModelId)).toEqual([
      native.model_id,
      native.model_id,
    ])
    expect(entries.map(entry => isModelPickerDefault(entry.model))).toEqual([true, false])
    expect(entries.map(entry => entry.identity.provider)).toEqual([
      'antigravity',
      'local-agent',
    ])
    expect(modelSelectionKey(entries[0].model)).not.toBe(modelSelectionKey(entries[1].model))
    expect(runnerModelKey(entries[0].identity)).not.toBe(runnerModelKey(entries[1].identity))
  })

  it('restores same-name runners on the same account across repeated switches', () => {
    const models = conversationRunnerModels([native, { ...native, runtime: 'claude_code' }])
    const [codex, claude] = models
    expect(isSameModelSelection(codex, claude)).toBe(false)
    let options = { permissionMode: 'read-only' } as Record<string, string>
    for (const model of [codex, claude, codex, claude]) {
      const fields = selectedModelExecutionFields(model, options)
      options = fields.modelOptions!
      expect(options.permissionMode).toBe('read-only')
      expect(options.runnerModelRuntime).toBe(model.runtime?.family)
      expect(options.runnerModelProvider).toBe(model === claude ? native.provider : undefined)
      const selection = { modelName: fields.modelId!, modelType: fields.modelType, options }
      expect(findModelForSelection(model === claude ? models : [claude, codex], selection)).toBe(model)
    }
  })

  it.each(['codex', 'claude_code'] as const)(
    'keeps same-name %s native accounts distinct',
    runtime => {
      const entries = runnerModelCatalog(
        [
          { ...native, runtime },
          { ...native, runtime, provider: 'custom', account_label: 'Custom' },
        ],
        [],
        runtime
      )
      expect(entries[0].model.name).toBe(entries[1].model.name)
      expect(isSameModelSelection(entries[0].model, entries[1].model)).toBe(false)
      expect(modelSelectionKey(entries[0].model)).not.toBe(modelSelectionKey(entries[1].model))
    }
  )

  it('filters native runtimes and unavailable cloud resources without copying configurations into identities', () => {
    const cloud: UnifiedModel = {
      name: 'cloud-model',
      type: 'public',
      namespace: 'default',
      resourceUserId: 0,
      config: {
        protocol: 'openai-responses',
        api_key: 'must-not-be-persisted',
      },
    }
    const entries = runnerModelCatalog(
      [native, { ...native, runtime: 'claude_code' }],
      [
        cloud,
        { ...cloud, isActive: false },
        { ...cloud, compatibilityDisabled: true },
        { ...cloud, namespace: undefined },
        { ...cloud, resourceUserId: undefined },
        { ...cloud, config: {} },
        { ...cloud, type: 'runtime' },
      ],
      'claude_code'
    )
    expect(entries).toHaveLength(2)
    expect(entries[1].model).toBe(cloud)
    expect(entries.map(entry => entry.identity.runtime)).toEqual(['claude_code', 'claude_code'])
    expect(JSON.stringify(entries.map(entry => entry.identity))).not.toContain(
      'must-not-be-persisted'
    )
  })

  it('classifies remote Codex provider and official models under codex runtime and clears stale runnerModelProvider on switch', () => {
    const models = conversationRunnerModels([
      {
        ...native,
        provider: 'wework-e2e',
        account_label: 'Wework E2E',
        model_id: 'gpt-5.6-luna',
        label: 'GPT 5.6 Luna',
      },
      {
        ...native,
        provider: 'openai',
        account_label: 'ChatGPT',
        model_id: 'gpt-6.1-sol',
        label: 'GPT-6.1-Sol',
        is_default: true,
      },
      {
        ...native,
        provider: 'custom-local',
        account_label: 'Custom Local',
        model_id: 'local-model:qwen',
        label: 'Qwen-3-Local',
        is_default: false,
      },
    ])

    expect(models.map(inferRuntimeName)).toEqual(['codex', 'codex', 'codex'])
    expect(defaultNewChatModel(models)?.name).toBe('gpt-6.1-sol')
    expect(models[1].displayName).toBe('GPT-6.1 Sol')
    expect((models[1].config?.ui as { modelLabel?: string } | undefined)?.modelLabel).toBe(
      'GPT-6.1 Sol'
    )
    expect(models[2].displayName).toBe('Qwen-3-Local')

    const localFields = selectedModelExecutionFields(models[2], {})
    expect(localFields.modelOptions?.runnerModelProvider).toBe('custom-local')

    // Ordinary continuation of a saved runtime model without config.runnerModelProvider preserves it.
    const continuedSnapshotFields = selectedModelExecutionFields(
      {
        name: 'local-model:qwen',
        displayName: 'Qwen-3-Local',
        type: 'runtime',
        provider: 'local',
        config: {},
      },
      { runnerModelProvider: 'local-qwen' }
    )
    expect(continuedSnapshotFields.modelOptions?.runnerModelProvider).toBe('local-qwen')

    // Continuing a Codex model whose saved runnerModelProvider matches its codexProviderId preserves it.
    const matchingProviderFields = selectedModelExecutionFields(models[0], {
      runnerModelProvider: 'wework-e2e',
    })
    expect(matchingProviderFields.modelOptions?.runnerModelProvider).toBe('wework-e2e')

    const switchedFields = selectedModelExecutionFields(models[0], localFields.modelOptions ?? {})
    expect(switchedFields.modelOptions?.runnerModelProvider).toBeUndefined()

    const cloudFields = selectedModelExecutionFields(
      { name: 'cloud-model', displayName: 'Cloud', type: 'public', provider: 'openai' },
      localFields.modelOptions ?? {}
    )
    expect(cloudFields.modelOptions?.runnerModelProvider).toBeUndefined()
  })
})
