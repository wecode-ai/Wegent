// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, renderHook, waitFor } from '@testing-library/react'

import { modelApis } from '@/apis/models'
import {
  DEFAULT_MODEL_NAME,
  allBotsHavePredefinedModel,
  useModelSelection,
  unifiedToModel,
  type Model,
  type TeamWithBotDetails,
} from '@/features/tasks/hooks/useModelSelection'
import {
  getAllowedModelsFromConfig,
  getModelFromConfig,
  getModelNamespaceFromConfig,
  getModelTypeFromConfig,
} from '@/features/settings/services/bots'
import { getCompatibleProviderFromAgentType } from '@/utils/modelCompatibility'
import { getGlobalModelPreference, saveGlobalModelPreference } from '@/utils/modelPreferences'

const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

it('preserves the capability description when preparing a model for selection', () => {
  const model = unifiedToModel({
    name: 'fast-model',
    type: 'public',
    capability: 'Fast responses for everyday tasks',
  })

  expect(model.capability).toBe('Fast responses for everyday tasks')
})

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: mockTranslate,
  }),
}))

jest.mock('@/apis/models', () => ({
  modelApis: {
    getUnifiedModels: jest.fn(),
  },
}))

jest.mock('@/features/settings/services/bots', () => ({
  isPredefinedModel: jest.fn(() => false),
  getModelFromConfig: jest.fn(() => null),
  getModelNamespaceFromConfig: jest.fn(() => undefined),
  getModelTypeFromConfig: jest.fn(() => undefined),
  getAllowedModelsFromConfig: jest.fn(() => []),
}))

jest.mock('@/utils/modelCompatibility', () => ({
  getCompatibleProviderFromAgentType: jest.fn(() => null),
}))

jest.mock('@/utils/modelPreferences', () => ({
  getGlobalModelPreference: jest.fn(() => null),
  saveGlobalModelPreference: jest.fn(),
}))

const mockModel: Model = {
  name: 'claude-3-5-sonnet',
  displayName: 'Claude 3.5 Sonnet',
  provider: 'anthropic',
  modelId: 'claude-3-5-sonnet-20241022',
  type: 'public',
}

const mockAdvancedModel: Model = {
  name: 'claude-opus-4-advanced',
  displayName: 'Claude Opus 4 Advanced',
  provider: 'anthropic',
  modelId: 'claude-opus-4-advanced',
  type: 'public',
  isAdvanced: true,
}

const mockOpenAIAdvancedModel: Model = {
  name: 'gpt-5-advanced',
  displayName: 'GPT-5 Advanced',
  provider: 'openai',
  modelId: 'gpt-5-advanced',
  type: 'public',
  isAdvanced: true,
}

const mockTeam: TeamWithBotDetails = {
  id: 1,
  name: 'chat-team',
  namespace: 'default',
  displayName: 'Chat Team',
  description: '',
  icon: '',
  agent_type: 'chat',
  is_mix_team: false,
  workflow: {},
  is_active: true,
  user_id: 1,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  bots: [],
}

function mockDeferredModelLoad() {
  let resolveModels!: (value: { data: Model[] }) => void
  const promise = new Promise<{ data: Model[] }>(resolve => {
    resolveModels = resolve
  })
  ;(modelApis.getUnifiedModels as jest.Mock).mockReturnValue(promise)
  return {
    async resolve() {
      await act(async () => {
        resolveModels({ data: [mockModel] })
        await promise
      })
    },
  }
}

async function renderModelSelectionHook() {
  const modelLoad = mockDeferredModelLoad()
  const hook = renderHook(() =>
    useModelSelection({
      teamId: 1,
      taskId: null,
      selectedTeam: mockTeam,
    })
  )

  await modelLoad.resolve()

  await waitFor(() => {
    expect(hook.result.current.models).toHaveLength(1)
    expect(hook.result.current.isLoading).toBe(false)
  })

  return hook
}

function mockDeferredModelsLoad(models: Model[]) {
  let resolveModels!: (value: { data: Model[] }) => void
  const promise = new Promise<{ data: Model[] }>(resolve => {
    resolveModels = resolve
  })
  ;(modelApis.getUnifiedModels as jest.Mock).mockReturnValue(promise)
  return {
    async resolve() {
      await act(async () => {
        resolveModels({ data: models })
        await promise
      })
    },
  }
}

