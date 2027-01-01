import { CloudTodoModal } from '@/features/todo/CloudTodoModal'
import type { UnifiedModel } from '@/types/api'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const isMobileMock = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: isMobileMock,
}))

const configuredKeybindingMock = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useConfiguredKeybinding', () => ({
  useConfiguredKeybinding: configuredKeybindingMock,
}))

const navigateToMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/navigation', () => ({
  navigateTo: navigateToMock,
}))

const embeddedBrowserOcclusionMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/embedded-browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/embedded-browser')>()),
  setEmbeddedBrowserOcclusion: embeddedBrowserOcclusionMock,
}))

const modelExecutionMock = vi.hoisted(() => ({
  supportsResponsesApi: vi.fn().mockReturnValue(false),
}))
vi.mock('@/features/cloud-connection/modelExecution', () => modelExecutionMock)

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
}))

import { taskTarget } from '@/components/layout/parallelTaskTargets'
import { useWorkbenchParallelModels } from '@/components/layout/useWorkbenchParallelModels'
import { useWorkbenchModels } from '@/features/workbench/useWorkbenchModels'
import {
  conversationExecutionTools,
  conversationToolSetup,
} from '@/features/workbench/runtimeModelSelection'
import { conversationRunnerModels } from '@wegent/collaboration'
import { getDesktopModelSelectorCollisionPadding } from '@wegent/collaboration/controls/model-selector-layout'
import { ModelSelector } from './ModelSelector'
import { ComposerAvailabilityContext, createComposerAvailability } from './composerAvailability'

const SHELL_LEFT = 800
const WINDOW_INNER_WIDTH = 1200
const WINDOW_INNER_HEIGHT = 900

function createShellElement(options?: { hidden?: boolean; left?: number }): HTMLDivElement {
  const shell = document.createElement('div')
  shell.id = 'right-workspace-panel-shell'
  shell.setAttribute('data-testid', 'right-workspace-panel-shell')
  if (options?.hidden) {
    shell.setAttribute('aria-hidden', 'true')
  } else {
    shell.setAttribute('aria-hidden', 'false')
  }
  const shellLeft = options?.left ?? SHELL_LEFT
  shell.getBoundingClientRect = () =>
    ({
      top: 0,
      left: options?.hidden ? WINDOW_INNER_WIDTH : shellLeft,
      right: WINDOW_INNER_WIDTH,
      bottom: WINDOW_INNER_HEIGHT,
      width: options?.hidden ? 0 : WINDOW_INNER_WIDTH - shellLeft,
      height: WINDOW_INNER_HEIGHT,
      x: options?.hidden ? WINDOW_INNER_WIDTH : shellLeft,
      y: 0,
      toJSON: () => {},
    }) as DOMRect
  document.body.appendChild(shell)
  return shell
}

function setButtonRect(button: HTMLElement, right = 850) {
  const left = right - 240
  button.getBoundingClientRect = () =>
    ({
      top: 500,
      left,
      right,
      bottom: 540,
      width: 240,
      height: 40,
      x: left,
      y: 500,
      toJSON: () => {},
    }) as DOMRect
}

const SAMPLE_MODEL: UnifiedModel = {
  name: 'gpt-5.5',
  modelId: 'gpt-5.5',
  displayName: 'GPT 5.5',
  type: 'runtime',
  provider: 'local',
  config: {
    codexProviderId: 'openai',
    weworkModelKind: 'codex-official',
    ui: { family: 'codex-official', controls: ['speed'] },
  },
}

const SECOND_FAMILY_MODEL: UnifiedModel = {
  name: 'claude-sonnet',
  modelId: 'claude-sonnet',
  displayName: 'Claude Sonnet',
  type: 'runtime',
  provider: 'cloud',
  config: {
    ui: { family: 'claude' },
  },
}

const CUSTOM_MODEL: UnifiedModel = {
  name: 'custom-model',
  modelId: 'custom-model',
  displayName: 'Custom Model',
  type: 'runtime',
  provider: 'local',
  config: {
    ui: { family: 'custom' },
  },
}

