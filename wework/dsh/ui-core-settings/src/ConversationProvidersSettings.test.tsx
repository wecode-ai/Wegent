import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { conversationRunnerModels } from '@wegent/collaboration'
import { useRuntimeTaskModelSelection } from '@/features/workbench/useRuntimeTaskModelSelection'
import {
  conversationExecutionTools,
  selectedModelExecutionFields,
} from '@/features/workbench/runtimeModelSelection'
import {
  nativeSessionSideDraft,
  useAntigravityBillingPicker,
} from '@/features/workbench/antigravityBillingPicker'
import {
  useConversationToolCatalog,
  useConversationToolSelection,
} from '@/features/workbench/useConversationToolSelection'
import {
  conversationProviderEvents,
  LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
} from '@/features/model-settings/localModelSettings'
import type { StandInExecutorApi } from '@/api/standIn'
import { IssueRunComposer, IssueRunSettings } from '@/features/todo/IssueRunSettings'
import { createIssueRunSession } from '@/features/todo/issueRunDraft'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { useStandInConversationModel } from '@/features/todo/useStandInConversationModel'
import { useStandInModels } from '@/features/todo/useStandInModels'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { ConversationProvidersSettings } from './ConversationProvidersSettings'

vi.mock('@/desktop/localExecutor', () => ({ requestLocalExecutor: vi.fn() }))
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

function renderFixedIssueRuns(services: WorkbenchServices, providers: string[]) {
  const context = {
    state: { devices: [{ id: 1, device_id: 'local', name: 'Local', status: 'online' }] },
    services: {
      ...services,
      agentResourceApi: {
        getAgent: async (team: number) => ({
          executionPolicy: { mode: 'fixed', environment_id: '1' },
          modelPolicy: {
            mode: 'fixed',
            model: {
              runtime: 'acp',
              source: 'native',
              provider: providers[team - 1],
              model_id: 'gemini-4-neon-high',
            },
          },
        }),
      },
    },
  } as unknown as WorkbenchContextValue
  const session = createIssueRunSession(context.services)
  return render(
    <WorkbenchContext.Provider value={context}>
      {providers.map((provider, index) => {
        const resource = {
          kind: 'group' as const,
          id: index + 1,
          team_id: index + 1,
          name: provider,
        }
        const run = { resource, session, reset: vi.fn() }
        return (
          <div key={provider}>
            <IssueRunSettings {...run} busy={false} onChange={vi.fn()} />
            <IssueRunComposer run={run} issueId="example" initialInput="">
              {({ modelControls: controls }) => (
                <output data-testid="issue-provider">
                  {!controls.loading &&
                    !controls.unavailable &&
                    !controls.error &&
                    selectedModelExecutionFields(
                      controls.selectedModel,
                      controls.selectedModelOptions
                    ).modelOptions?.providerInstanceId}
                </output>
              )}
            </IssueRunComposer>
          </div>
        )
      })}
    </WorkbenchContext.Provider>
  )
}

