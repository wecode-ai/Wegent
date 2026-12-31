import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { useWorkbenchParallelModels } from './useWorkbenchParallelModels'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { useWorkbenchModels } from '@/features/workbench/useWorkbenchModels'
import { taskTarget } from './parallelTaskTargets'
import { afterEach, expect, test, vi } from 'vitest'
import {
  conversationExecutionTools,
  conversationToolSetup,
} from '@/features/workbench/runtimeModelSelection'
import { providerExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { OPENCODE_ACP_PROVIDER_ID, resolveRuntimeProviderExtension } from '@/providers'
import type { ModelOptions, UnifiedModel } from '@/types/api'
import { WorkbenchHarnessSelector } from './WorkbenchHarnessSelector'

afterEach(() => {
  vi.restoreAllMocks()
})

function providerModel(id: string, name: string, label: string): UnifiedModel {
  return {
    name,
    type: 'runtime',
    runtime: { family: 'acp', provider: id },
    config: { providerInstanceId: id, harnessProviderLabel: label },
  }
}

test('a model search reaches an offscreen instance with a duplicate name without committing IME input', async () => {
  const tools = conversationExecutionTools(
    [
      ...Array.from({ length: 512 }, (_, i) =>
        providerModel('example-' + i, 'model-' + i, 'Example')
      ),
      ...Array.from({ length: 128 }, (_, i) =>
        providerModel('example-511', 'model-511-v' + i, 'Example')
      ),
    ],
    []
  )
  const select = vi.fn()
  const close = vi.fn()
  const picker = (id: string) => (
    <WorkbenchHarnessSelector
      mobile
      toolIndex={tools}
      conversationTools={[...tools.values()]}
      selectedToolId={providerExecutionToolId(id)}
      onConversationToolChange={select}
      closeParent={close}
    />
  )
  const { rerender } = render(picker('example-0'))
  expect(screen.queryByText('example-511')).toBeNull()
  const search = screen.getByTestId('workbench-tool-search')
  fireEvent.change(search, { target: { value: 'model-511-v127' } })
  await screen.findByText('example-511')
  fireEvent.change(search, { target: { value: 'model-511' } })
  expect(screen.getAllByText('example-511')).toHaveLength(1)
  fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 })
  expect(select).not.toHaveBeenCalled()
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(select).toHaveBeenCalledExactlyOnceWith(tools.get(providerExecutionToolId('example-511')))
  rerender(picker('example-511'))
  const back = screen.getByTestId('workbench-tool-back')
  expect(back).toHaveFocus()
  fireEvent.click(back)
  await waitFor(() => expect(screen.getByText('example-511').closest('button')).toHaveFocus())
  expect(close).not.toHaveBeenCalled()

  const active = tools.get(providerExecutionToolId('example-511'))!
  const selected = active.models[73]
  rerender(
    <ModelSelector
      models={active.models}
      selectedModel={selected}
      selectedModelOptions={{}}
      disabled={false}
      onSelectModel={vi.fn()}
      workbenchPicker={{
        toolMenu: {
          toolIndex: tools,
          conversationTools: [...tools.values()],
          selectedToolId: active.id,
          onConversationToolChange: select,
          onChooseToolModel: vi.fn(),
        },
      }}
    />
  )
  fireEvent.click(screen.getByTestId('model-selector-button'))
  const directory = await screen.findByTestId('workbench-model-directory')
  expect(screen.getByTestId('model-option-' + selected.name)).toBeInTheDocument()
  expect(directory.querySelectorAll('[role="radio"]').length).toBeLessThan(32)
  fireEvent.scroll(directory, { target: { scrollTop: 0 } })
  expect(
    screen.getByTestId('workbench-tool-model-' + providerExecutionToolId('example-0') + '-model-0')
  ).toBeEnabled()
})

