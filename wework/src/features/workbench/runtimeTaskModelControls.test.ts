import { describe, expect, it, vi } from 'vitest'
import type { RuntimeTaskAddress, UnifiedModel } from '@/types/api'
import {
  blankPaneModelControlOverrides,
  runtimeTaskModelControlOverrides,
} from './runtimeTaskModelControls'
import type {
  BlankPaneModelSelectionControls,
  RuntimeTaskModelSelectionControls,
} from './workbenchContextTypes'

const address: RuntimeTaskAddress = { deviceId: 'device-1', taskId: 'runtime-1' }
const taskModel: UnifiedModel = {
  name: 'task-model',
  displayName: 'Task model',
  type: 'public',
  provider: 'cloud',
}
const selection: RuntimeTaskModelSelectionControls = {
  selectionResolved: true,
  selectionReady: true,
  taskSelection: { modelName: 'task-model', modelType: 'public', options: { reasoning: 'high' } },
  selectedModel: taskModel,
  activeModel: taskModel,
  selectedModelOptions: { reasoning: 'high' },
}

function source() {
  return {
    resolveRuntimeTaskModelSelection: vi.fn(() => selection),
    setRuntimeTaskSelectedModel: vi.fn(),
    setRuntimeTaskSelectedModelAndOptions: vi.fn(),
    setRuntimeTaskSelectedModelOption: vi.fn(),
  }
}

describe('runtimeTaskModelControlOverrides', () => {
  it('binds selectors and getters to the addressed conversation', () => {
    const projectChat = source()
    const overrides = runtimeTaskModelControlOverrides(projectChat, address, selection)

    expect(overrides).toMatchObject({
      selectedModel: taskModel,
      activeModel: taskModel,
      selectedModelOptions: { reasoning: 'high' },
      isModelSelectionReady: true,
    })
    expect(overrides.getSelectedModel?.()).toBe(taskModel)
    expect(overrides.getSelectedModelOptions?.()).toEqual({ reasoning: 'high' })

    const nextModel = { ...taskModel, name: 'next-model' }
    overrides.setSelectedModel(nextModel)
    overrides.setSelectedModelAndOptions(nextModel, { reasoning: 'low' })
    overrides.setSelectedModelOption('reasoning', 'medium')

    expect(projectChat.setRuntimeTaskSelectedModel).toHaveBeenCalledWith(address, nextModel)
    expect(projectChat.setRuntimeTaskSelectedModelAndOptions).toHaveBeenCalledWith(
      address,
      nextModel,
      { reasoning: 'low' }
    )
    expect(projectChat.setRuntimeTaskSelectedModelOption).toHaveBeenCalledWith(
      address,
      'reasoning',
      'medium'
    )
  })

  it('shows the bound Claude execution tool without changing the cloud model used for sending', () => {
    const controls = runtimeTaskModelControlOverrides(source(), address, selection, 'claude_code')

    expect(controls.selectedModel).toEqual({
      ...taskModel,
      config: { harnessProviderLabel: 'Claude Code' },
    })
    expect(controls.activeModel).toEqual(controls.selectedModel)
    expect(controls.getSelectedModel?.()).toBe(taskModel)
  })

  it('keeps sending disabled while the conversation selection is unresolved', () => {
    const overrides = runtimeTaskModelControlOverrides(source(), address, {
      ...selection,
      selectionResolved: false,
      selectionReady: false,
      taskSelection: null,
      selectedModel: null,
      activeModel: null,
      selectedModelOptions: {},
    })

    expect(overrides.isModelSelectionReady).toBe(false)
    expect(overrides.selectedModel).toBeNull()
  })

  it('keeps the deleted conversation model visible while sending stays disabled', () => {
    const overrides = runtimeTaskModelControlOverrides(source(), address, {
      ...selection,
      selectionReady: false,
    })

    expect(overrides.isModelSelectionReady).toBe(false)
    expect(overrides.selectedModel).toBe(taskModel)
  })
})

describe('blankPaneModelControlOverrides', () => {
  it('binds blank pane reads, getters, and writes to the pane scope without inheriting active task fields', () => {
    const blankSelection: BlankPaneModelSelectionControls = {
      selectionReady: true,
      selectedModel: taskModel,
      selectedModelOptions: { reasoning: 'low' },
    }
    const blankSource = {
      resolveBlankPaneModelSelection: vi.fn(() => blankSelection),
      setBlankPaneSelectedModel: vi.fn(),
      setBlankPaneSelectedModelAndOptions: vi.fn(),
      setBlankPaneSelectedModelOption: vi.fn(),
    }

    const overrides = blankPaneModelControlOverrides(blankSource, 'blank:2', 42, blankSelection)

    expect(overrides).toMatchObject({
      activeModel: null,
      supportsModelProviderSwitch: false,
      selectedModel: taskModel,
      selectedModelOptions: { reasoning: 'low' },
      isModelSelectionReady: true,
    })
    expect(overrides.getSelectedModel?.()).toBe(taskModel)
    expect(overrides.getSelectedModelOptions?.()).toEqual({ reasoning: 'low' })
    expect(blankSource.resolveBlankPaneModelSelection).toHaveBeenCalledWith('blank:2', 42)

    const nextModel = { ...taskModel, name: 'blank-next-model' }
    overrides.setSelectedModel(nextModel)
    overrides.setSelectedModelAndOptions?.(nextModel, { reasoning: 'high' })
    overrides.setSelectedModelOption('reasoning', 'medium')

    expect(blankSource.setBlankPaneSelectedModel).toHaveBeenCalledWith('blank:2', nextModel, 42)
    expect(blankSource.setBlankPaneSelectedModelAndOptions).toHaveBeenCalledWith(
      'blank:2',
      nextModel,
      { reasoning: 'high' },
      42
    )
    expect(blankSource.setBlankPaneSelectedModelOption).toHaveBeenCalledWith(
      'blank:2',
      'reasoning',
      'medium',
      42
    )
  })
})