test('one Antigravity row switches billing directly and remembers the configured executable', async () => {
  const sub = {
    id: 'antigravity',
    kind: 'antigravity',
    runtime: 'acp' as const,
    label: 'Antigravity',
    executable: '/opt/tools/agy',
    available: true,
  }
  const id = 'antigravity_app'
  const app = {
    id,
    kind: id,
    runtime: 'acp' as const,
    label: 'Antigravity · App Key',
    executable: 'agy',
    available: false,
    error: 'not_configured' as string | undefined,
    connection_generation: 'connected',
    use_for_new_chats: false,
  }
  const rpc = vi.mocked(requestLocalExecutor)
  const writes: unknown[] = []
  let grant!: () => void
  const authorization = new Promise<void>(resolve => {
    grant = resolve
  })
  rpc.mockImplementation(async (method, params) => {
    if (method === 'runtime.runner.acp_provider.list')
      return { device_id: 'local', provider_instances: [sub, { ...app }] }
    if (method === 'runtime.runner.acp_provider.remove' && params?.id === id) {
      if (params.expectedGeneration !== app.connection_generation)
        throw new Error('Stale connection')
      app.available = false
      app.error = 'not_configured'
      return { removed: true }
    }
    if (method !== 'runtime.runner.acp_provider.save' || params?.kind !== id)
      throw new Error('Unexpected authentication flow')
    writes.push(params)
    if (params.useForNewChats === true) await authorization
    app.use_for_new_chats = params.useForNewChats !== false
    if (app.use_for_new_chats && !app.available) {
      app.available = true
      app.executable = String(params.executable)
      app.error = undefined
    }
    return { ...app }
  })
  type Catalog = Awaited<ReturnType<StandInExecutorApi['catalog']>>
  const inventory = (): Catalog => ({
    models: [],
    provider_instances: [
      { ...sub, runtime: 'acp' },
      { ...app, runtime: 'acp' },
    ],
  })
  const original = inventory()
  let complete!: (value: Catalog) => void
  const pending = new Promise<Catalog>(resolve => {
    complete = resolve
  })
  const read = vi
    .fn<
      StandInExecutorApi['catalog']
    >(async (_, options) => (options?.billingOnly ? { models: [], antigravity_app_key: app.use_for_new_chats } : inventory()))
    .mockReturnValueOnce(pending)
  const { result } = renderHook(() => [
    useConversationToolCatalog('local', read, true),
    useConversationToolCatalog('local', read, true),
    useConversationToolCatalog('remote', read, true),
  ])
  const bound = renderHook(() => useConversationToolCatalog('local', read, true, false))
  const page = render(<ConversationProvidersSettings />)
  await screen.findByTestId('antigravity-billing-app')
  fireEvent(window, new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
  // Two panes on the same device share the still-pending inventory read.
  expect(read.mock.calls.map(([device]) => device)).toEqual(['local', 'remote'])
  const onlyOnApp = 'gemini-4-neon-medium'
  const models = conversationRunnerModels(
    [sub, app].map(instance => ({
      runtime: instance.runtime,
      provider: instance.id,
      provider_instance_id: instance.id,
      account_label: instance.label,
      label: 'Gemini 4 Neon',
      is_default: true,
      model_id: instance === app ? onlyOnApp : 'gemini-4-neon-high',
      local_model_id: instance === app ? onlyOnApp : 'gemini-4-neon-high',
    }))
  )
  const originalName = 'acp:["antigravity","gemini-4-neon-medium"]'
  const source = {
    taskId: 'example',
    deviceId: 'local',
    runtime: 'acp',
    runtimeHandle: {
      providerInstanceId: sub.id,
      executorSession: { sessionId: 'source', canFork: true },
      modelSelection: {
        modelName: originalName,
        modelType: 'runtime',
        options: { providerInstanceId: sub.id, nativeModelId: onlyOnApp },
      },
    },
  }
  const reopened = renderHook(() =>
    useRuntimeTaskModelSelection({
      devices: [
        {
          id: 1,
          device_id: source.deviceId,
          name: 'Local',
          status: 'online',
          is_default: true,
          device_type: 'local',
          bind_shell: 'claudecode',
        },
      ],
      userId: 1,
      readCatalog: read,
      resolveTask: () => null,
      modelStore: {
        catalogDeviceId: null,
        models,
        hasSelectionForScope: () => false,
        getScopedSelection: () => undefined,
        getSelectedModelOptionsForScope: () => ({}),
        setSelectionForScope: vi.fn(),
        setSelectedModelForScope: vi.fn(),
        setSelectedModelAndOptionsForScope: vi.fn(),
        setSelectedModelOptionForScope: vi.fn(),
      },
    })
  )
  expect(writes).toHaveLength(0)
  const providerCatalog = (providers: Catalog['provider_instances']): Catalog => {
    return {
      provider_instances: providers,
      models: (providers ?? [])
        .filter(item => item.available)
        .map(item => ({
          runtime: item.runtime,
          provider: item.id,
          provider_instance_id: item.id,
          account_label: item.label,
          model_id: 'gemini-4-neon-high',
          local_model_id: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon',
          is_default: true,
        })),
    }
  }
  const catalog = vi.fn<StandInExecutorApi['catalog']>(async (deviceId, options) => {
    if (options?.billingOnly) return { models: [], antigravity_app_key: app.use_for_new_chats }
    return providerCatalog((deviceId === 'local' ? inventory() : original).provider_instances)
  })
  const listModels = vi.fn(async () => ({ data: [] }))
  const services = {
    standInApi: { catalog },
    modelApi: { listModels },
  } as unknown as WorkbenchServices
  const settings = { executionDeviceId: 'local', prompt: '', enabled: true, version: 0 }
  const draft = renderHook(() =>
    useStandInModels(services, {
      ...settings,
      model: { runtime: 'acp', provider: sub.id, model_id: 'gemini-4-neon-high' },
    })
  )
  const assistants = renderHook(() => [
    useStandInConversationModel(services, settings),
    useStandInConversationModel(services, settings, { boundProvider: sub.id }),
    useStandInConversationModel(services, { ...settings, executionDeviceId: 'remote' }),
  ])
  const assistantProviders = () =>
    assistants.result.current.map(control =>
      control.models.map(model => model.config?.providerInstanceId)
    )
  await waitFor(() => expect(assistantProviders()).toEqual([[sub.id], [sub.id], [sub.id]]))
  let boundInstances: typeof bound.result.current.instances
  let fixedIssues: ReturnType<typeof renderFixedIssueRuns> | undefined
  const fixedProviders = [sub.id, id]
  const expectFixedProviders = () => {
    expect(
      screen.getAllByTestId('issue-run-model').map(item => item.dataset.modelProviderId)
    ).toEqual(fixedProviders)
    expect(screen.getAllByTestId('issue-provider').map(item => item.textContent)).toEqual(
      fixedProviders
    )
    expect(screen.queryByRole('alert')).toBeNull()
  }
  for (const mode of ['app', 'subscription', 'app', 'subscription']) {
    const next = mode === 'app' ? id : sub.id
    fireEvent.click(screen.getByTestId('antigravity-billing-' + mode))
    if (writes.length === 3) {
      try {
        page.unmount()
        render(<ConversationProvidersSettings />)
        await screen.findByTestId('conversation-provider-refresh-' + sub.id)
      } finally {
        await act(async () => {
          grant()
        })
      }
    }
    await screen.findByTestId('conversation-provider-refresh-' + next)
    if (mode === 'app' && writes.length === 1)
      await act(async () => {
        complete(original)
        await pending
      })
    expect(result.current.map(catalog => catalog.instances?.[1].use_for_new_chats)).toEqual([
      mode === 'app',
      mode === 'app',
      false,
    ])
    expect(read.mock.calls.map(([device]) => device)).toEqual(['local', 'remote'])
    expect(bound.result.current.useAppKey).toBe(mode === 'app')
    boundInstances ??= bound.result.current.instances
    expect(bound.result.current.instances).toBe(boundInstances)
    const gateway = reopened.result.current.resolveRuntimeTaskModelSelection({
      taskId: 'gateway',
      deviceId: 'local',
      runtime: 'acp',
      runtimeHandle: {
        providerInstanceId: sub.id,
        modelSelection: {
          modelName: 'removed',
          modelType: 'runtime',
          options: {
            providerInstanceId: sub.id,
            nativeModelId: 'removed',
            weworkAntigravityModel: 'removed',
          },
        },
      },
    })
    expect(gateway.selectionReady).toBe(false)
    expect(gateway.billingModelUnavailable).toBeUndefined()
    const selection = reopened.result.current.resolveRuntimeTaskModelSelection(source)
    expect(selection.selectionReady).toBe(mode === 'app')
    if (mode === 'app') {
      const fields = selectedModelExecutionFields(
        selection.selectedModel,
        selection.selectedModelOptions
      )
      expect(fields).toMatchObject({
        modelId: originalName,
        modelOptions: { providerInstanceId: sub.id, nativeModelId: onlyOnApp },
      })
      const draft = nativeSessionSideDraft(
        source,
        null,
        reopened.result.current.resolveRuntimeTaskModelSelection
      )!
      const tools = conversationExecutionTools(models, boundInstances!)
      const controls = {
        ...draft.selection,
        models: tools.get(draft.tool)!.models,
        setSelectedModelOption: vi.fn(),
        onModelSelectorOpenChange: vi.fn(),
      }
      const side = renderHook(
        ({ useAppKey, billingReady }) =>
          useAntigravityBillingPicker(
            controls,
            tools,
            draft.tool,
            draft.source,
            draft.handle,
            models,
            useAppKey,
            billingReady
          ),
        { initialProps: { useAppKey: bound.result.current.useAppKey, billingReady: true } }
      )
      act(() => side.result.current.onModelSelectorOpenChange(true))
      const visible = side.result.current.models
      expect(visible[0].modelId).toBe(onlyOnApp)
      side.rerender({ useAppKey: false, billingReady: true })
      const subscriptionModels = side.result.current.models
      expect(subscriptionModels).not.toBe(visible)
      side.rerender({ useAppKey: false, billingReady: false })
      expect(side.result.current.models).toBe(subscriptionModels)
      side.rerender({ useAppKey: true, billingReady: true })
      side.rerender({ useAppKey: true, billingReady: false })
      expect(side.result.current.models).toBe(visible)
      act(() => side.result.current.onModelSelectorOpenChange(false))
      expect(side.result.current.models).toBe(visible)
      side.rerender({ useAppKey: bound.result.current.useAppKey, billingReady: true })
      expect(side.result.current.models).toBe(visible)
      expect(
        selectedModelExecutionFields(
          side.result.current.selectedModel,
          side.result.current.selectedModelOptions
        )
      ).toEqual(fields)
      side.unmount()
    } else {
      expect(selection.billingModelUnavailable).toBe(true)
      expect(selection.selectedModel?.name).toBe(originalName)
    }
    await waitFor(() => expect(assistantProviders()).toEqual([[next], [sub.id], [sub.id]]))
    fixedIssues ??= renderFixedIssueRuns(services, fixedProviders)
    await waitFor(expectFixedProviders)
    expect(assistants.result.current[0].selectedIdentity?.provider).toBe(next)
    expect(draft.result.current.models.map(model => model.config?.providerInstanceId)).toEqual([
      next,
    ])
    expect(catalog.mock.calls.filter(([device]) => device === 'remote')).toHaveLength(1)
    expect(screen.getAllByText('Antigravity')).toHaveLength(1)
    expect(screen.queryByText(app.label)).toBeNull()
    expect(screen.queryByTestId('conversation-provider-form')).toBeNull()
  }
  const connect = expect.objectContaining({
    kind: id,
    executable: sub.executable,
    expectedAppKey: false,
  })
  const disconnect = { kind: id, id, useForNewChats: false }
  expect(writes).toEqual([connect, disconnect, { kind: id, id, useForNewChats: true }, disconnect])
  expect(app.executable).toBe(sub.executable)
  const initialReads = catalog.mock.calls.length
  for (const enabled of [true, false]) {
    app.use_for_new_chats = enabled
    act(() => {
      conversationProviderEvents.dispatchEvent(
        new CustomEvent('change', { detail: { deviceId: 'local', billingOnly: true } })
      )
    })
    await screen.findByTestId('conversation-provider-refresh-' + (enabled ? id : sub.id))
    await waitFor(() =>
      expect(assistantProviders()).toEqual([[enabled ? id : sub.id], [sub.id], [sub.id]])
    )
    expect(result.current[0].instances?.[1].use_for_new_chats).toBe(enabled)
    expectFixedProviders()
  }
  expect(catalog.mock.calls.slice(initialReads)).toEqual([
    ['local', { inventoryOnly: true, billingOnly: true }],
    ['local', { inventoryOnly: true, billingOnly: true }],
  ])
  const notifyBillingChange = () =>
    conversationProviderEvents.dispatchEvent(
      new CustomEvent('change', { detail: { deviceId: 'local', billingOnly: true } })
    )
  let finishBilling!: (value: Catalog) => void
  const billing = new Promise<Catalog>(resolve => {
    finishBilling = resolve
  })
  catalog.mockReturnValueOnce(billing).mockRejectedValueOnce(new Error('Catalog unavailable'))
  act(() => {
    notifyBillingChange()
    assistants.result.current[0].onModelSelectorOpenChange(true)
  })
  expect(assistants.result.current[0].selectedIdentity).toBeNull()
  await waitFor(() => expect(assistants.result.current[0].error).toBeTruthy())
  expect(assistants.result.current[0].selectedIdentity).toBeNull()
  expect(assistants.result.current[1].selectedIdentity?.provider).toBe(sub.id)
  catalog.mockResolvedValueOnce({
    models: [
      {
        runtime: 'codex',
        provider: 'codex',
        model_id: 'local',
        local_model_id: 'local',
        account_label: 'Local',
        label: 'Local',
        is_default: false,
      },
    ],
    runtimes: ['codex'],
    provider_instances: [],
    errors: ['acp_provider_store_unavailable'],
  })
  await act(async () => assistants.result.current[0].retryCatalog())
  expect(assistants.result.current[0].error).toBeTruthy()
  expect(assistants.result.current[0].selectedIdentity).toBeNull()
  expect(assistants.result.current[0].models.map(model => model.runtime?.family)).toEqual(['codex'])
  const invalid = {
    ...app,
    available: false,
    error: 'invalid_billing',
    use_for_new_chats: undefined,
  }
  catalog.mockResolvedValueOnce(providerCatalog([sub, invalid]))
  await act(async () => assistants.result.current[0].retryCatalog())
  expect(assistants.result.current[0].error).toBeTruthy()
  expect(assistants.result.current[0].selectedIdentity).toBeNull()
  act(() => assistants.result.current[0].retryCatalog())
  await waitFor(() => expect(assistants.result.current[0].selectedIdentity?.provider).toBe(sub.id))
  await act(async () => {
    finishBilling({ models: [], antigravity_app_key: true })
    await billing
  })
  expect(assistants.result.current[0].selectedIdentity?.provider).toBe(sub.id)
  listModels.mockRejectedValueOnce(new Error('Cloud unavailable'))
  await act(async () => assistants.result.current[1].refreshModelCatalog())
  expect(assistants.result.current[1].error).toBeTruthy()
  catalog.mockResolvedValueOnce({ models: [], errors: ['acp_provider_store_unavailable'] })
  act(() => {
    notifyBillingChange()
  })
  await waitFor(() => expect(assistants.result.current[0].error).toBeTruthy())
  expect(assistants.result.current[0].selectedIdentity).toBeNull()
  expect(assistants.result.current[1].selectedIdentity?.provider).toBe(sub.id)
  const readsBeforeRetry = catalog.mock.calls.length
  await act(async () => assistants.result.current[1].retryCatalog())
  expect(catalog.mock.calls).toHaveLength(readsBeforeRetry)
  expect(assistants.result.current[1].error).toBeNull()
  expect(assistants.result.current[2].selectedIdentity?.provider).toBe(sub.id)
  expectFixedProviders()
  fixedIssues?.unmount()
  rpc.mockImplementationOnce(async () => {
    app.available = false
    app.error = 'app_key_unavailable'
    app.connection_generation = 'unavailable'
    return { error: app.error }
  })
  let finishReload!: () => void
  const reload = new Promise<void>(resolve => {
    finishReload = resolve
  })
  rpc.mockImplementationOnce(async method => {
    expect(method).toBe('runtime.runner.acp_provider.list')
    await reload
    return { device_id: 'local', provider_instances: [sub, { ...app }] }
  })
  try {
    fireEvent.click(screen.getByTestId('antigravity-billing-app'))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'workbench.antigravity_app_key_unavailable'
    )
    expect(screen.queryByTestId('conversation-provider-remove')).toBeNull()
  } finally {
    await act(async () => finishReload())
  }
  expect(screen.getByRole('alert')).toHaveTextContent('workbench.antigravity_app_key_unavailable')
  fireEvent.click(screen.getByTestId('conversation-provider-remove'))
  fireEvent.click(screen.getByTestId('conversation-provider-remove'))
  await waitFor(() => expect(screen.queryByTestId('conversation-provider-form')).toBeNull())
  expect(app.error).toBe('not_configured')
  expect(app.use_for_new_chats).toBe(false)
})