test('only usable agents appear as the inventory changes, including managed access without login', () => {
  const select = vi.fn()
  const picker = (managed: boolean, selectedToolId = 'codex') => {
    const tools = conversationExecutionTools(
      [
        { name: 'gpt-5.5', type: 'runtime', runtime: { family: 'codex' } },
        {
          name: 'managed',
          type: 'runtime',
          runtime: { family: 'acp' },
          config: { providerInstanceId: 'antigravity', weworkAntigravityModel: 'managed' },
        },
      ],
      [
        { id: 'codex', label: 'Codex', runtime: 'codex', available: true },
        {
          id: 'antigravity',
          label: 'Antigravity',
          runtime: 'acp',
          available: false,
          managed_model_available: managed,
        },
        { id: 'claude_code', label: 'Claude Code', runtime: 'claude_code', available: false },
      ],
      true
    )
    return (
      <WorkbenchHarnessSelector
        toolIndex={tools}
        conversationTools={[...tools.values()]}
        setup={conversationToolSetup(tools)}
        selectedToolId={selectedToolId}
        onConversationToolChange={select}
        closeParent={vi.fn()}
      >
        <button type="button">Choose model</button>
      </WorkbenchHarnessSelector>
    )
  }
  const { rerender } = render(picker(false))
  const model = screen.getByRole('button', { name: 'Choose model' })
  for (let cycle = 0; cycle < 2; cycle++) {
    expect(screen.queryByText('Antigravity')).toBeNull()
    expect(screen.queryByText('Claude Code')).toBeNull()
    expect(screen.getByText('Codex')).toBeTruthy()
    expect(screen.getByTestId('workbench-tool-add')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Choose model' })).toBe(model)
    rerender(picker(true))
    expect(screen.getByText('Antigravity')).toBeTruthy()
    expect(screen.getByText('Codex')).toBeTruthy()
    expect(screen.queryByText('Claude Code')).toBeNull()
    expect(screen.queryByText('OpenCode')).toBeNull()
    expect(screen.queryByTestId('workbench-harness-setup-antigravity')).toBeNull()
    rerender(picker(false))
  }
  rerender(picker(false, providerExecutionToolId('antigravity')))
  expect(screen.queryByText('Antigravity')).toBeNull()
  expect(select).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Choose model' })).toBeNull()
  fireEvent.click(screen.getByText('Codex'))
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: 'codex' }))
  rerender(picker(false))
  expect(screen.getByRole('button', { name: 'Choose model' })).toBeTruthy()
})

test.each(['open', 'closed'])(
  'a delayed OpenCode catalog refresh respects the original picker being %s',
  async state => {
    const manager = resolveRuntimeProviderExtension('instanceManagement')
    vi.spyOn(manager, 'listInstances').mockResolvedValue({
      device_id: 'local',
      provider_instances: [],
    })
    vi.spyOn(manager, 'saveInstance').mockResolvedValue({
      id: OPENCODE_ACP_PROVIDER_ID,
      kind: 'opencode',
      label: 'OpenCode',
      runtime: 'acp',
      available: true,
    })
    const select = vi.fn()
    const close = vi.fn()
    const submitDraft = vi.fn()
    const other = providerModel('custom', 'same-name', 'OpenCode')
    const added = providerModel(OPENCODE_ACP_PROVIDER_ID, 'same-name', 'OpenCode')
    const picker = (models: UnifiedModel[]) => {
      const tools = conversationExecutionTools(models, [])
      return (
        <div onSubmit={submitDraft}>
          <WorkbenchHarnessSelector
            deviceId="local"
            toolIndex={tools}
            conversationTools={[...tools.values()]}
            setup={{ antigravity: false, openCode: true, claudeCode: false }}
            onConversationToolChange={select}
            closeParent={close}
          />
        </div>
      )
    }
    const { rerender } = render(picker([]))
    fireEvent.click(screen.getByTestId('workbench-tool-add'))
    fireEvent.click(screen.getByTestId('workbench-harness-setup-opencode'))
    fireEvent.click(screen.getByTestId('workbench-tool-connect'))
    await screen.findByTestId('workbench-tool-refresh')
    rerender(picker([other]))
    expect(select).not.toHaveBeenCalled()
    if (state === 'closed') rerender(<></>)
    rerender(picker([other, added]))
    if (state === 'closed') expect(select).not.toHaveBeenCalled()
    else
      expect(select).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ preferredModel: added })
      )
    expect(close).not.toHaveBeenCalled()
    expect(submitDraft).not.toHaveBeenCalled()
  }
)

