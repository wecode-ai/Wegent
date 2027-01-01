// @vitest-environment node

import { conversationRunnerModels } from '@wegent/collaboration'
import { modelFromTaskSnapshot } from '@wegent/chat-core/runtime-model-selection'
import type { ModelSelectionConfig, UnifiedModel } from '@/types/api'
import { describe, expect, test, vi } from 'vitest'
import { normalizeModelOptions } from '@/lib/model-ui'
import { projectAntigravityCatalogModel } from './antigravityCatalogModels'
import { antigravityMenuToolId, withAntigravityBilling } from './antigravityBillingPicker'
import {
  composerLaunchOptions,
  composerPermissionLimits,
  conversationExecutionTool,
  conversationExecutionToolLabel,
  conversationExecutionTools,
  conversationPickerIds,
  conversationToolSetup,
  modelForNewChatToolSwitch,
  defaultNewChatModelSelection,
  requiresNewConversationForModelSwitch,
  restoreSessionPermissions,
  restoreSessionModelSelection,
  selectedModelExecutionFields,
} from './runtimeModelSelection'

describe('runtimeModelSelection', () => {
  test('checks the launching tool even with a proxy model or a native default', () => {
    const model: UnifiedModel = { name: 'proxy', type: 'runtime', runtime: { family: 'codex' } }
    const draft = { permissionMode: 'workspace-write', commandApproval: 'ai' }
    expect(composerLaunchOptions(model, draft)).toEqual(draft)
    for (const selection of [model, null]) {
      expect(composerLaunchOptions(selection, draft, 'claude_code')).toBeUndefined()
      const full = { permissionMode: 'full-access', commandApproval: 'ai' }
      expect(composerLaunchOptions(selection, full, 'claude_code')).toEqual({
        ...full,
        commandApproval: 'manual',
      })
      const automatic = { ...full, commandApproval: 'automatic' }
      expect(composerLaunchOptions(selection, automatic, 'claude_code')).toEqual(automatic)
    }
  })

  test('resolves permission limits across a handoff before the model catalog catches up', () => {
    const model: UnifiedModel = {
      name: 'proxy',
      type: 'runtime',
      runtime: { family: 'acp' },
      config: { supportedPermissionModes: ['read-only', 'full-access'] },
    }
    expect(composerPermissionLimits(model, { bound: 'acp' }).supportedModes).toContain('read-only')
    expect(composerPermissionLimits(model, { bound: 'claude_code' }).supportedModes).toEqual([
      'full-access',
    ])
    expect(
      composerPermissionLimits(model, { bound: 'claude_code', target: 'codex' }).supportedModes
    ).toBeUndefined()
  })

  test('restores session restrictions despite conflicting saved launcher and model options', () => {
    const saved = {
      permissionMode: 'full-access',
      permission_mode: 'full-access',
      reasoning: 'high',
    }
    const selection = restoreSessionModelSelection(
      { modelName: 'example', modelType: 'runtime', options: saved },
      ':danger-full-access',
      'plan'
    )
    const plan = selection?.options
    if (!plan) throw new Error('Missing restored session options')
    const model: UnifiedModel = { name: 'example', type: 'runtime' }
    const cached = normalizeModelOptions(model, plan)
    expect(selectedModelExecutionFields(model, cached).modelOptions?.permissionMode).toBe(
      'read-only'
    )
    expect(
      selectedModelExecutionFields(model, { ...cached, permissionMode: 'workspace-write' })
        .modelOptions?.permissionMode
    ).toBe('workspace-write')
    expect(plan).toEqual({ permissionMode: 'read-only', reasoning: 'high' })
    const next = restoreSessionPermissions(plan, ':workspace', undefined)
    expect(next).toEqual({ permissionMode: 'workspace-write', reasoning: 'high' })
    expect(restoreSessionPermissions(next, undefined, undefined)).toBe(next)
    expect(saved.permissionMode).toBe('full-access')
  })

  test('restores only a selectable model from the same owner and tool after a round trip', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: values.get.bind(values),
      setItem: values.set.bind(values),
    })
    try {
      const codex: UnifiedModel = {
        name: 'default',
        type: 'runtime',
        config: { weworkModelKind: 'codex-official' },
        runtime: { family: 'openai.openai-responses' },
      }
      const chosen = { ...codex, name: 'chosen' }
      const claude: UnifiedModel = {
        name: 'claude',
        type: 'runtime',
        runtime: { family: 'claude_code' },
      }
      const tools = conversationExecutionTools([codex, chosen, claude], [])
      expect(modelForNewChatToolSwitch('a', chosen, tools.get('claude_code')!, 'codex')).toBe(
        claude
      )
      const refreshed = { ...chosen }
      // A bound Antigravity session retains both billing tools while other targets
      // still restore the exact selectable model from the new-chat preference.
      const separate = conversationExecutionTools(
        [{ ...codex, name: 'disabled', isActive: false }, codex, refreshed],
        [],
        false
      ).get('codex')!
      expect(modelForNewChatToolSwitch('a', null, separate, undefined)).toBe(refreshed)
      expect(modelForNewChatToolSwitch('b', null, separate, undefined)).toBe(codex)
      const target = conversationExecutionTools([codex, refreshed], [], true).get('codex')!
      expect(modelForNewChatToolSwitch('a', claude, target, 'claude_code')).toBe(refreshed)
      expect(modelForNewChatToolSwitch('b', claude, target, 'claude_code')).toBe(codex)
      const disabled = conversationExecutionTools(
        [codex, { ...chosen, compatibilityDisabled: true }],
        [],
        true
      ).get('codex')!
      expect(modelForNewChatToolSwitch('a', claude, disabled, 'claude_code')).toBe(codex)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('labels a bound Claude conversation before its tool inventory loads', () => {
    const sharedModel = conversationExecutionTool({
      name: 'shared-responses-model',
      type: 'public',
      provider: 'cloud',
      config: { harnessProviderLabel: 'Claude Code', protocol: 'openai-responses' },
    })
    expect(sharedModel?.id).toBe('codex')
    expect(conversationExecutionToolLabel('claude_code', undefined, sharedModel)).toBe(
      'Claude Code'
    )
  })

  test('distinguishes missing presets from incomplete inventory and managed model access', () => {
    const noSetup = { antigravity: false, presets: new Map(), claudeCode: false }
    expect(conversationToolSetup(new Map(), undefined, false)).toEqual(noSetup)
    expect(conversationToolSetup(new Map()).presets.has('acp:acp-kimi-code')).toBe(true)
    const tools = conversationExecutionTools(
      [
        {
          name: 'managed',
          type: 'runtime',
          runtime: { family: 'acp' },
          config: { providerInstanceId: 'antigravity', weworkAntigravityModel: 'managed' },
        },
      ],
      [
        {
          id: 'antigravity',
          label: 'Antigravity',
          runtime: 'acp',
          available: false,
          managed_model_available: true,
        },
        { id: 'claude_code', label: 'Claude Code', runtime: 'claude_code', available: false },
      ]
    )
    expect(tools.get('acp:antigravity')?.preferredModel?.name).toBe('managed')
    const missing = conversationToolSetup(tools)
    expect(missing).toMatchObject({ antigravity: true, claudeCode: true })
    expect(missing.presets.get('acp:acp-opencode')?.kind).toBe('opencode')
    expect(missing.presets.get('acp:acp-kimi-code')?.kind).toBe('kimi_code')
    const connected = conversationExecutionTools(
      [],
      [
        { id: 'antigravity', label: 'Antigravity', runtime: 'acp', available: true },
        { id: 'acp-opencode', label: 'OpenCode', runtime: 'acp', available: true },
        { id: 'acp-kimi-code', label: 'Kimi Code', runtime: 'acp', available: false },
        { id: 'claude_code', label: 'Claude Code', runtime: 'claude_code', available: true },
      ]
    )
    const setup = conversationToolSetup(connected)
    expect(setup).toMatchObject({ antigravity: false, claudeCode: false })
    expect(setup.presets.has('acp:acp-opencode')).toBe(false)
    expect(setup.presets.has('acp:acp-kimi-code')).toBe(true)
  })

  test('groups every Antigravity model by its stable instance without including other tools', () => {
    const antigravity = (
      name: string,
      instance: string,
      modelPickerDefault = false
    ): UnifiedModel => ({
      name,
      type: 'runtime',
      provider: 'local',
      runtime: { family: 'acp' },
      config: { providerInstanceId: instance, harnessProviderLabel: 'Agent', modelPickerDefault },
    })
    const hydrogen = antigravity('Hydrogen', 'antigravity')
    const helium = antigravity('Helium', 'antigravity', true)
    const other = antigravity('Hydrogen', 'other-agent')
    const cached = antigravity('Cached model', 'unavailable-agent', true)
    const tools = conversationExecutionTools(
      [hydrogen, helium, other, cached],
      [
        { id: 'antigravity', label: 'Antigravity', runtime: 'acp', available: true },
        { id: 'empty-agent', label: 'Agent', runtime: 'acp', available: false },
        { id: 'unavailable-agent', label: 'Agent', runtime: 'acp', available: false },
      ]
    )

    expect(tools.get('acp:antigravity')).toMatchObject({
      label: 'Antigravity',
      models: [hydrogen, helium],
      preferredModel: helium,
    })
    expect(tools.get('acp:other-agent')?.models).toEqual([other])
    expect(tools.get('acp:empty-agent')?.preferredModel).toBeNull()
    expect(tools.get('acp:unavailable-agent')).toMatchObject({
      models: [cached],
      preferredModel: null,
    })
  })

  test('uses one Antigravity billing choice for new chats and preserves bound model variants', () => {
    const sub = {
      id: 'antigravity',
      runtime: 'acp' as const,
      label: 'Antigravity',
      available: true,
    }
    const app = {
      ...sub,
      id: 'antigravity_app',
      label: 'Antigravity · App Key',
      use_for_new_chats: true,
    }
    const models = conversationRunnerModels(
      [sub, app].flatMap(instance =>
        (instance === sub ? ['high', 'low'] : ['medium', 'high', 'xhigh', 'low']).map(effort => ({
          runtime: instance.runtime,
          provider: instance.id,
          provider_instance_id: instance.id,
          account_label: instance.label,
          model_id: 'gemini-4-neon-' + effort,
          local_model_id: 'gemini-4-neon-' + effort,
          label: 'Gemini 4 Neon (' + effort + ')',
          is_default: effort === 'high',
          model_family: ['low', 'high'].includes(effort)
            ? {
                id: 'gemini-4-neon',
                label: 'Gemini 4 Neon',
                effort: { id: effort, label: effort, order: effort === 'low' ? 0 : 1 },
              }
            : undefined,
        }))
      )
    )
    expect(models).toHaveLength(2)
    const tools = conversationExecutionTools(models, [sub, app], true)
    expect([...tools.keys()]).toEqual(['acp:antigravity_app'])
    const setup = conversationToolSetup(tools)
    expect(setup.antigravity).toBe(false)
    expect(setup.presets.has('acp:acp-opencode')).toBe(true)
    const selected = tools.get('acp:antigravity_app')!
    expect(selected.label).toBe('Antigravity')
    expect(selected.preferredModel?.config?.ui).toMatchObject({
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
    })
    expect(
      selectedModelExecutionFields(selected.preferredModel, { reasoning: 'medium' })
    ).toMatchObject({
      modelId: 'acp:["antigravity_app","gemini-4-neon-medium"]',
      modelOptions: { providerInstanceId: app.id, nativeModelId: 'gemini-4-neon-medium' },
    })
    const restored = conversationExecutionTools(models, [sub, app])
    expect(restored.get('acp:antigravity')?.preferredModel?.config?.ui).toMatchObject({
      reasoningEfforts: ['low', 'high'],
    })
    expect(restored.get('acp:antigravity_app')?.preferredModel).toBe(selected.preferredModel)
    for (const [owner, target] of [
      [sub, app],
      [app, sub],
    ] as const) {
      const bound = 'acp:' + owner.id
      const original = restored.get(bound)!.preferredModel!
      const inventory = conversationExecutionTools(models, [
        sub,
        { ...app, use_for_new_chats: target === app },
      ])
      const address = {
        deviceId: 'local',
        taskId: 'example',
        runtimeHandle: { providerInstanceId: owner.id },
      }
      const controls = {
        models: restored.get(bound)!.models,
        selectedModel: original,
        selectedModelOptions: { reasoning: 'high' },
        setSelectedModelOption: vi.fn(),
        setSelectedModelAndOptions: vi.fn(),
      }
      const disconnectedOwner = conversationExecutionTools(models, [
        { ...sub, available: target === sub },
        { ...app, available: target === app, use_for_new_chats: target === app },
      ])
      const tab = antigravityMenuToolId(
        disconnectedOwner,
        bound,
        address,
        address.runtimeHandle,
        controls
      )
      expect(conversationToolSetup(disconnectedOwner, tab).antigravity).toBe(false)
      expect(disconnectedOwner.get(tab!)?.preferredModel).toBeTruthy()
      const visible = withAntigravityBilling(controls, inventory, bound, address)
      expect(visible.selectedModel?.config?.harnessProviderLabel).toBe(target.label)
      const closed = withAntigravityBilling(
        controls,
        restored,
        bound,
        address,
        address.runtimeHandle,
        models,
        false,
        target === app
      )
      expect(closed.models).toBe(controls.models)
      expect(closed.selectedModel?.config?.harnessProviderLabel).toBe(target.label)
      expect(visible.models[0].config?.ui).toMatchObject({
        familyLabel: target.label,
        reasoningEfforts: target === app ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'high'],
      })
      expect(selectedModelExecutionFields(visible.selectedModel, { reasoning: 'high' })).toEqual(
        selectedModelExecutionFields(original, { reasoning: 'high' })
      )
      expect(
        withAntigravityBilling(controls, inventory, bound, address, {
          origin: { type: 'board_task' },
          cloudProjectId: 'project',
        })
      ).toBe(controls)
      if (target === app) {
        visible.setSelectedModelOption('reasoning', 'medium')
        const [variant, options] = controls.setSelectedModelAndOptions.mock.calls[0]
        expect(selectedModelExecutionFields(variant, options)).toMatchObject({
          modelId: 'acp:["antigravity","gemini-4-neon-medium"]',
          modelOptions: { providerInstanceId: sub.id, nativeModelId: 'gemini-4-neon-medium' },
        })
        const picked = { ...controls, selectedModel: variant, selectedModelOptions: options }
        const back = conversationExecutionTools(models, [sub, { ...app, use_for_new_chats: false }])
        expect(withAntigravityBilling(picked, back, bound, address).selectedModel).toBeNull()
        expect(
          withAntigravityBilling(picked, inventory, bound, address).selectedModel?.modelId
        ).toBe('gemini-4-neon-medium')
      } else {
        const missing = withAntigravityBilling(
          { ...controls, selectedModelOptions: { reasoning: 'medium' } },
          inventory,
          bound,
          address
        )
        expect(missing.selectedModel).toBeNull()
        expect(missing.models).toHaveLength(1)
      }
    }
    const subscription = conversationExecutionTools(
      models,
      [sub, { ...app, use_for_new_chats: false }],
      true
    )
    expect([...subscription.keys()]).toEqual(['acp:antigravity'])
    expect(subscription.get('acp:antigravity')?.models).toEqual([models[0]])
    const missing = conversationExecutionTools(models, [sub, { ...app, available: false }], true)
    expect(missing.has('acp:antigravity')).toBe(false)
    expect(missing.get('acp:antigravity_app')?.preferredModel).toBeNull()
    expect(conversationToolSetup(missing)).toMatchObject({
      antigravity: true,
      antigravityAppKey: true,
    })
    const boundTools = conversationExecutionTools(models, [sub, { ...app, available: false }])
    expect(conversationToolSetup(boundTools, 'acp:antigravity_app')).toMatchObject({
      antigravity: true,
      antigravityAppKey: true,
    })
    expect(conversationToolSetup(boundTools, 'acp:antigravity').antigravity).toBe(false)
    expect(conversationExecutionTools(models, [], true).size).toBe(0)
    const managed = projectAntigravityCatalogModel({
      name: 'local-model',
      type: 'runtime',
      config: { weworkModelKind: 'model-interface', upstreamApiFormat: 'openai-chat-completions' },
    })!
    const combined = [...models, managed]
    const inventory = [{ ...sub, managed_model_available: true }, app]
    const removed = {
      modelName: 'removed',
      modelType: 'runtime' as const,
      options: {
        providerInstanceId: sub.id,
        nativeModelId: 'removed',
        weworkAntigravityModel: 'removed',
      },
    }
    const savedTools = conversationExecutionTools(combined, inventory)
    const gateway = {
      models: savedTools.get('acp:antigravity')!.models,
      selectedModel: modelFromTaskSnapshot(removed),
      selectedModelOptions: removed.options,
      setSelectedModelOption: vi.fn(),
    }
    expect(
      withAntigravityBilling(gateway, savedTools, 'acp:antigravity', {
        deviceId: 'local',
        taskId: 'gateway',
        runtimeHandle: { providerInstanceId: sub.id },
      }).models
    ).toContain(managed)
    const merged = conversationExecutionTools(combined, inventory, true)
    expect(merged.size).toBe(1)
    expect(merged.get(selected.id)?.models).toEqual([models[1], managed])
    const appOnly = conversationExecutionTools(
      combined,
      [
        { ...sub, managed_model_available: false },
        { ...app, installed: true },
      ],
      true
    )
    expect(appOnly.get(selected.id)?.models).toEqual([models[1]])
    expect(appOnly.get(selected.id)?.preferredModel).toBe(models[1])
    const managedOnly = conversationExecutionTools(
      combined,
      [inventory[0], { ...app, installed: false }],
      true
    )
    expect(managedOnly.get(selected.id)?.models).toEqual([managed])
    const picker = conversationPickerIds(merged, selected.id, managed, 'acp:antigravity', true)
    expect(picker).toMatchObject({
      modelToolId: selected.id,
      selectedToolId: selected.id,
      unavailable: false,
    })
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: values.get.bind(values),
      setItem: values.set.bind(values),
    })
    try {
      const other = conversationExecutionTools(
        [{ name: 'other', type: 'runtime', runtime: { family: 'claude_code' } }],
        [],
        true
      ).get('claude_code')!
      const away = modelForNewChatToolSwitch('a', managed, other, picker.modelToolId)
      expect(away).toBe(other.preferredModel)
      expect(modelForNewChatToolSwitch('a', away, merged.get(selected.id)!, other.id)).toBe(managed)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(selectedModelExecutionFields(managed, {}).modelOptions).toMatchObject({
      providerInstanceId: sub.id,
      weworkAntigravityModel: 'local-model',
    })
    expect(conversationExecutionTools(combined, inventory).get(selected.id)?.models).toEqual([
      models[1],
    ])
    expect(conversationExecutionTools(combined, [sub, app], true).get(selected.id)?.models).toEqual(
      [models[1]]
    )
  })

  test('merges other Antigravity families only with an exact same-instance match', () => {
    const variants = ['high', 'medium', 'low'].map((effort, order) => ({
      runtime: 'acp' as const,
      provider: 'antigravity',
      account_label: 'Antigravity',
      label: 'Example (' + effort + ')',
      model_id: 'example-pro-' + effort,
      local_model_id: 'example-pro-' + effort,
      is_default: false,
      model_family:
        effort === 'medium'
          ? undefined
          : { id: 'example-pro', label: 'Example', effort: { id: effort, label: effort, order } },
    }))
    const models = conversationRunnerModels([
      ...variants,
      { ...variants[1], provider: 'another-acp-tool' },
      { ...variants[1], model_id: 'example-pro-mid-low', local_model_id: 'example-pro-mid-low' },
    ])
    expect(models).toHaveLength(3)
    expect(
      selectedModelExecutionFields(models[0], { reasoning: 'medium' }).modelOptions?.nativeModelId
    ).toBe('example-pro-medium')
    expect(models.slice(1).map(model => model.config?.nativeModelId)).toEqual([
      'example-pro-medium',
      'example-pro-mid-low',
    ])
  })

  test('requires a new conversation when a saved ACP session moves to another instance', () => {
    const selection: ModelSelectionConfig = {
      modelName: 'shared-model',
      modelType: 'runtime',
      options: { providerInstanceId: 'antigravity' },
    }
    const model: UnifiedModel = {
      name: 'shared-model',
      type: 'runtime',
      config: { providerInstanceId: 'another-acp-tool' },
    }
    expect(requiresNewConversationForModelSwitch(null, model, selection)).toBe(true)
    expect(
      requiresNewConversationForModelSwitch(
        null,
        { ...model, config: { providerInstanceId: 'antigravity' } },
        selection
      )
    ).toBe(false)
    expect(requiresNewConversationForModelSwitch(null, model)).toBe(false)
  })

  test('keeps a saved Antigravity session on its Gateway profile', () => {
    const native: UnifiedModel = {
      name: 'antigravity-native',
      type: 'runtime',
      config: { providerInstanceId: 'antigravity' },
    }
    const managed: UnifiedModel = {
      ...native,
      name: 'antigravity-saved',
      config: { ...native.config, weworkAntigravityModel: 'saved' },
    }
    const selection: ModelSelectionConfig = {
      modelName: managed.name,
      modelType: managed.type,
      options: { providerInstanceId: 'antigravity', weworkAntigravityModel: 'saved' },
    }
    expect(requiresNewConversationForModelSwitch(native, managed)).toBe(true)
    expect(requiresNewConversationForModelSwitch(null, native, selection)).toBe(true)
    expect(requiresNewConversationForModelSwitch(null, managed, selection)).toBe(false)
  })

  test('requires a new conversation only for a known different native harness', () => {
    const codex: UnifiedModel = {
      name: 'native-codex',
      type: 'runtime',
      config: { weworkModelKind: 'codex-official' },
      runtime: { family: 'openai.openai-responses' },
    }
    const claude: UnifiedModel = {
      name: 'native-claude',
      type: 'runtime',
      runtime: { family: 'claude_code' },
    }
    const shared: UnifiedModel = { name: 'shared', type: 'public', provider: 'cloud' }

    expect(requiresNewConversationForModelSwitch(null, claude, null, null, true, 'codex')).toBe(
      true
    )
    expect(requiresNewConversationForModelSwitch(null, codex, null, null, true, 'claude')).toBe(
      true
    )
    expect(
      requiresNewConversationForModelSwitch(null, claude, null, null, true, 'claude_code')
    ).toBe(false)
    expect(requiresNewConversationForModelSwitch(null, shared, null, null, true, 'codex')).toBe(
      false
    )
    expect(requiresNewConversationForModelSwitch(null, claude, null, null, true)).toBe(false)
  })

  test.each(['openai', 'company', '~'])(
    'keeps the native conversation across providers when runtime supports thread routing (%s)',
    provider => {
      for (const target of [
        {
          name: 'official',
          type: 'runtime',
          provider: 'local',
          config: { weworkModelKind: 'codex-official' },
        },
        { name: 'cloud', type: 'public', provider: 'cloud' },
      ] as UnifiedModel[]) {
        expect(
          requiresNewConversationForModelSwitch(
            null,
            target,
            {
              modelName: 'retired-model',
              modelType: 'runtime',
              options: { runnerModelProvider: provider },
            },
            provider,
            true
          )
        ).toBe(false)
      }
    }
  )

  test('uses native thread provider metadata even when the same-name catalog entry has changed', () => {
    const replacement: UnifiedModel = {
      name: 'same-model',
      type: 'runtime',
      provider: 'local',
      config: { weworkModelKind: 'codex-provider', codexProviderId: 'company' },
    }
    expect(requiresNewConversationForModelSwitch(replacement, replacement, null, 'openai')).toBe(
      true
    )
    expect(requiresNewConversationForModelSwitch(replacement, replacement, null, 'company')).toBe(
      false
    )
  })
  test.each<{
    name: string
    source: ModelSelectionConfig
    target: 'official' | 'cloud'
    newSession: boolean
  }>([
    {
      name: 'retired official model',
      source: {
        modelName: 'gpt-5.5',
        modelType: 'runtime',
        options: { codexProviderId: 'openai' },
      },
      target: 'cloud',
      newSession: true,
    },
    {
      name: 'native runner provider metadata',
      source: {
        modelName: 'removed-model',
        modelType: 'runtime',
        options: { runnerModelProvider: 'openai', codexProviderId: 'company' },
      },
      target: 'cloud',
      newSession: true,
    },
    {
      name: 'removed custom provider continuing on the router',
      source: {
        modelName: 'removed-model',
        modelType: 'runtime',
        options: { runnerModelProvider: 'company' },
      },
      target: 'cloud',
      newSession: false,
    },
    {
      name: 'removed cloud model switching to the official provider',
      source: { modelName: 'removed-model', modelType: 'public' },
      target: 'official',
      newSession: true,
    },
    {
      name: 'retired official model continuing on the official provider',
      source: {
        modelName: 'gpt-5.5',
        modelType: 'runtime',
        options: { codexProviderId: 'openai' },
      },
      target: 'official',
      newSession: false,
    },
  ])('uses the saved provider for $name', ({ source, target, newSession }) => {
    const targetModel: UnifiedModel =
      target === 'official'
        ? {
            name: 'gpt-6.1-sol',
            type: 'runtime',
            provider: 'local',
            config: { weworkModelKind: 'codex-official' },
          }
        : { name: 'available-cloud', type: 'public', provider: 'openai' }
    expect(requiresNewConversationForModelSwitch(null, targetModel, source)).toBe(newSession)
    // A replacement with the same name cannot change the persisted session's provider.
    expect(
      requiresNewConversationForModelSwitch(
        {
          name: source.modelName,
          type: 'runtime',
          provider: 'local',
          config: { weworkModelKind: 'codex-provider', codexProviderId: 'replacement' },
        },
        targetModel,
        source
      )
    ).toBe(newSession)
  })

  test.each(['standard', 'passthrough'] as const)(
    'propagates cloud reasoning defaults and %s request mode with selected overrides',
    mode => {
      const model: UnifiedModel = {
        name: 'moonshot-kimi-k3-responses',
        type: 'public',
        namespace: 'default',
        resourceUserId: 0,
        config: {
          protocol: 'openai-responses',
          reasoning: { effort: 'high', summary: 'detailed' },
          codex_request_mode: mode,
          native_tool_search: true,
        },
      }
      const defaults = selectedModelExecutionFields(model, {}).modelOptions
      expect(defaults).toMatchObject({
        reasoning: 'high',
        summary: 'detailed',
        weworkCloudModelCodexRequestMode: mode,
        weworkCloudModelNativeToolSearch: String(mode === 'passthrough'),
        weworkCloudModelNativeNamespaceTools: String(mode === 'passthrough'),
      })
      expect(selectedModelExecutionFields(model, { reasoning: 'low' }).modelOptions).toMatchObject({
        reasoning: 'low',
        summary: 'detailed',
      })
    }
  )

  test('sends the runtime model name instead of its picker label', () => {
    const model: UnifiedModel = {
      name: 'gpt-5.6-sol',
      modelId: 'gpt-5.6-sol',
      displayName: 'GPT 5.6 Sol',
      type: 'runtime',
      provider: 'local',
      config: {
        weworkModelKind: 'codex-official',
        ui: { family: 'codex-official', modelLabel: 'GPT 5.6 Sol' },
      },
    }

    expect(selectedModelExecutionFields(model, { reasoning: 'medium' })).toMatchObject({
      modelId: 'gpt-5.6-sol',
      modelType: 'runtime',
      modelOptions: { reasoning: 'medium' },
    })
  })

  test('chooses default new chat model by Codex priority', () => {
    const officialWithoutAuth: UnifiedModel = {
      name: 'gpt-5.5',
      type: 'runtime',
      provider: 'local',
      config: {
        weworkModelKind: 'codex-official',
        codexAuthConfigured: false,
        ui: { family: 'codex-official', controls: ['speed'] },
      },
    }
    const officialWithAuth: UnifiedModel = {
      ...officialWithoutAuth,
      config: {
        ...officialWithoutAuth.config,
        codexAuthConfigured: true,
      },
    }
    const officialDefault: UnifiedModel = {
      ...officialWithAuth,
      name: 'gpt-6.1-sol',
      config: {
        ...officialWithAuth.config,
        codexIsDefault: true,
      },
    }
    const providerModel: UnifiedModel = {
      name: 'Doubao-Seed-2.0-pro-260215',
      type: 'runtime',
      provider: 'local',
      config: {
        weworkModelKind: 'codex-provider',
        codexProviderId: 'wecode-openai',
        codexProviderName: 'wecode openai',
        codexProviderType: 'provider',
        ui: { family: 'codex-provider', controls: ['speed'] },
      },
    }
    const interfaceModel: UnifiedModel = {
      name: 'local-model:ollama',
      type: 'runtime',
      provider: 'local',
      config: {
        weworkModelKind: 'model-interface',
        ui: { family: 'model-interface', controls: ['speed'] },
      },
    }
    const cloudModel: UnifiedModel = {
      name: 'cloud-gpt',
      type: 'public',
      provider: 'cloud',
      config: {
        ui: { family: 'gpt' },
      },
    }

    expect(
      defaultNewChatModelSelection([
        officialWithAuth,
        officialDefault,
        providerModel,
        interfaceModel,
        cloudModel,
      ])
    ).toMatchObject({
      modelName: 'gpt-6.1-sol',
      modelType: 'runtime',
    })
    expect(
      defaultNewChatModelSelection([officialWithoutAuth, providerModel, interfaceModel, cloudModel])
    ).toMatchObject({
      modelName: 'Doubao-Seed-2.0-pro-260215',
      modelType: 'runtime',
      options: {
        codexProviderId: 'wecode-openai',
      },
    })
    expect(
      defaultNewChatModelSelection([officialWithoutAuth, interfaceModel, cloudModel])
    ).toMatchObject({
      modelName: 'local-model:ollama',
      modelType: 'runtime',
    })
    expect(defaultNewChatModelSelection([officialWithoutAuth, cloudModel])).toMatchObject({
      modelName: 'cloud-gpt',
      modelType: 'public',
    })
  })

  test('passes complete cloud model identity as hidden execution options', () => {
    const cloudModel: UnifiedModel = {
      name: 'shared-model',
      type: 'user',
      modelId: 'gpt-5.6-luna',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'cloud',
      contextWindow: 1_048_576,
      maxOutputTokens: 96_000,
      config: {
        context_window: 128000,
        max_output_tokens: 4096,
      },
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'shared-model',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelContextWindow: '1048576',
        weworkCloudModelMaxOutputTokens: '96000',
      },
    })
  })

  test('normalizes and passes a configured cloud vision sidecar as a hidden option', () => {
    const cloudModel: UnifiedModel = {
      name: 'primary-cloud-model',
      type: 'user',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'openai',
      runtime: { family: 'openai.openai-responses' },
      config: {
        visionSidecarModel: {
          modelName: '  cloud-vision  ',
          modelType: 'user',
          namespace: '  default  ',
          resourceUserId: 42,
          apiFormat: 'openai-responses',
        },
      },
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'primary-cloud-model',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-responses',
        weworkCloudModelNativeToolSearch: 'false',
        weworkCloudModelNativeNamespaceTools: 'false',
        weworkCloudVisionSidecar:
          '{"modelName":"cloud-vision","modelType":"user","namespace":"default","resourceUserId":42,"apiFormat":"openai-responses"}',
      },
    })
  })

  test.each([
    ['deepseek-v4-flash', 'wework-deepseek-v4-flash'],
    ['deepseek-v4-pro', 'wework-deepseek-v4-pro'],
  ])('selects the %s catalog for a cloud DeepSeek Responses model', (modelId, catalogId) => {
    const cloudModel: UnifiedModel = {
      name: `${modelId}-responses`,
      type: 'public',
      modelId,
      namespace: 'default',
      resourceUserId: 0,
      provider: 'cloud',
      config: { protocol: 'openai-responses' },
    }

    expect(selectedModelExecutionFields(cloudModel, {}).modelOptions).toEqual(
      expect.objectContaining({
        weworkCloudModelCodexCatalogModelId: catalogId,
      })
    )
  })

  test('keeps an unconfigured DeepSeek Responses model text-only', () => {
    const cloudModel: UnifiedModel = {
      name: 'deepseek-v4-pro-responses',
      type: 'public',
      modelId: 'deepseek-v4-pro',
      namespace: 'default',
      resourceUserId: 0,
      provider: 'cloud',
      config: { protocol: 'openai-responses' },
    }

    expect(selectedModelExecutionFields(cloudModel, {}).modelOptions).toEqual(
      expect.not.objectContaining({
        weworkCloudVisionSidecar: expect.anything(),
      })
    )
  })

  test.each(['openai-responses', 'openai-chat-completions', 'anthropic-messages'])(
    'does not infer a catalog for an unregistered model with protocol=%s',
    protocol => {
      const cloudModel: UnifiedModel = {
        name: 'unregistered-model',
        type: 'public',
        modelId: 'different-upstream-model',
        namespace: 'default',
        resourceUserId: 0,
        provider: 'cloud',
        config: { protocol },
      }

      expect(selectedModelExecutionFields(cloudModel, {}).modelOptions).not.toHaveProperty(
        'weworkCloudModelCodexCatalogModelId'
      )
    }
  )

  test.each(['openai-chat-completions', 'anthropic-messages'])(
    'selects the DeepSeek catalog for a cloud model with protocol=%s',
    protocol => {
      const cloudModel: UnifiedModel = {
        name: 'deepseek-v4-pro',
        type: 'public',
        modelId: 'deepseek-v4-pro',
        namespace: 'default',
        resourceUserId: 0,
        provider: 'cloud',
        config: { protocol },
      }

      expect(selectedModelExecutionFields(cloudModel, {}).modelOptions).toEqual(
        expect.objectContaining({
          weworkCloudModelUpstreamApiFormat: protocol,
          weworkCloudModelCodexCatalogModelId: 'wework-deepseek-v4-pro',
        })
      )
    }
  )

  test.each([
    ['gpt-5.6-sol', null],
    ['gpt-6-astra', 'wework-gpt-6-astra'],
    ['custom-responses-model', null],
  ])('defaults to bridged tools for Responses cloud model %s', (modelId, catalogId) => {
    const cloudModel: UnifiedModel = {
      name: 'shared-gpt-model',
      modelId,
      type: 'user',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'openai',
      runtime: { family: 'openai.openai-responses' },
      config: {},
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'shared-gpt-model',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-responses',
        weworkCloudModelNativeToolSearch: 'false',
        weworkCloudModelNativeNamespaceTools: 'false',
        ...(catalogId ? { weworkCloudModelCodexCatalogModelId: catalogId } : {}),
      },
    })
  })

  test.each([
    {
      override: { native_tool_search: true },
      enabledOption: 'weworkCloudModelNativeToolSearch',
      inferredOption: 'weworkCloudModelNativeNamespaceTools',
    },
    {
      override: { nativeNamespaceTools: true },
      enabledOption: 'weworkCloudModelNativeNamespaceTools',
      inferredOption: 'weworkCloudModelNativeToolSearch',
    },
  ])(
    'honors an explicit native override for $enabledOption independently',
    ({ override, enabledOption, inferredOption }) => {
      const cloudModel: UnifiedModel = {
        name: 'gpt-5.6-sol',
        type: 'user',
        namespace: 'default',
        resourceUserId: 42,
        provider: 'openai',
        runtime: { family: 'openai.openai-responses' },
        config: override,
      }

      const modelOptions = selectedModelExecutionFields(cloudModel, {}).modelOptions

      expect(modelOptions).toHaveProperty(enabledOption, 'true')
      expect(modelOptions).toHaveProperty(inferredOption, 'false')
    }
  )

  test('does not pass catalog model id as hidden execution option', () => {
    const cloudModel: UnifiedModel = {
      name: 'shared-model',
      type: 'user',
      modelId: 'gpt-5.6-luna',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'cloud',
      config: {
        context_window: 128000,
      },
    }

    expect(
      selectedModelExecutionFields(cloudModel, {
        catalogModelId: 'wework-gpt-5.6-sol',
      })
    ).toEqual({
      modelId: 'shared-model',
      modelType: 'user',
      modelOptions: {
        catalogModelId: 'wework-gpt-5.6-sol',
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelContextWindow: '128000',
      },
    })
  })

  test('passes upstream api format for OpenAI Chat Completions cloud model', () => {
    const cloudModel: UnifiedModel = {
      name: 'shared-model',
      type: 'user',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'cloud',
      config: {
        protocol: 'openai',
        apiFormat: 'chat/completions',
      },
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'shared-model',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-chat-completions',
      },
    })
  })

  test('selects the Kimi K3 Codex catalog for a cloud responses model', () => {
    const cloudModel: UnifiedModel = {
      name: 'commercial-kimi',
      type: 'user',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'cloud',
      config: {
        protocol: 'openai-responses',
        base_url: 'https://api.moonshot.cn/v1',
        model_id: 'moonshot-kimi-k3',
      },
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'commercial-kimi',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-responses',
        weworkCloudModelNativeToolSearch: 'false',
        weworkCloudModelNativeNamespaceTools: 'false',
        weworkCloudModelCodexCatalogModelId: 'wework-kimi-k3',
      },
    })
  })

  test('selects the Kimi K3 Codex catalog for a cloud chat-completions model', () => {
    const cloudModel: UnifiedModel = {
      name: 'commercial-kimi',
      type: 'user',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'cloud',
      config: {
        protocol: 'openai',
        apiFormat: 'chat/completions',
        base_url: 'https://api.moonshot.cn/v1',
        model_id: 'moonshot-kimi-k3',
      },
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'commercial-kimi',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-chat-completions',
        weworkCloudModelCodexCatalogModelId: 'wework-kimi-k3',
      },
    })
  })

  test.each(['codex_catalog_model_id', 'codexCatalogModelId'] as const)(
    'preserves the explicit Codex catalog from %s for a Kimi K3 model',
    catalogConfigKey => {
      const cloudModel: UnifiedModel = {
        name: 'commercial-kimi',
        type: 'user',
        namespace: 'default',
        resourceUserId: 42,
        provider: 'cloud',
        config: {
          protocol: 'openai',
          apiFormat: 'chat/completions',
          model_id: 'moonshot-kimi-k3',
          [catalogConfigKey]: 'operator-selected-catalog',
        },
      }

      expect(selectedModelExecutionFields(cloudModel, {}).modelOptions).toEqual(
        expect.objectContaining({
          weworkCloudModelCodexCatalogModelId: 'operator-selected-catalog',
        })
      )
    }
  )

  test('does not select the Kimi K3 catalog for other Moonshot models', () => {
    const cloudModel: UnifiedModel = {
      name: 'commercial-kimi',
      type: 'user',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'cloud',
      config: {
        protocol: 'openai',
        apiFormat: 'chat/completions',
        base_url: 'https://api.moonshot.cn/v1',
        model_id: 'moonshotai/kimi-k2.5',
      },
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'commercial-kimi',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-chat-completions',
      },
    })
  })

  test('passes upstream api format for Anthropic Messages cloud model', () => {
    const cloudModel: UnifiedModel = {
      name: 'shared-model',
      type: 'user',
      namespace: 'default',
      resourceUserId: 42,
      provider: 'cloud',
      config: {
        protocol: 'claude',
      },
    }

    expect(selectedModelExecutionFields(cloudModel, {})).toEqual({
      modelId: 'shared-model',
      modelType: 'user',
      modelOptions: {
        collaborationMode: 'default',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'anthropic-messages',
      },
    })
  })
})