test.each(['superseded', 'committed last', 'unavailable', 'rejected'])(
  'billing follows the executor after another window invalidates a pending save (%s)',
  async outcome => {
    const sub = {
      id: 'antigravity',
      kind: 'antigravity',
      runtime: 'acp' as const,
      label: 'Antigravity',
      available: true,
    }
    const id = 'antigravity_app'
    const app = { ...sub, id, kind: id, use_for_new_chats: false }
    const inventory = () => ({ device_id: 'local', provider_instances: [sub, { ...app }] })
    let release!: () => void
    const receipt = new Promise<void>(resolve => {
      release = resolve
    })
    vi.mocked(requestLocalExecutor).mockImplementation(async (method, params) => {
      if (method === 'runtime.runner.acp_provider.list') return inventory()
      if (method !== 'runtime.runner.acp_provider.save' || params?.useForNewChats !== true)
        throw new Error('Unexpected billing operation')
      app.use_for_new_chats = outcome === 'superseded'
      await receipt
      if (outcome === 'rejected') throw new Error('Write conflict')
      if (outcome === 'unavailable') return { error: 'app_key_unavailable' }
      if (outcome === 'committed last') app.use_for_new_chats = true
      return { use_for_new_chats: true }
    })
    let inventoryReads = 0
    const read: StandInExecutorApi['catalog'] = async (_, options) => {
      if (!options?.billingOnly) inventoryReads++
      return options?.billingOnly
        ? { models: [], antigravity_app_key: app.use_for_new_chats }
        : { models: [], ...inventory() }
    }
    const { result } = renderHook(() => useConversationToolCatalog('local', read, true))
    render(<ConversationProvidersSettings />)
    fireEvent.click(await screen.findByTestId('antigravity-billing-app'))
    const initialReads = inventoryReads
    try {
      expect(screen.getByTestId('antigravity-billing-app')).toHaveAttribute('aria-disabled', 'true')
      expect(app.use_for_new_chats).toBe(outcome === 'superseded')
      app.use_for_new_chats = false
      await act(async () => {
        conversationProviderEvents.dispatchEvent(
          new CustomEvent('change', { detail: { deviceId: 'local', billingOnly: true } })
        )
      })
      expect(result.current.useAppKey).toBe(false)
    } finally {
      await act(async () => release())
    }
    const enabled = outcome === 'committed last'
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByTestId('conversation-provider-form')).toBeNull()
    const selected = screen.getByTestId('antigravity-billing-' + (enabled ? 'app' : 'subscription'))
    expect(selected).not.toHaveAttribute('aria-disabled', 'true')
    expect(selected).toHaveAttribute('data-checked')
    expect(result.current.useAppKey).toBe(enabled)
    if (outcome !== 'unavailable') expect(inventoryReads).toBe(initialReads)
  }
)