test('promoting a secondary swaps rows and restoring that primary never widens draft permissions', async () => {
  const codex: UnifiedModel = { name: 'gpt-5.5', type: 'runtime', runtime: { family: 'codex' } }
  const alternate = { ...codex, name: 'gpt-5.6' }
  const claude: UnifiedModel = {
    name: 'claude-sonnet',
    type: 'runtime',
    runtime: { family: 'claude_code' },
  }
  const other = providerModel('restricted', 'shared', 'Restricted')
  other.config = { ...other.config, supportedPermissionModes: ['workspace-write', 'full-access'] }
  const models = [codex, alternate, claude, other]
  const tools = conversationExecutionTools(models, [], true)
  const first = taskTarget(tools.get('codex')!, codex)
  const second = taskTarget(tools.get(providerExecutionToolId('restricted'))!, other)
  const submit = vi.fn()
  const error = vi.fn()
  const draft = (selectedModel: UnifiedModel, permissionMode: string) => ({
    selectedModel,
    selectedModelOptions: {
      permissionMode,
      commandApproval: 'manual',
      collaborationMode: 'plan',
    } as ModelOptions,
  })
  const api = { listModels: async () => ({ data: models }) }
  const { result } = renderHook(() => {
    const chat = useWorkbenchModels({ api, locked: false, persistSelection: false })
    const setChat = (next: ReturnType<typeof draft>) =>
      chat.setSelectedModelAndOptions(next.selectedModel, next.selectedModelOptions)
    const parallel = useWorkbenchParallelModels({
      enabled: true,
      tools,
      scopeKey: 'swap',
      ownershipKey: 'swap-test',
      selectedToolId:
        chat.selectedModel?.runtime?.family === 'codex' ? first.toolId : second.toolId,
      projectChat: chat,
      submit,
      setError: error,
      chooseTool: (_, model, options) => chat.setSelectedModelAndOptions(model, options),
    })
    return { ...parallel, chat, setChat }
  })
  await waitFor(() => expect(result.current.chat.isCatalogReady).toBe(true))
  act(() => result.current.setChat(draft(codex, 'read-only')))
  act(() => result.current.tasks!.onEnter())
  act(() => result.current.tasks!.setItem(1, taskTarget(tools.get('claude_code')!, claude)))
  for (const mode of ['read-only', 'workspace-write']) {
    act(() => result.current.setChat(draft(codex, mode)))
    expect(await result.current.submit('draft')).toBe(false)
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('Claude Code'))
  }
  act(() => result.current.setChat(draft(codex, 'read-only')))
  act(() => result.current.tasks!.setItem(1, second))
  expect(await result.current.submit('draft')).toBe(false)
  expect(error).toHaveBeenCalledWith(expect.stringContaining('Restricted'))
  act(() => result.current.chat.setSelectedModel(alternate))
  // A refreshed catalog can return a new object with the same model identity.
  act(() => result.current.chat.setSelectedModel({ ...other }))
  expect(result.current.chat).toMatchObject(draft(other, 'read-only'))
  expect(await result.current.submit('draft')).toBe(false)
  act(() => result.current.chat.setSelectedModelOption('permissionMode', 'workspace-write'))
  const swapped = [second, taskTarget(tools.get('codex')!, alternate)]
  expect(result.current.tasks!.items).toEqual(swapped)
  act(() => result.current.tasks!.exit())
  act(() => result.current.setChat(draft(codex, 'read-only')))
  act(() => result.current.tasks!.onEnter())
  expect(result.current.chat).toMatchObject(draft(codex, 'read-only'))
  expect(result.current.tasks!.items).toEqual(swapped)
  expect(await result.current.submit('draft')).toBe(false)
  expect(submit).not.toHaveBeenCalled()
  act(() => result.current.tasks!.exit())
  act(() => result.current.setChat(draft(codex, 'workspace-write')))
  act(() => result.current.tasks!.onEnter())
  expect(result.current.chat).toMatchObject(draft(other, 'workspace-write'))
  expect(result.current.tasks!.items).toEqual(swapped)
  await result.current.submit('draft')
  expect(submit).toHaveBeenCalledWith('draft', {
    parallelModels: [
      expect.objectContaining({
        selection: expect.objectContaining({ modelName: alternate.name }),
      }),
    ],
  })
})