function mockDeferredModelFailure(error: Error) {
  let rejectModels!: (error: Error) => void
  const promise = new Promise<{ data: Model[] }>((_, reject) => {
    rejectModels = reject
  })
  ;(modelApis.getUnifiedModels as jest.Mock).mockReturnValue(promise)
  return {
    async reject() {
      await act(async () => {
        rejectModels(error)
        await promise.catch(() => undefined)
      })
    },
  }
}

describe('useModelSelection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getModelFromConfig as jest.Mock).mockReturnValue(null)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue(undefined)
    ;(getModelNamespaceFromConfig as jest.Mock).mockReturnValue(undefined)
    ;(getAllowedModelsFromConfig as jest.Mock).mockReturnValue([])
    ;(getGlobalModelPreference as jest.Mock).mockReturnValue(null)
    ;(getCompatibleProviderFromAgentType as jest.Mock).mockReturnValue(null)
  })

  it('retries model loading once after a transient network failure', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ data: [mockModel] })

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: mockTeam,
      })
    )

    await waitFor(() => {
      expect(modelApis.getUnifiedModels).toHaveBeenCalledTimes(2)
      expect(result.current.models).toEqual([expect.objectContaining(mockModel)])
    })
    expect(result.current.error).toBeNull()
  })

  it('does not retry non-network model loading failures', async () => {
    const modelLoad = mockDeferredModelFailure(new Error('Server rejected'))

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.reject()

    expect(result.current.error).toBe('common:models.errors.load_models_failed')
    expect(result.current.isLoading).toBe(false)
    expect(modelApis.getUnifiedModels).toHaveBeenCalledTimes(1)
  })

  it('selects concrete models as force override without showing override text', async () => {
    const { result } = await renderModelSelectionHook()

    act(() => {
      result.current.selectModel(mockModel)
    })

    expect(result.current.forceOverride).toBe(true)
    expect(result.current.getDisplayText()).toBe('Claude 3.5 Sonnet')
  })

  it('does not force override when selecting the default model', async () => {
    const { result } = await renderModelSelectionHook()

    act(() => {
      result.current.selectModel({
        name: DEFAULT_MODEL_NAME,
        provider: '',
        modelId: '',
      })
    })

    expect(result.current.forceOverride).toBe(false)
  })

  it('keeps a fixed cloud default server-side even with an unrelated catalog model', async () => {
    const selectedTeam: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            execution_policy: { mode: 'user_select' },
            model_policy: {
              mode: 'fixed',
              model: {
                runtime: 'codex',
                source: 'cloud',
                provider: 'openai',
                model_id: 'chat',
                cloud_model: {
                  type: 'group',
                  namespace: 'team',
                  resource_user_id: 42,
                  name: 'chosen',
                },
              },
            },
          },
        },
      ],
    }
    ;(modelApis.getUnifiedModels as jest.Mock).mockResolvedValueOnce({ data: [mockModel] })
    const { result } = renderHook(() =>
      useModelSelection({ teamId: 1, taskId: null, selectedTeam })
    )
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.showDefaultOption).toBe(true)
    expect(result.current.isModelRequired).toBe(false)
    expect(result.current.selectedModel?.name).toBe(DEFAULT_MODEL_NAME)
    expect(result.current.getDisplayText()).toBe('chosen')
    const [member] = selectedTeam.bots!
    expect(
      allBotsHavePredefinedModel({
        ...selectedTeam,
        bots: [{ ...member, bot: { ...member.bot, has_legacy_model_ref: true } }],
      })
    ).toBe(false)
    expect(result.current.forceOverride).toBe(false)
  })

  it('resolves the concrete bot preset model from bot config', async () => {
    ;(getModelFromConfig as jest.Mock).mockReturnValue(mockAdvancedModel.name)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue(mockAdvancedModel.type)
    ;(getModelNamespaceFromConfig as jest.Mock).mockReturnValue(undefined)
    const teamWithBotModel: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: { bind_model: mockAdvancedModel.name },
          },
        },
      ],
    } satisfies TeamWithBotDetails

    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    let resolveModels!: (value: { data: Model[] }) => void
    const promise = new Promise<{ data: Model[] }>(resolve => {
      resolveModels = resolve
    })
    ;(modelApis.getUnifiedModels as jest.Mock).mockReturnValue(promise)

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: teamWithBotModel,
      })
    )

    await act(async () => {
      resolveModels({ data: [mockAdvancedModel] })
      await promise
    })

    await waitFor(() => {
      expect(result.current.boundDefaultModel).toEqual(mockAdvancedModel)
    })
  })

  it('selects an advanced bot preset model when restoring a new chat team', async () => {
    ;(getModelFromConfig as jest.Mock).mockReturnValue(mockAdvancedModel.name)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue(mockAdvancedModel.type)
    ;(getModelNamespaceFromConfig as jest.Mock).mockReturnValue(undefined)
    const teamWithAdvancedBotModel: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: { bind_model: mockAdvancedModel.name },
          },
        },
      ],
    } satisfies TeamWithBotDetails

    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel, mockAdvancedModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: teamWithAdvancedBotModel,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(mockAdvancedModel))
    })
    expect(result.current.forceOverride).toBe(false)
    expect(result.current.showAdvancedModels).toBe(true)
    expect(result.current.filteredModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining(mockAdvancedModel),
        expect.objectContaining(mockModel),
      ])
    )
  })

  it('restores the bot preset when the team loads after the model catalog', async () => {
    ;(getCompatibleProviderFromAgentType as jest.Mock).mockReturnValue(['openai'])
    ;(getModelFromConfig as jest.Mock).mockReturnValue(mockModel.name)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue(mockModel.type)
    const teamWithBotModel: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: {
              bind_model: mockModel.name,
              bind_model_type: mockModel.type,
            },
          },
        },
      ],
    }
    const modelLoad = mockDeferredModelsLoad([mockModel])
    const { result, rerender } = renderHook(
      ({ team }: { team: TeamWithBotDetails | null }) =>
        useModelSelection({
          teamId: team?.id ?? null,
          taskId: null,
          selectedTeam: team,
          modelCategoryType: 'video',
        }),
      { initialProps: { team: null as TeamWithBotDetails | null } }
    )

    await modelLoad.resolve()
    expect(result.current.selectedModel).toBeNull()

    rerender({ team: teamWithBotModel })

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(mockModel))
    })
    expect(result.current.forceOverride).toBe(false)
  })

  it('restores the bound video model when task-detail team reports the wrong bind_model_type', async () => {
    const seedance20: Model = {
      name: 'Seedance-2.0',
      displayName: 'Seedance 2.0',
      provider: 'seedance',
      modelId: 'doubao-seedance-2-0-260128',
      type: 'public',
      namespace: 'default',
    }
    const seedance26: Model = {
      name: 'Seedance-2.6',
      displayName: 'Seedance 2.6',
      provider: 'seedance',
      modelId: 'Doubao-Seedance-2.6-261215',
      type: 'public',
      namespace: 'default',
    }
    ;(getModelFromConfig as jest.Mock).mockReturnValue(seedance26.name)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue('user')
    const teamWithMislabelledPublicModel: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: {
              bind_model: seedance26.name,
              bind_model_type: 'user',
            },
          },
        },
      ],
    }
    const modelLoad = mockDeferredModelsLoad([seedance20, seedance26])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: teamWithMislabelledPublicModel.id,
        taskId: 100,
        selectedTeam: teamWithMislabelledPublicModel,
        modelCategoryType: 'video',
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(seedance26))
    })
  })

  it('restores the configured public model when its name collides with a user model', async () => {
    const userSeedance26: Model = {
      name: 'Seedance-2.6',
      displayName: 'Seedance 2.6',
      provider: 'seedance',
      modelId: 'user-seedance-2-6',
      type: 'user',
      namespace: 'default',
    }
    const publicSeedance26: Model = {
      name: 'Seedance-2.6',
      displayName: 'Seedance 2.6',
      provider: 'seedance',
      modelId: 'Doubao-Seedance-2.6-261215',
      type: 'public',
      namespace: 'default',
    }
    ;(getModelFromConfig as jest.Mock).mockReturnValue(publicSeedance26.name)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue('public')
    ;(getModelNamespaceFromConfig as jest.Mock).mockReturnValue('default')
    const teamBindingPublicModel: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: {
              bind_model: publicSeedance26.name,
              bind_model_type: 'public',
            },
          },
        },
      ],
    }
    // The catalog lists user models before public models for the same name.
    const modelLoad = mockDeferredModelsLoad([userSeedance26, publicSeedance26])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: teamBindingPublicModel.id,
        taskId: 100,
        taskModelId: publicSeedance26.name,
        selectedTeam: teamBindingPublicModel,
        modelCategoryType: 'video',
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(publicSeedance26))
    })
    expect(result.current.selectedModel?.type).toBe('public')
    expect(result.current.selectedModel?.modelId).toBe(publicSeedance26.modelId)
  })

  it('restores the recorded override model type instead of the bot binding on a name collision', async () => {
    const userSeedance26: Model = {
      name: 'Seedance-2.6',
      displayName: 'Seedance 2.6',
      provider: 'seedance',
      modelId: 'user-seedance-2-6',
      type: 'user',
      namespace: 'default',
    }
    const publicSeedance26: Model = {
      name: 'Seedance-2.6',
      displayName: 'Seedance 2.6',
      provider: 'seedance',
      modelId: 'Doubao-Seedance-2.6-261215',
      type: 'public',
      namespace: 'default',
    }
    ;(getModelFromConfig as jest.Mock).mockReturnValue(userSeedance26.name)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue('public')
    ;(getModelNamespaceFromConfig as jest.Mock).mockReturnValue('default')
    const teamBindingPublicModel: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: {
              bind_model: publicSeedance26.name,
              bind_model_type: 'public',
            },
          },
        },
      ],
    }
    const modelLoad = mockDeferredModelsLoad([publicSeedance26, userSeedance26])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: teamBindingPublicModel.id,
        taskId: 100,
        taskModelId: userSeedance26.name,
        taskModelType: 'user',
        selectedTeam: teamBindingPublicModel,
        modelCategoryType: 'video',
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(userSeedance26))
    })
    expect(result.current.selectedModel?.type).toBe('user')
    expect(result.current.selectedModel?.modelId).toBe(userSeedance26.modelId)
  })

  it('selects the first available image model instead of the chat default option', async () => {
    const imageModel: Model = {
      name: 'gpt-image-2',
      displayName: 'GPT Image 2',
      provider: 'openai',
      modelId: 'gpt-image-2',
      type: 'public',
    }
    const teamWithChatDefault: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: { bind_model: mockModel.name },
          },
        },
      ],
    }
    const modelLoad = mockDeferredModelsLoad([imageModel])
    const { result } = renderHook(() =>
      useModelSelection({
        teamId: teamWithChatDefault.id,
        taskId: null,
        selectedTeam: teamWithChatDefault,
        modelCategoryType: 'image',
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(imageModel))
    })
    expect(result.current.showDefaultOption).toBe(false)
    expect(result.current.isModelRequired).toBe(false)
  })

  it('filters video models using the selected team whitelist', async () => {
    const allowedVideoModel: Model = {
      name: 'seedance-2-0',
      displayName: 'Seedance 2.0',
      provider: 'volcengine',
      modelId: 'doubao-seedance-2-0-260128',
      type: 'public',
    }
    const blockedVideoModel: Model = {
      name: 'seedance-2-5',
      displayName: 'Seedance 2.5',
      provider: 'volcengine',
      modelId: 'doubao-seedance-2-5-260628',
      type: 'public',
    }
    const restrictedTeam: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: {
              bind_model: allowedVideoModel.name,
              allowed_models: [
                {
                  name: allowedVideoModel.name,
                  type: allowedVideoModel.type,
                  namespace: 'default',
                },
              ],
            },
          },
        },
      ],
    }
    ;(getAllowedModelsFromConfig as jest.Mock).mockReturnValue([
      {
        name: allowedVideoModel.name,
        type: allowedVideoModel.type,
        namespace: 'default',
      },
    ])
    const modelLoad = mockDeferredModelsLoad([allowedVideoModel, blockedVideoModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: restrictedTeam.id,
        taskId: null,
        selectedTeam: restrictedTeam,
        modelCategoryType: 'video',
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.filteredModels).toEqual([expect.objectContaining(allowedVideoModel)])
    })
    expect(result.current.filteredModels).not.toContainEqual(
      expect.objectContaining(blockedVideoModel)
    )
  })

  it('uses the configured model type when restoring an advanced bot preset model', async () => {
    const regularSharedModel: Model = {
      name: 'same-model',
      displayName: 'Same Model',
      provider: 'anthropic',
      modelId: 'same-model-regular',
      type: 'public',
      isAdvanced: false,
    }
    const advancedUserModel: Model = {
      name: 'same-model',
      displayName: 'Same Model',
      provider: 'anthropic',
      modelId: 'same-model-advanced',
      type: 'user',
      namespace: 'default',
      isAdvanced: true,
    }
    ;(getModelFromConfig as jest.Mock).mockReturnValue(advancedUserModel.name)
    ;(getModelTypeFromConfig as jest.Mock).mockReturnValue(advancedUserModel.type)
    ;(getModelNamespaceFromConfig as jest.Mock).mockReturnValue(advancedUserModel.namespace)
    const teamWithAdvancedBotModel: TeamWithBotDetails = {
      ...mockTeam,
      bots: [
        {
          bot_id: 1,
          bot_prompt: '',
          bot: {
            agent_config: {
              bind_model: advancedUserModel.name,
              bind_model_type: advancedUserModel.type,
              bind_model_namespace: advancedUserModel.namespace,
            },
          },
        },
      ],
    } satisfies TeamWithBotDetails

    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([regularSharedModel, advancedUserModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: teamWithAdvancedBotModel,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(advancedUserModel))
    })
    expect(result.current.showAdvancedModels).toBe(true)
    expect(result.current.filteredModels).toContainEqual(expect.objectContaining(advancedUserModel))
  })

  it('restores advanced model from team preference and opens advanced model mode', async () => {
    ;(getGlobalModelPreference as jest.Mock).mockReturnValue({
      modelName: mockAdvancedModel.name,
      modelType: mockAdvancedModel.type,
      forceOverride: true,
      updatedAt: Date.now(),
    })
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel, mockAdvancedModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(mockAdvancedModel))
    })
    expect(result.current.showAdvancedModels).toBe(true)
    expect(result.current.filteredModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining(mockAdvancedModel),
        expect.objectContaining(mockModel),
      ])
    )
  })

  it('keeps advanced task model selection and opens advanced model mode', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel, mockAdvancedModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 100,
        taskModelId: mockAdvancedModel.name,
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(mockAdvancedModel))
    })

    await act(async () => {})

    expect(result.current.selectedModel).toEqual(expect.objectContaining(mockAdvancedModel))
    expect(result.current.showAdvancedModels).toBe(true)
    expect(result.current.filteredModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining(mockAdvancedModel),
        expect.objectContaining(mockModel),
      ])
    )
  })

  it('restores a persisted task model that arrives after initial task rendering', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel, mockAdvancedModel])
    const { result, rerender } = renderHook(
      ({ taskModelId }: { taskModelId?: string }) =>
        useModelSelection({
          teamId: 1,
          taskId: 100,
          taskModelId,
          selectedTeam: mockTeam,
        }),
      { initialProps: { taskModelId: undefined as string | undefined } }
    )

    await modelLoad.resolve()
    expect(result.current.selectedModel).toBeNull()

    rerender({ taskModelId: mockAdvancedModel.name })

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(expect.objectContaining(mockAdvancedModel))
    })
  })

  it('keeps a persisted task model that is hidden from the model catalog', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 100,
        taskModelId: 'hidden-public-model',
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel).toEqual(
        expect.objectContaining({ name: 'hidden-public-model' })
      )
    })

    expect(result.current.selectedModel?.displayName).toBe('hidden-public-model')
    expect(result.current.isModelRequired).toBe(false)
  })

  it('restores a recorded task model when the visible catalog is empty', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 100,
        taskModelId: 'hidden-public-model',
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.selectedModel?.name).toBe('hidden-public-model')
    })
    expect(result.current.isModelRequired).toBe(false)
  })

  it('keeps a recorded task model when a refresh omits it from the catalog', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 100,
        taskModelId: 'hidden-public-model',
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.resolve()
    await waitFor(() => expect(result.current.selectedModel?.name).toBe('hidden-public-model'))
    ;(modelApis.getUnifiedModels as jest.Mock).mockResolvedValue({ data: [mockModel] })
    await act(async () => {
      await result.current.refreshModels()
    })

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.selectedModel?.name).toBe('hidden-public-model')
  })

  it('uses the refreshed group of a selected catalog model', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const groupedModel = { ...mockModel, type: 'public' as const, modelGroup: 'original' }
    const modelLoad = mockDeferredModelsLoad([groupedModel])
    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 100,
        taskModelId: mockModel.name,
        selectedTeam: mockTeam,
      })
    )
    await modelLoad.resolve()
    await waitFor(() => expect(result.current.displayModelGroup).toBe('original'))

    jest.mocked(modelApis.getUnifiedModels).mockResolvedValue({
      data: [{ ...groupedModel, modelGroup: 'updated' }],
    })
    await act(async () => {
      await result.current.refreshModels()
    })
    expect(result.current.displayModelGroup).toBe('updated')
  })

  it('keeps a typed recorded task model when a refresh hides it from the catalog', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 100,
        taskModelId: mockModel.name,
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.resolve()
    await waitFor(() =>
      expect(result.current.selectedModel).toEqual(expect.objectContaining(mockModel))
    )
    expect(result.current.selectedModel?.type).toBe('public')
    ;(modelApis.getUnifiedModels as jest.Mock).mockResolvedValue({ data: [] })
    await act(async () => {
      await result.current.refreshModels()
    })

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.selectedModel).toEqual(expect.objectContaining(mockModel))
    expect(result.current.selectedModel?.type).toBe('public')
    expect(result.current.isModelRequired).toBe(false)
  })

  it('does not save a restored placeholder as the team model preference', async () => {
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    ;(saveGlobalModelPreference as jest.Mock).mockClear()
    const modelLoad = mockDeferredModelsLoad([mockModel])

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 100,
        taskModelId: 'hidden-public-model',
        selectedTeam: mockTeam,
      })
    )

    await modelLoad.resolve()
    await waitFor(() => expect(result.current.selectedModel).not.toBeNull())
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 120))
    })
    act(() => result.current.setForceOverride(false))

    expect(saveGlobalModelPreference).not.toHaveBeenCalledWith(
      1,
      expect.objectContaining({ modelName: 'hidden-public-model' }),
      expect.anything()
    )
  })

  it('shows advanced models when every compatible model is advanced', async () => {
    ;(getCompatibleProviderFromAgentType as jest.Mock).mockReturnValue(['openai'])
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel, mockOpenAIAdvancedModel])
    const agnoTeam: TeamWithBotDetails = {
      ...mockTeam,
      agent_type: 'agno',
    }

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: agnoTeam,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.filteredModels).toEqual([
        expect.objectContaining(mockOpenAIAdvancedModel),
      ])
    })
    expect(result.current.showAdvancedModels).toBe(true)
  })

  it('filters OpenAI models out for ClaudeCode-compatible teams', async () => {
    ;(getCompatibleProviderFromAgentType as jest.Mock).mockReturnValue(['claude', 'anthropic'])
    ;(modelApis.getUnifiedModels as jest.Mock).mockReset()
    const modelLoad = mockDeferredModelsLoad([mockModel, mockOpenAIAdvancedModel])
    const claudeCodeTeam: TeamWithBotDetails = {
      ...mockTeam,
      agent_type: 'claude',
    }

    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: null,
        selectedTeam: claudeCodeTeam,
      })
    )

    await modelLoad.resolve()

    await waitFor(() => {
      expect(result.current.filteredModels).toEqual([expect.objectContaining(mockModel)])
    })
  })
})