test('invalid billing keeps the App Key editable and restores subscription after confirmed removal', async () => {
  const id = 'antigravity_app'
  const sub = { id: 'antigravity', kind: 'antigravity', label: 'Antigravity', available: true }
  const app = {
    id,
    kind: id,
    label: 'Antigravity · App Key',
    executable: 'agy',
    available: false,
    connection_generation: 'original',
  }
  let removed = false
  const writes: unknown[] = []
  vi.mocked(requestLocalExecutor).mockImplementation(async (method, params) => {
    if (method === 'runtime.runner.acp_provider.list') {
      const error = removed ? 'not_configured' : 'invalid_billing'
      return { provider_instances: [sub, { ...app, error }] }
    }
    writes.push({ method, params })
    removed = method === 'runtime.runner.acp_provider.remove' && params?.id === id
    return { removed }
  })
  render(<ConversationProvidersSettings />)
  const edit = await screen.findByTestId('conversation-provider-edit-' + id)
  expect(screen.getByText(app.label)).toBeInTheDocument()
  expect(screen.getByText('workbench.project_tool_unavailable')).toBeInTheDocument()
  expect(screen.queryByTestId('antigravity-billing-app')).toBeNull()
  expect(screen.queryByText('workbench.antigravity_app_key_connected')).toBeNull()
  fireEvent.click(edit)
  expect(screen.getByTestId('conversation-provider-executable')).toHaveValue(app.executable)
  fireEvent.click(screen.getByTestId('conversation-provider-remove'))
  expect(writes).toEqual([])
  fireEvent.click(screen.getByTestId('conversation-provider-remove'))
  expect(await screen.findByTestId('antigravity-billing-subscription')).toHaveAttribute(
    'data-checked'
  )
  expect(screen.queryByText(app.label)).toBeNull()
  expect(writes).toEqual([
    {
      method: 'runtime.runner.acp_provider.remove',
      params: { id, expectedGeneration: 'original' },
    },
  ])
})