describe('ModelSelector desktop layout', () => {
  const originalInnerWidth = window.innerWidth
  const originalInnerHeight = window.innerHeight

  beforeEach(() => {
    isMobileMock.mockReturnValue(false)
    configuredKeybindingMock.mockReturnValue(null)
    navigateToMock.mockReset()
    embeddedBrowserOcclusionMock.mockClear()
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: WINDOW_INNER_WIDTH,
    })
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: WINDOW_INNER_HEIGHT,
    })
  })

  afterEach(() => {
    cleanup()
    document.querySelectorAll('#right-workspace-panel-shell').forEach(shell => shell.remove())
    vi.restoreAllMocks()
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: originalInnerWidth,
    })
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: originalInnerHeight,
    })
  })

  test('a saved but unavailable model can return to inheritance with an empty catalog', () => {
    const onSelectModel = vi.fn()
    render(
      <ModelSelector
        models={[]}
        selectedModel={null}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={onSelectModel}
        field={{
          value: 'removed',
          getValue: model => model.name,
          placeholder: 'Removed (unavailable)',
          defaultOption: { value: '', label: 'Inherit' },
        }}
      />
    )
    const trigger = screen.getByTestId('model-selector-button')
    expect(trigger).toHaveTextContent('Removed (unavailable)')
    fireEvent.click(trigger)
    const inherit = screen.getByTestId('model-option-inherit')
    expect(inherit).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(inherit)
    expect(onSelectModel).toHaveBeenCalledWith(null)
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
  })

  test('Escape closes the model menu before its containing conversation dialog', () => {
    const onClose = vi.fn()
    render(
      <CloudTodoModal title="Project conversation" onClose={onClose}>
        <ModelSelector
          models={[SAMPLE_MODEL]}
          selectedModel={SAMPLE_MODEL}
          selectedModelOptions={{}}
          onSelectModel={vi.fn()}
          onSelectModelOption={vi.fn()}
        />
      </CloudTodoModal>
    )
    fireEvent.click(screen.getByTestId('model-selector-button'))
    expect(screen.getByTestId('model-selector-menu')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Project conversation' })).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  test('exposes the current model name when the picker label is truncated', async () => {
    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />
    )
    const button = screen.getByTestId('model-selector-button')
    expect(button).toHaveAccessibleName(/GPT 5\.5/)
    fireEvent.pointerOver(button, { pointerType: 'mouse' })
    expect(await screen.findByTestId('model-selector-tooltip')).toHaveTextContent('GPT 5.5 High')
    expect(button).toHaveAccessibleDescription('Model selector, GPT 5.5 High')
  })

  test('blocks a stale parallel choice after a catalog refresh until the user removes it', async () => {
    const primary: UnifiedModel = {
      ...SAMPLE_MODEL,
      runtime: { family: 'codex', provider: 'codex' },
    }
    const secondary = { ...primary, name: 'gpt-secondary', modelId: 'gpt-secondary' }
    const submit = vi.fn().mockResolvedValue(true)
    const { result, rerender } = renderHook(
      (models: UnifiedModel[]) =>
        useWorkbenchParallelModels({
          enabled: true,
          tools: conversationExecutionTools(models, [], true),
          scopeKey: 'draft',
          ownershipKey: 'catalog-refresh',
          selectedToolId: 'codex',
          chooseTool: vi.fn(),
          setError: vi.fn(),
          projectChat: { selectedModel: primary, selectedModelOptions: {} },
          submit,
        }),
      { initialProps: [primary, secondary] }
    )
    const target = taskTarget(result.current.tasks!.tools.get('codex')!, secondary)
    act(() => result.current.tasks!.onEnter())
    act(() => result.current.tasks!.setItem(1, target))
    expect(result.current.selectionError).toBeUndefined()
    rerender([primary])
    expect(result.current.tasks!.items[1]).toEqual(target)
    expect(result.current.tasks!.models[1]).toBeUndefined()
    expect(result.current.selectionError).toBeTruthy()
    expect(await result.current.submit('draft')).toBe(false)
    expect(submit).not.toHaveBeenCalled()
    act(() => result.current.tasks!.remove(1))
    expect(result.current.selectionError).toBeUndefined()
    expect(await result.current.submit('draft')).toBe(true)
  })

  test('a replacement tool picker waits for a new open request in the same draft', () => {
    const availability = createComposerAvailability()
    const picker = (tool: string, disabled = false) => (
      <ComposerAvailabilityContext.Provider value={availability}>
        <ModelSelector
          key={tool}
          models={[SAMPLE_MODEL]}
          selectedModel={SAMPLE_MODEL}
          selectedModelOptions={{}}
          onSelectModel={vi.fn()}
          onSelectModelOption={vi.fn()}
          disabled={disabled}
        />
      </ComposerAvailabilityContext.Provider>
    )
    const { rerender } = render(picker('one', true))
    expect(availability.models.read()).toBeNull()
    rerender(picker('one'))
    act(() => availability.models.read()?.())
    expect(screen.getByTestId('model-selector-menu')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    rerender(picker('two'))
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
    act(() => availability.models.read()?.())
    expect(screen.getByTestId('model-selector-menu')).toBeInTheDocument()
  })

  test('shows tool selection guidance separately from a genuinely empty model catalog', () => {
    const props = {
      models: [],
      selectedModel: null,
      selectedModelOptions: {},
      onSelectModel: vi.fn(),
      onSelectModelOption: vi.fn(),
    }
    const { rerender } = render(
      <ModelSelector {...props} disabled emptyTriggerLabel="Choose an execution tool first" />
    )
    const button = screen.getByTestId('model-selector-button')
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent('Choose an execution tool first')
    fireEvent.click(button)
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()

    rerender(<ModelSelector {...props} disabled={false} />)
    expect(button).toBeEnabled()
    expect(button).toHaveTextContent('No models available')
  })

  test('positions the menu to the left of the right workspace panel shell', async () => {
    createShellElement()

    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />
    )

    const button = screen.getByTestId('model-selector-button')
    setButtonRect(button)
    fireEvent.click(button)

    const menu = await waitFor(() => screen.getByTestId('model-selector-menu'))
    const wrapper = menu.parentElement
    expect(wrapper).not.toBeNull()
    const left = parseInt(wrapper!.style.left, 10)
    expect(left).toBeLessThanOrEqual(SHELL_LEFT - 16)
  })

  test('keeps a menu opened inside the right workspace panel over the panel', async () => {
    const shell = createShellElement()

    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />,
      { container: shell }
    )

    const button = screen.getByTestId('model-selector-button')
    setButtonRect(button, WINDOW_INNER_WIDTH - 20)
    fireEvent.click(button)

    const menu = await waitFor(() => screen.getByTestId('model-selector-menu'))
    const wrapper = menu.parentElement
    expect(wrapper).not.toBeNull()
    const left = parseInt(wrapper!.style.left, 10)
    expect(left).toBeGreaterThanOrEqual(SHELL_LEFT)
  })

  test('routes grouped Claude Code choices back to the original harness option or native default', async () => {
    createShellElement({ hidden: true })
    const onModelChange = vi.fn()
    const cloud = {
      key: 'cloud',
      model: SECOND_FAMILY_MODEL,
      label: 'Claude',
      source: 'cloud' as const,
      options: {},
    }
    const local = {
      key: 'local',
      model: CUSTOM_MODEL,
      label: 'Custom',
      source: 'local' as const,
      options: {},
    }
    const tools = conversationExecutionTools(
      [],
      [{ id: 'claude_code', label: 'Claude Code', runtime: 'claude_code', available: true }]
    )
    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        workbenchPicker={{
          toolMenu: {
            toolIndex: tools,
            conversationTools: [...tools.values()],
            nativeFallbackRuntimes: new Set(['claude_code']),
            selectedToolId: 'claude_code',
            conversationToolLabel: 'Claude Code',
            onConversationToolChange: vi.fn(),
          },
          harness: {
            harnessId: 'claude_code',
            models: [local, cloud],
            selectedModel: local,
            onModelChange,
          },
        }}
      />
    )
    const open = () => fireEvent.click(screen.getByTestId('workbench-harness-model-selector'))
    open()
    const option = await screen.findByTestId('workbench-harness-model-option-claude_code-1')
    expect(screen.getByTestId('model-source-cloud')).toContainElement(option)
    expect(option).toHaveTextContent('云端')
    fireEvent.click(option)
    expect(onModelChange).toHaveBeenCalledWith(cloud)
    expect(screen.queryByTestId('model-selector-menu')).toBeNull()
    open()
    fireEvent.click(await screen.findByTestId('workbench-harness-model-option-claude_code-native'))
    expect(onModelChange).toHaveBeenLastCalledWith(null)
  })

  test('opens the workbench model list before reasoning and allows returning to it', async () => {
    createShellElement({ hidden: true })
    const changeEffort = vi.fn()
    const tools = conversationExecutionTools([SAMPLE_MODEL], [], true)
    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={changeEffort}
        workbenchPicker={{
          toolMenu: {
            toolIndex: tools,
            conversationTools: [...tools.values()],
            selectedToolId: 'codex',
            onConversationToolChange: vi.fn(),
          },
        }}
      />
    )
    fireEvent.click(screen.getByTestId('model-selector-button'))
    const option = 'model-option-' + SAMPLE_MODEL.name
    const model = await screen.findByTestId(option)
    expect(screen.queryByTestId('model-control-reasoning-slider')).toBeNull()
    fireEvent.click(model)
    expect(await screen.findByTestId('model-control-reasoning-slider')).toBeVisible()
    expect(screen.queryByTestId(option)).toBeNull()
    expect(screen.queryByTestId('workbench-tool-add')).toBeNull()
    fireEvent.click(screen.getByTestId('model-control-reasoning-xhigh'))
    expect(changeEffort).toHaveBeenCalledWith('reasoning', 'xhigh')
    fireEvent.click(screen.getByTestId('model-advanced-toggle'))
    expect(await screen.findByTestId(option)).toBeVisible()
  })

  test('shows the selected model source in the compact slider panel', async () => {
    createShellElement({ hidden: true })

    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />
    )

    fireEvent.click(screen.getByTestId('model-selector-button'))
    expect(await screen.findByTestId('model-simple-source')).toHaveTextContent('本机 ChatGPT 账户')
    const switchingMenu = screen.getByTestId('model-selector-menu')
    expect(switchingMenu.querySelector('[data-model-picker-view]')).toHaveAttribute(
      'data-model-picker-switchable',
      'true'
    )
    fireEvent.click(await screen.findByTestId('model-advanced-toggle'))

    expect(await screen.findByTestId(`model-option-${SAMPLE_MODEL.name}`)).toHaveAttribute(
      'data-model-provider-id',
      'openai'
    )
    expect(screen.queryByTestId('model-selector-family-submenu')).not.toBeInTheDocument()
    expect(screen.queryByTestId('model-family-codex-official')).not.toBeInTheDocument()
  })

  test('opens model options directly when the selected model has no configurable slider', async () => {
    createShellElement({ hidden: true })

    render(
      <ModelSelector
        models={[SECOND_FAMILY_MODEL]}
        selectedModel={SECOND_FAMILY_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />
    )

    fireEvent.click(screen.getByTestId('model-selector-button'))

    expect(
      await screen.findByTestId(`model-option-${SECOND_FAMILY_MODEL.name}`)
    ).toBeInTheDocument()
    expect(screen.queryByTestId('model-simple-header')).not.toBeInTheDocument()
    const listOnlyMenu = screen.getByTestId('model-selector-menu')
    expect(listOnlyMenu.querySelector('[data-model-picker-view]')).toHaveAttribute(
      'data-model-picker-switchable',
      'false'
    )
  })

  test('a native CLI does not hide local model setup or make the unconfigured tool runnable', async () => {
    createShellElement({ hidden: true })
    const choose = vi.fn()
    const picker = (local: boolean, installed: boolean, models: UnifiedModel[] = []) => {
      const tools = conversationExecutionTools(
        models,
        [
          {
            id: 'antigravity',
            label: 'Antigravity',
            runtime: 'acp',
            available: false,
            managed_model_available: installed,
          },
          { id: 'codex', label: 'Codex', runtime: 'codex', available: installed },
          { id: 'claude_code', label: 'Claude Code', runtime: 'claude_code', available: true },
        ],
        true
      )
      return (
        <ModelSelector
          models={models}
          selectedModel={null}
          selectedModelOptions={{}}
          disabled={false}
          onSelectModel={choose}
          workbenchPicker={{
            toolMenu: {
              toolIndex: tools,
              conversationTools: [...tools.values()],
              setup: local ? conversationToolSetup(tools) : undefined,
              requiresSelection: true,
              nativeFallbackRuntimes: new Set(['claude_code']),
              onConversationToolChange: choose,
            },
          }}
        />
      )
    }
    const { rerender } = render(picker(true, true))
    const open = () => fireEvent.click(screen.getByTestId('model-selector-button'))
    const setupId = 'workbench-harness-setup-codex'
    const configure = 'workbench-tool-configure-acp:antigravity'
    open()
    fireEvent.click(await screen.findByTestId(configure))
    expect(navigateToMock).toHaveBeenCalledWith('/settings/harnesses')
    expect(choose).not.toHaveBeenCalled()
    open()
    expect(await screen.findByTestId('workbench-harness-option-claude_code')).toBeEnabled()
    expect(screen.getByTestId('model-selector-empty-state')).toBeVisible()
    expect(screen.queryByTestId('workbench-harness-option-codex')).toBeNull()
    fireEvent.click(screen.getByTestId(setupId))
    expect(navigateToMock).toHaveBeenCalledWith('/settings/personal/models')
    expect(screen.queryByTestId('model-selector-menu')).toBeNull()
    open()
    fireEvent.click(await screen.findByTestId('workbench-tool-add'))
    expect(screen.getByTestId('workbench-tool-model-settings')).toHaveTextContent('Codex')
    fireEvent.click(screen.getByTestId('workbench-tool-setup-back'))
    rerender(picker(false, true))
    expect(screen.queryByTestId(setupId)).toBeNull()
    expect(screen.queryByTestId(configure)).toBeNull()
    rerender(picker(true, false))
    expect(screen.queryByTestId(configure)).toBeNull()
    expect(screen.queryByTestId(setupId)).toBeNull()
    for (const id of [setupId, 'workbench-harness-setup-antigravity']) {
      fireEvent.click(await screen.findByTestId('workbench-tool-add'))
      navigateToMock.mockClear()
      fireEvent.click(screen.getByTestId(id))
      expect(navigateToMock).toHaveBeenCalledWith('/settings/harnesses')
      expect(screen.queryByTestId('model-selector-menu')).toBeNull()
      open()
    }
    await screen.findByTestId('workbench-tool-add')
    rerender(
      picker(true, true, [
        { ...SAMPLE_MODEL, runtime: { family: 'openai.openai-responses', provider: 'local' } },
      ])
    )
    expect(screen.queryByTestId(setupId)).toBeNull()
    expect(screen.getByTestId('workbench-harness-option-codex')).toBeEnabled()
    expect(choose).not.toHaveBeenCalled()
  })

  test('opens setup destinations from the empty model menu', async () => {
    createShellElement({ hidden: true })

    render(
      <ModelSelector
        models={[]}
        selectedModel={null}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />
    )

    fireEvent.click(screen.getByTestId('model-selector-button'))
    expect(await screen.findByTestId('model-selector-empty-state')).toHaveTextContent(
      'Add a custom model, or sign in to Wegent to sync cloud models.'
    )

    fireEvent.click(screen.getByTestId('model-selector-add-custom-model'))
    expect(navigateToMock).toHaveBeenCalledWith('/settings/personal/models')
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('model-selector-button'))
    fireEvent.click(await screen.findByTestId('model-selector-login-cloud'))
    expect(navigateToMock).toHaveBeenCalledWith('/settings/connections')
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
  })

  test.each([
    ['antigravity', 'Antigravity'],
    ['antigravity_app', 'Antigravity · App Key'],
  ])(
    'shows the source on demand and keeps the reasoning slider for %s',
    async (provider, label) => {
      createShellElement({ hidden: true })
      const models = conversationRunnerModels(
        ['low', 'medium', 'high', 'xhigh'].map((effort, order) => ({
          runtime: 'acp',
          provider,
          provider_instance_id: provider,
          account_label: label,
          model_id: `hydrogen-${effort}`,
          local_model_id: `hydrogen-${effort}`,
          label: `Hydrogen (${effort})`,
          is_default: effort === 'high',
          model_family: {
            id: 'hydrogen',
            label: 'Hydrogen',
            effort: { id: effort, label: effort, order },
          },
        }))
      )
      const changeEffort = vi.fn()
      const selector = (hasConversationContext: boolean) => (
        <ModelSelector
          hasConversationContext={hasConversationContext}
          models={models}
          selectedModel={models[0]}
          selectedModelOptions={{}}
          disabled={false}
          onSelectModel={vi.fn()}
          onSelectModelOption={changeEffort}
        />
      )
      const { rerender } = render(selector(false))
      const trigger = screen.getByTestId('model-selector-button')
      const fullLabel = `${label} · Hydrogen High`
      expect(trigger).toHaveTextContent(fullLabel)
      rerender(selector(true))
      expect(trigger).toHaveTextContent(/^Hydrogen High$/)
      expect(trigger).toHaveAccessibleName(`Model selector, Hydrogen High, ${label}`)
      fireEvent.keyDown(document.body, { key: 'Tab' })
      fireEvent.focusIn(trigger)
      expect(screen.getByTestId('model-selector-tooltip')).toHaveTextContent(
        /^Model selector, Hydrogen High$/
      )
      fireEvent.pointerDown(trigger)
      fireEvent.click(trigger)
      expect(trigger).toHaveTextContent(fullLabel)
      expect(await screen.findByTestId('model-simple-source')).toHaveTextContent(label)
      expect(await screen.findByTestId('model-control-reasoning-slider')).toBeVisible()
      fireEvent.click(screen.getByTestId('model-control-reasoning-xhigh'))
      expect(changeEffort).toHaveBeenCalledWith('reasoning', 'xhigh')
      fireEvent.click(screen.getByTestId('model-advanced-toggle'))
      expect(screen.getByTestId('model-source-native-harnesses')).toHaveTextContent('Hydrogen')
      const options = screen.getAllByTestId(/^model-option-/)
      expect(options).toHaveLength(1)
      expect(options[0]).toHaveTextContent(/4 (?:档推理强度|reasoning levels)/)
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(trigger).toHaveTextContent(/^Hydrogen High$/)
      rerender(selector(false))
      expect(trigger).toHaveTextContent(fullLabel)
    }
  )

  test('shows models from every family in the second-level menu', async () => {
    createShellElement({ hidden: true })
    const nativeHarnessModel: UnifiedModel = {
      name: 'antigravity-native-model',
      displayName: 'Native model',
      type: 'runtime',
      provider: 'local',
      runtime: { family: 'acp' },
      config: {
        providerInstanceId: 'antigravity',
        ui: { family: 'harness-provider:antigravity', familyLabel: 'Antigravity' },
      },
    }

    render(
      <ModelSelector
        models={[SAMPLE_MODEL, SECOND_FAMILY_MODEL, CUSTOM_MODEL, nativeHarnessModel]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />
    )

    fireEvent.click(screen.getByTestId('model-selector-button'))
    fireEvent.click(await screen.findByTestId('model-advanced-toggle'))

    const menu = await screen.findByTestId('model-selector-menu')
    expect(menu).toHaveTextContent('本机 ChatGPT 账户')
    expect(menu).toHaveTextContent('云端模型')
    expect(menu).toHaveTextContent('自定义模型')
    expect(menu).toHaveTextContent('Claude')
    const localSource = screen.getByTestId('model-source-local-chatgpt')
    const cloudSource = screen.getByTestId('model-source-cloud')
    const customSource = screen.getByTestId('model-source-custom')
    const nativeSource = screen.getByTestId('model-source-native-harnesses')
    const cloudFamily = screen.getByTestId('model-group-claude')
    const customFamily = screen.getByTestId('model-group-custom')
    expect(localSource.parentElement).toBe(cloudSource.parentElement)
    expect(cloudSource).toContainElement(cloudFamily)
    expect(customSource).toContainElement(customFamily)
    const nativeOption = screen.getByTestId('model-option-antigravity-native-model')
    expect(nativeSource).toContainElement(nativeOption)
    expect(nativeSource).toHaveTextContent('Antigravity')
    expect(customSource).not.toContainElement(nativeOption)
    expect(localSource).not.toContainElement(cloudFamily)
    expect(localSource.compareDocumentPosition(cloudSource)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(cloudSource.compareDocumentPosition(customSource)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByTestId(`model-option-${SECOND_FAMILY_MODEL.name}`)).toBeInTheDocument()
    expect(screen.getByTestId(`model-option-${SAMPLE_MODEL.name}`)).toBeInTheDocument()
    expect(screen.getByTestId(`model-option-${CUSTOM_MODEL.name}`)).toBeInTheDocument()
  })

  test('closes the picker when model selection is deferred to a confirmation dialog', async () => {
    createShellElement({ hidden: true })
    const onSelectModel = vi.fn().mockReturnValue(false)
    const onOpenChange = vi.fn()

    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={onSelectModel}
        onSelectModelOption={vi.fn()}
        onOpenChange={onOpenChange}
      />
    )

    fireEvent.click(screen.getByTestId('model-selector-button'))
    fireEvent.click(await screen.findByTestId('model-advanced-toggle'))
    const target = await screen.findByTestId(`model-option-${SAMPLE_MODEL.name}`)
    expect(target).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(target)

    expect(onSelectModel).toHaveBeenCalledExactlyOnceWith(SAMPLE_MODEL)
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
    await waitFor(() => expect(onOpenChange).toHaveBeenLastCalledWith(false, 'selection'))
    expect(embeddedBrowserOcclusionMock).toHaveBeenLastCalledWith('model-selector-flyout', false)
  })

  test('refreshes on each opening and keeps the menu and selection after a failed refresh', async () => {
    const addedModel = { ...SAMPLE_MODEL, name: 'new-cloud-model', displayName: 'New cloud model' }
    const api = {
      listModels: vi
        .fn()
        .mockResolvedValueOnce({ data: [SAMPLE_MODEL] })
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({ data: [SAMPLE_MODEL, addedModel] }),
    }
    function ComposerModelMenu() {
      const selection = useWorkbenchModels({
        api,
        locked: false,
        selectionConfig: { modelName: SAMPLE_MODEL.name, modelType: SAMPLE_MODEL.type },
      })
      return (
        <ModelSelector
          models={selection.models}
          selectedModel={selection.selectedModel}
          selectedModelOptions={selection.selectedModelOptions}
          disabled={false}
          onSelectModel={selection.setSelectedModel}
          onSelectModelOption={selection.setSelectedModelOption}
          onOpenChange={open => {
            if (open) selection.refreshModels()
          }}
        />
      )
    }
    render(<ComposerModelMenu />)
    await waitFor(() =>
      expect(screen.getByTestId('model-selector-button')).toHaveTextContent('GPT 5.5')
    )
    fireEvent.click(screen.getByTestId('model-selector-button'))
    await waitFor(() => expect(api.listModels).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('model-selector-menu')).toBeInTheDocument()
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('GPT 5.5')
    fireEvent.click(screen.getByTestId('model-selector-button'))
    expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('model-selector-button'))
    const modelListButton = await screen.findByTestId('model-advanced-toggle')
    expect(modelListButton).toHaveAccessibleName(/Model list/i)
    fireEvent.click(modelListButton)
    expect(await screen.findByTestId('model-option-new-cloud-model')).toBeInTheDocument()
    expect(api.listModels).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('GPT 5.5')
  })

  test('uses the full viewport for Codex flyouts over a narrow browser split', async () => {
    createShellElement({ left: 430 })

    expect(getDesktopModelSelectorCollisionPadding()).toEqual({
      top: 64,
      right: 16,
      bottom: 16,
      left: 16,
    })

    render(
      <ModelSelector
        models={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL}
        selectedModelOptions={{}}
        disabled={false}
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
      />
    )

    fireEvent.click(screen.getByTestId('model-selector-button'))
    fireEvent.click(await screen.findByTestId('model-advanced-toggle'))

    const menu = await screen.findByTestId('model-selector-menu')
    expect(menu.parentElement).toHaveAttribute('data-embedded-browser-occlusion')
    expect(embeddedBrowserOcclusionMock).toHaveBeenLastCalledWith('model-selector-flyout', true)

    fireEvent.click(screen.getByTestId('model-selector-button'))
    expect(embeddedBrowserOcclusionMock).toHaveBeenLastCalledWith('model-selector-flyout', false)
  })
})