describe('model category loading', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(modelApis.getUnifiedModels as jest.Mock).mockResolvedValue({ data: [mockModel] })
  })

  it('defers inactive categories until enabled and keeps manual refresh inactive', async () => {
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useModelSelection({
          teamId: 1,
          taskId: null,
          selectedTeam: mockTeam,
          modelCategoryType: 'video',
          enabled,
        }),
      { initialProps: { enabled: false } }
    )

    await act(async () => {
      await result.current.refreshModels()
    })
    expect(modelApis.getUnifiedModels).not.toHaveBeenCalled()
    expect(result.current.isLoading).toBe(false)

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.models).toHaveLength(1))
    expect(modelApis.getUnifiedModels).toHaveBeenCalledTimes(1)
    expect(modelApis.getUnifiedModels).toHaveBeenCalledWith(
      undefined,
      true,
      'all',
      undefined,
      'video'
    )

    rerender({ enabled: false })
    expect(modelApis.getUnifiedModels).toHaveBeenCalledTimes(1)
  })

  it('still loads models for a read-only selector', async () => {
    const { result } = renderHook(() =>
      useModelSelection({
        teamId: 1,
        taskId: 123,
        selectedTeam: mockTeam,
        disabled: true,
      })
    )
    await waitFor(() => expect(result.current.models).toHaveLength(1))
    expect(modelApis.getUnifiedModels).toHaveBeenCalledTimes(1)
  })

  it('fetches before the agent arrives, then restores the task model without fetching again', async () => {
    const { result, rerender } = renderHook(
      ({ team }: { team: typeof mockTeam | null }) =>
        useModelSelection({
          teamId: team?.id ?? null,
          selectedTeam: team,
          taskId: 123,
          taskModelId: mockModel.name,
        }),
      { initialProps: { team: null } as { team: typeof mockTeam | null } }
    )
    await waitFor(() => expect(result.current.models).toHaveLength(1))
    expect(result.current.selectedModel).toBeNull()
    rerender({ team: mockTeam })
    await waitFor(() => expect(result.current.selectedModel?.name).toBe(mockModel.name))
    expect(modelApis.getUnifiedModels).toHaveBeenCalledTimes(1)
  })
})