test('a hidden draft cannot use old App Key billing while inventory reloads or fails', async () => {
  const id = 'antigravity_app'
  const model = {
    name: 'gemini',
    type: 'runtime' as const,
    runtime: { family: 'acp' as const },
    config: { providerInstanceId: id },
  }
  const read = vi
    .fn<StandInExecutorApi['catalog']>()
    .mockResolvedValueOnce({
      models: [],
      provider_instances: [
        {
          id,
          runtime: 'acp',
          label: 'Antigravity · App Key',
          available: true,
          use_for_new_chats: true,
        },
      ],
    })
    .mockRejectedValueOnce(new Error('Inventory unavailable'))
    .mockResolvedValueOnce({
      models: [],
      provider_instances: [{ id: 'codex', runtime: 'codex', label: 'Codex', available: true }],
      errors: ['acp_provider_store_unavailable'],
    })
    .mockResolvedValueOnce({
      models: [],
      provider_instances: [
        {
          id,
          runtime: 'acp',
          label: 'Antigravity · App Key',
          available: true,
          use_for_new_chats: true,
        },
      ],
    })
  const { result, rerender } = renderHook(
    (visible: boolean) =>
      useConversationToolSelection({
        enabled: true,
        catalogEnabled: visible,
        canSwitchTools: true,
        scopeKey: 'draft',
        ownershipKey: 'local',
        deviceId: 'local',
        readCatalog: read,
        models: [model],
        selectedModel: model,
        onSelectModel: vi.fn(),
      }),
    { initialProps: true }
  )
  await waitFor(() => expect(result.current.selectedModel).toBe(model))
  expect(result.current.requiresToolSelection).toBe(false)
  rerender(false)
  rerender(true)
  expect(result.current.selectedModel).toBeNull()
  expect(result.current.requiresToolSelection).toBe(true)
  await waitFor(() => expect(result.current.catalogError).toBe(true))
  expect(result.current.requiresToolSelection).toBe(true)
  expect(result.current.selectedModel).toBeNull()
  act(() => result.current.retryCatalog())
  await waitFor(() => expect(result.current.conversationTools[0]?.id).toBe('codex'))
  expect(result.current.catalogError).toBe(true)
  expect(result.current.requiresToolSelection).toBe(true)
  act(() => result.current.retryCatalog())
  await waitFor(() => expect(result.current.selectedModel).toBe(model))
  expect(result.current.catalogError).toBe(false)
})