test('a recalled task keeps its provider when a different instance has the same model name', async () => {
  const primary: UnifiedModel = {
    name: 'gpt-5.5',
    type: 'runtime',
    runtime: { family: 'codex' },
    config: { weworkModelKind: 'codex-official', ui: { family: 'codex-official' } },
  }
  const first = providerModel('first', 'shared', 'First')
  const largeGroup = Array.from({ length: 128 }, (_, i) =>
    providerModel('first', 'extra-' + i, 'First')
  )
  const second = providerModel('second', 'shared', 'Second')
  const chooseModel = vi.fn()
  const submit = vi.fn().mockResolvedValue(true)
  const error = vi.fn()
  const choose = vi.fn()
  function Composer({ owner, offline = false }: { owner: string; offline?: boolean }) {
    const tools = conversationExecutionTools(
      offline ? [primary, first] : [primary, first, ...largeGroup, second],
      [],
      true
    )
    const chat = { selectedModel: primary, selectedModelOptions: { commandApproval: 'manual' } }
    const parallel = useWorkbenchParallelModels({
      enabled: true,
      tools,
      scopeKey: 'draft',
      ownershipKey: owner,
      deviceId: 'device',
      selectedToolId: 'codex',
      projectChat: chat,
      submit,
      setError: error,
      chooseTool: choose,
    })
    return (
      <>
        <ModelSelector
          {...chat}
          models={[primary]}
          disabled={false}
          onSelectModel={vi.fn()}
          workbenchPicker={{
            toolMenu: {
              toolIndex: tools,
              conversationTools: [...tools.values()],
              selectedToolId: 'codex',
              onConversationToolChange: choose,
              onChooseToolModel: chooseModel,
              conversationToolLabel: 'Codex',
            },
            parallelTasks: parallel.tasks,
          }}
        />
        <button
          type="button"
          data-testid="send-draft"
          onClick={() => void parallel.submit('draft')}
        >
          Send
        </button>
      </>
    )
  }
  const click = async (id: string) => fireEvent.click(await screen.findByTestId(id))
  const open = async () => {
    await click('model-selector-button')
    await click('model-selector-parallel-toggle')
  }
  const { rerender } = render(<Composer owner="alice" />)
  const secondId = providerExecutionToolId('second')
  const otherModel = 'workbench-tool-model-' + secondId + '-shared'
  await click('model-selector-button')
  const directory = await screen.findByTestId('workbench-model-directory')
  const scrollToLastGroup = (list: HTMLElement) => {
    const height = parseFloat((list.firstElementChild as HTMLElement).style.height)
    fireEvent.scroll(list, { target: { scrollTop: height - 72 } })
  }
  expect(screen.queryByTestId(otherModel)).toBeNull()
  scrollToLastGroup(directory)
  expect(
    screen.getByTestId('workbench-conversation-tool-' + secondId).getAttribute('aria-current')
  ).toBe('location')
  expect(choose).not.toHaveBeenCalled()
  expect(chooseModel).not.toHaveBeenCalled()
  await click(otherModel)
  expect(chooseModel).toHaveBeenCalledWith(
    expect.objectContaining({ id: secondId }),
    second,
    undefined
  )
  await waitFor(() => expect(screen.queryByTestId('model-selector-menu')).toBeNull())
  await open()
  await click('workbench-parallel-add')
  const firstTool = 'workbench-conversation-tool-' + providerExecutionToolId('first')
  await click(firstTool)
  const firstChoice = 'workbench-parallel-model-shared'
  expect(screen.getByTestId(firstChoice)).toBeEnabled()
  scrollToLastGroup(screen.getByTestId('workbench-model-directory'))
  expect(screen.queryByTestId(firstChoice)).toBeNull()
  await click(firstTool)
  expect(screen.getByTestId(firstChoice)).toBeEnabled()
  await click('workbench-conversation-tool-' + providerExecutionToolId('second'))
  await click('workbench-parallel-model-shared')
  expect(screen.getByTestId('workbench-parallel-task-1').textContent).toContain('Second')
  expect(choose).not.toHaveBeenCalled()
  await click('workbench-parallel-done')

  rerender(<Composer key="other" owner="bob" />)
  await open()
  expect(screen.queryByTestId('workbench-parallel-task-1')).toBeNull()
  rerender(<Composer key="again" owner="alice" offline />)
  await open()
  expect(screen.getByTestId('workbench-parallel-task-1').textContent).toContain('Second')
  await click('workbench-parallel-done')
  await click('send-draft')
  expect(error).toHaveBeenCalledOnce()
  expect(submit).not.toHaveBeenCalled()
  rerender(<Composer key="again" owner="alice" />)
  await click('send-draft')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith('draft', {
      parallelModels: [
        expect.objectContaining({
          runtime: 'acp',
          selection: expect.objectContaining({
            options: expect.objectContaining({
              providerInstanceId: 'second',
              commandApproval: 'manual',
            }),
          }),
        }),
      ],
    })
  )
})
