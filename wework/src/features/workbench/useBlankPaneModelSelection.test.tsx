import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import type {
  ModelSelectionConfig,
  RuntimeProjectRef,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
  UnifiedModel,
  User,
} from '@/types/api'
import { getBlankPaneModelScopeKey, useBlankPaneModelSelection } from './useBlankPaneModelSelection'
import { useRuntimeTaskModelSelection } from './useRuntimeTaskModelSelection'
import { useWorkbenchModels } from './useWorkbenchModels'
import { getModelSelectionScopeKey } from './workbenchProviderHelpers'

const modelAlpha: UnifiedModel = {
  name: 'gpt-5.6-luna',
  displayName: 'GPT-5.6 Luna',
  type: 'runtime',
  provider: 'local',
  config: {
    ui: {
      family: 'codex-provider',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
  },
}

const modelBeta: UnifiedModel = {
  name: 'gpt-5.5',
  displayName: 'GPT-5.5',
  type: 'public',
  provider: 'cloud',
  config: {
    ui: {
      family: 'codex-provider',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
  },
}

const activeTaskAddress: RuntimeTaskAddress = {
  deviceId: 'device-1',
  taskId: 'task-left',
}

const activeTaskSummary: RuntimeTaskSummary = {
  taskId: 'task-left',
  workspacePath: '/workspace/left',
  runtime: 'codex',
  title: 'Left existing task',
  status: 'COMPLETED',
  modelSelection: {
    modelName: modelAlpha.name,
    modelType: modelAlpha.type,
    options: { reasoning: 'low', collaborationMode: 'default' },
  },
}

function createUser(newChatSelection?: ModelSelectionConfig | null): User {
  return {
    id: 7,
    user_name: 'tester',
    preferences: newChatSelection ? { wework_new_chat_model_selection: newChatSelection } : {},
  } as User
}

describe('useBlankPaneModelSelection', () => {
  it('derives non-runtime model scope keys even when given empty or runtime scopes', () => {
    expect(getBlankPaneModelScopeKey(7, 'blank:1', null)).toBe('user:7:new-task:standalone:1')
    expect(getBlankPaneModelScopeKey(7, 'blank:2', 42)).toBe('user:7:new-task:project:42:2')
    expect(getBlankPaneModelScopeKey(7, 'runtime:device-1:task-left', null)).toBe(
      'user:7:new-task:standalone:0'
    )
    expect(getBlankPaneModelScopeKey(7, '', 42)).toBe('user:7:new-task:project:42:0')
  })

  it('isolates blank pane model and option changes from the active runtime task and preserves them on focus', async () => {
    const api = {
      listModels: vi.fn().mockResolvedValue({ data: [modelAlpha, modelBeta] }),
    }
    const onSelectionChange = vi.fn()
    const currentUser = createUser({
      modelName: modelAlpha.name,
      modelType: modelAlpha.type,
      options: { reasoning: 'medium' },
    })

    const { result, rerender } = renderHook(
      ({
        activeTask,
        standaloneChatKey,
      }: {
        activeTask: RuntimeTaskAddress | null
        standaloneChatKey: number
      }) => {
        const activeModelSelectionScopeKey = getModelSelectionScopeKey({
          userId: currentUser.id,
          currentProjectId: null,
          currentRuntimeTask: activeTask,
          standaloneChatKey,
        })
        const modelStore = useWorkbenchModels({
          api,
          locked: false,
          scopeKey: activeModelSelectionScopeKey,
          persistSelection: !activeTask,
          selectionConfig: activeTask
            ? activeTaskSummary.modelSelection
            : currentUser.preferences?.wework_new_chat_model_selection,
          fallbackWhenConfiguredModelUnavailable: !activeTask,
          onSelectionChange,
        })
        const taskSelection = useRuntimeTaskModelSelection({
          userId: currentUser.id,
          resolveTask: address =>
            address.taskId === activeTaskSummary.taskId ? activeTaskSummary : null,
          modelStore,
        })
        const blankSelection = useBlankPaneModelSelection({
          userId: currentUser.id,
          currentUser,
          runtimeWork: null,
          isBootstrapping: false,
          activeBlankModelSelectionScopeKey: activeTask ? null : activeModelSelectionScopeKey,
          modelStore,
        })
        return { modelStore, taskSelection, blankSelection }
      },
      {
        initialProps: {
          activeTask: activeTaskAddress as RuntimeTaskAddress | null,
          standaloneChatKey: 1,
        },
      }
    )

    await waitFor(() => expect(result.current.modelStore.isCatalogReady).toBe(true))
    await waitFor(() => expect(result.current.modelStore.selectedModel?.name).toBe(modelAlpha.name))

    // Left task starts with modelAlpha + reasoning=low; right blank pane starts from new-chat preference.
    expect(
      result.current.taskSelection.resolveRuntimeTaskModelSelection(activeTaskAddress)
    ).toMatchObject({
      selectedModel: modelAlpha,
      selectedModelOptions: { reasoning: 'low', collaborationMode: 'default' },
    })
    expect(
      result.current.blankSelection.resolveBlankPaneModelSelection('blank:1', null)
    ).toMatchObject({
      selectionReady: true,
      selectedModel: modelAlpha,
      selectedModelOptions: { reasoning: 'medium' },
    })

    // Mutate model and parameters in the inactive right blank pane while left task remains active.
    act(() => {
      result.current.blankSelection.setBlankPaneSelectedModel('blank:1', modelBeta, null)
      result.current.blankSelection.setBlankPaneSelectedModelOption(
        'blank:1',
        'reasoning',
        'high',
        null
      )
      result.current.blankSelection.setBlankPaneSelectedModelOption(
        'blank:1',
        'collaborationMode',
        'plan',
        null
      )
    })

    // Left task's scope and effective selection must be completely untouched.
    expect(
      result.current.taskSelection.resolveRuntimeTaskModelSelection(activeTaskAddress)
    ).toMatchObject({
      selectedModel: modelAlpha,
      selectedModelOptions: { reasoning: 'low', collaborationMode: 'default' },
    })
    expect(result.current.modelStore.selectedModel).toBe(modelAlpha)
    expect(result.current.modelStore.selectedModelOptions).toMatchObject({
      reasoning: 'low',
      collaborationMode: 'default',
    })
    expect(onSelectionChange).not.toHaveBeenCalled()

    // Right blank pane reflects its own chosen model and options; a second blank pane stays independent.
    expect(
      result.current.blankSelection.resolveBlankPaneModelSelection('blank:1', null)
    ).toMatchObject({
      selectionReady: true,
      selectedModel: modelBeta,
      selectedModelOptions: { reasoning: 'high', collaborationMode: 'plan' },
    })
    expect(
      result.current.blankSelection.resolveBlankPaneModelSelection('blank:2', null)
    ).toMatchObject({
      selectionReady: true,
      selectedModel: modelAlpha,
      selectedModelOptions: { reasoning: 'medium' },
    })

    // Focusing blank:1 preserves its chosen model/options and readiness without restoring the old preference.
    rerender({ activeTask: null, standaloneChatKey: 1 })
    await act(async () => {
      await Promise.resolve()
    })
    expect(
      result.current.blankSelection.resolveBlankPaneModelSelection('blank:1', null)
    ).toMatchObject({
      selectionReady: true,
      selectedModel: modelBeta,
      selectedModelOptions: { reasoning: 'high', collaborationMode: 'plan' },
    })
  })

  it('restores a saved project model as fixed in a second blank pane without changing user preferences', async () => {
    const api = {
      listModels: vi.fn().mockResolvedValue({ data: [modelAlpha, modelBeta] }),
    }
    const onSelectionChange = vi.fn()
    const currentUser = createUser({
      modelName: modelAlpha.name,
      modelType: modelAlpha.type,
      options: { reasoning: 'low' },
    })
    const project = {
      key: 'local-project:alpha',
      source: 'local_project' as const,
      name: 'Project Alpha',
      aiSettings: {
        modelSelection: {
          modelName: modelBeta.name,
          modelType: modelBeta.type,
          options: { reasoning: 'high' },
        },
      },
    } as unknown as RuntimeProjectRef
    const projectId = runtimeProjectUiId(project)
    const runtimeWork = {
      chats: [],
      projects: [
        {
          project,
          deviceWorkspaces: [],
        },
      ],
    } as unknown as RuntimeWorkListResponse

    const activeScope = getModelSelectionScopeKey({
      userId: currentUser.id,
      currentProjectId: projectId,
      currentRuntimeTask: null,
      standaloneChatKey: 1,
    })

    const { result } = renderHook(() => {
      const modelStore = useWorkbenchModels({
        api,
        locked: false,
        scopeKey: activeScope,
        persistSelection: false,
        selectionConfig: {
          modelName: modelBeta.name,
          modelType: modelBeta.type,
          options: { reasoning: 'high' },
        },
        onSelectionChange,
      })
      const blankSelection = useBlankPaneModelSelection({
        userId: currentUser.id,
        currentUser,
        runtimeWork,
        isBootstrapping: false,
        activeBlankModelSelectionScopeKey: activeScope,
        modelStore,
      })
      return { modelStore, blankSelection }
    })

    await waitFor(() => expect(result.current.modelStore.isCatalogReady).toBe(true))
    expect(
      result.current.blankSelection.resolveBlankPaneModelSelection('blank:2', projectId)
    ).toMatchObject({
      selectedModel: modelBeta,
      selectedModelOptions: { reasoning: 'high', modelSelection: 'model' },
    })

    act(() => {
      result.current.blankSelection.setBlankPaneSelectedModelAndOptions(
        'blank:2',
        modelAlpha,
        { reasoning: 'medium' },
        projectId
      )
    })

    expect(
      result.current.blankSelection.resolveBlankPaneModelSelection('blank:2', projectId)
    ).toMatchObject({
      selectedModel: modelAlpha,
      selectedModelOptions: { reasoning: 'medium' },
    })
    expect(onSelectionChange).not.toHaveBeenCalled()
  })
})