test('App Key requires opt-in and can reconnect after the key disappears without starting OAuth', async () => {
  const id = 'antigravity_app'
  const rpc = vi.mocked(requestLocalExecutor)
  const app = { id, kind: id, label: 'Antigravity · App Key', executable: 'agy', args: ['acp'] }
  const connected = { ...app, available: true }
  const unavailable = { ...app, available: false, error: 'app_key_unavailable' }
  let current: typeof unavailable | typeof connected = { ...unavailable, error: 'not_configured' }
  let hasKey = true
  const writes: unknown[] = []
  let reloads = 0
  rpc.mockImplementation(async (method, params) => {
    if (method === 'runtime.runner.acp_provider.list') {
      reloads++
      return { provider_instances: [current] }
    }
    writes.push({ method, params })
    if (method !== 'runtime.runner.acp_provider.save' || params?.kind !== id) {
      throw new Error('Unexpected authentication flow')
    }
    current = hasKey ? connected : unavailable
    return current
  })
  render(<ConversationProvidersSettings />)
  const edit = 'conversation-provider-edit-' + id
  const refresh = 'conversation-provider-refresh-' + id
  fireEvent.click(await screen.findByTestId(edit))
  expect(writes).toEqual([])
  fireEvent.click(screen.getByTestId('conversation-provider-save'))
  await screen.findByTestId(refresh)
  hasKey = false
  fireEvent.click(screen.getByTestId(refresh))
  expect((await screen.findByRole('alert')).textContent).toBe(
    'workbench.antigravity_app_key_unavailable'
  )
  await waitFor(() => expect(screen.queryByTestId(refresh)).toBeNull())
  fireEvent.click(screen.getByTestId(edit))
  const beforeRetry = reloads
  fireEvent.click(screen.getByTestId('conversation-provider-save'))
  expect((await screen.findByRole('alert')).textContent).toBe(
    'workbench.antigravity_app_key_unavailable'
  )
  expect(reloads).toBe(beforeRetry)
  hasKey = true
  fireEvent.click(screen.getByTestId('conversation-provider-save'))
  await screen.findByTestId(refresh)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(writes).toHaveLength(4)
})
