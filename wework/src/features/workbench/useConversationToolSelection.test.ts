import { conversationRunnerModels } from '@wegent/collaboration'
import { useAntigravityBillingPicker } from './antigravityBillingPicker'
import { conversationExecutionTools } from './runtimeModelSelection'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { useLocalHarnessCatalog } from '@/components/layout/useLocalHarnessCatalog'
import { defaultLocalHarnessPreferences } from '@/lib/local-harness'
import * as terminal from '@/lib/local-terminal'
import {
  conversationProviderEvents,
  type ConversationProviderChange,
} from '@/features/model-settings/localModelSettings'
import {
  currentAntigravityBilling,
  useConversationToolCatalog,
} from './useConversationToolSelection'

function providerInstances(useForNewChats: boolean) {
  return [
    {
      id: 'antigravity',
      label: 'Antigravity',
      runtime: 'acp' as const,
      available: true,
      managed_model_available: true,
    },
    {
      id: 'antigravity_app',
      label: 'Antigravity · App Key',
      runtime: 'acp' as const,
      available: true,
      use_for_new_chats: useForNewChats,
    },
  ]
}

function dispatchProviderChange(detail: ConversationProviderChange['detail']) {
  act(() => {
    conversationProviderEvents.dispatchEvent(new CustomEvent('change', { detail }))
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('keeps the selected terminal path through a failed recheck until recovery', async () => {
  onTestFinished(() => vi.restoreAllMocks())
  vi.spyOn(terminal, 'isLocalHarnessAvailable').mockReturnValue(true)
  const cli = {
    id: 'opencode' as const,
    installed: true,
    executable_path: '/bin/opencode',
    version: null,
  }
  const list = vi
    .spyOn(terminal, 'listLocalHarnesses')
    .mockResolvedValueOnce([cli])
    .mockRejectedValueOnce(new Error('Executor unavailable'))
    .mockResolvedValueOnce([{ ...cli, installed: false, executable_path: null }])
  const { result, rerender } = renderHook(
    (detect: boolean) =>
      useLocalHarnessCatalog({
        enabled: true,
        preferences: defaultLocalHarnessPreferences,
        detect,
        ownershipKey: 'owner',
        deviceId: 'device-a',
      }),
    { initialProps: false }
  )
  expect(result.current.refreshLocalHarnesses).toBeUndefined()
  rerender(true)
  await waitFor(() => expect(result.current.localHarnesses).toEqual([cli]))
  expect(list).toHaveBeenCalledTimes(1)
  await act(async () => result.current.refreshLocalHarnesses?.())
  expect(result.current.localHarnessDetectionFailed).toBe(true)
  expect(result.current.localHarnesses).toEqual([cli])
  await act(async () => result.current.refreshLocalHarnesses?.())
  expect(result.current.localHarnessDetectionFailed).toBe(false)
  expect(result.current.localHarnesses[0].installed).toBe(false)
})

describe('useConversationToolCatalog', () => {
  test('shares installation checks without invalidating billing or publishing a stale result', async () => {
    const first = deferred<{ installations: Record<string, boolean> }>()
    const second = deferred<{ installations: Record<string, boolean> }>()
    const instances = [
      ...providerInstances(false),
      {
        id: 'acp-opencode',
        label: 'OpenCode',
        runtime: 'acp',
        available: true,
        installed: true,
      },
    ]
    const read = vi
      .fn()
      .mockResolvedValueOnce({ models: [], provider_instances: instances })
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const { result } = renderHook(() => useConversationToolCatalog('device-a', read, true))
    const peer = renderHook(() => useConversationToolCatalog('device-a', read, true))
    await waitFor(() => expect(result.current.billingReady).toBe(true))
    await act(async () => {
      result.current.refreshInventory?.()
      peer.result.current.refreshInventory?.()
    })
    expect(read).toHaveBeenCalledTimes(2)
    expect(peer.result.current.billingReady).toBe(true)
    // Reopen while the first read is still returning its old filesystem snapshot.
    act(() => result.current.refreshInventory?.())
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () =>
      first.resolve({ installations: { antigravity: false, 'acp-opencode': false } })
    )
    expect(read).toHaveBeenCalledTimes(3)
    expect(result.current.instances?.[0]).toMatchObject({
      available: true,
      managed_model_available: false,
    })
    const refreshed = result.current.instances!
    const tools = conversationExecutionTools([], refreshed, true)
    expect(tools.get('acp:acp-opencode')).toMatchObject({ installed: false, available: false })
    expect(tools.get('acp:antigravity')).toMatchObject({ installed: false, available: false })
    dispatchProviderChange({ deviceId: 'device-a', useAppKey: true })
    await act(async () => second.resolve({ installations: { antigravity: true } }))
    expect(peer.result.current.useAppKey).toBe(true)
    expect(peer.result.current.instances?.[0].managed_model_available).toBe(false)
  })

  test.each(['rejected', 'partial'])(
    'retries only the %s installation check without losing billing or tools',
    async failure => {
      const retry = deferred<{ installations: Record<string, boolean> }>()
      const codex = { id: 'codex', label: 'Codex', runtime: 'codex', available: true }
      const read = vi
        .fn()
        .mockResolvedValueOnce({
          models: [],
          provider_instances: [...providerInstances(false), codex],
        })
        .mockImplementationOnce(async () => {
          if (failure === 'rejected') throw new Error('Installation probe failed')
          return { installations: { codex: false }, errors: ['acp_provider_store_unavailable'] }
        })
        .mockReturnValueOnce(retry.promise)
      const { result } = renderHook(() => useConversationToolCatalog('device-a', read, true))
      const peer = renderHook(() => useConversationToolCatalog('device-a', read, true, false))
      await waitFor(() => expect(result.current.billingReady).toBe(true))
      dispatchProviderChange({ deviceId: 'device-a', useAppKey: true })
      const original = result.current.instances
      await act(async () => result.current.refreshInventory?.())
      const tools = result.current.instances
      expect(result.current.failed).toBe(true)
      expect(tools?.[0]).toBe(original?.[0])
      expect(tools?.[2].available).toBe(failure === 'rejected')
      expect(peer.result.current.billingReady).toBe(true)

      await act(async () => result.current.reload())
      expect(read).toHaveBeenLastCalledWith('device-a', {
        inventoryOnly: true,
        installationsOnly: true,
      })
      expect(currentAntigravityBilling(read, 'device-a')).toEqual({ known: true, useAppKey: true })
      await act(async () => retry.resolve({ installations: { antigravity: true } }))
      expect(result.current.failed).toBe(false)
      expect(result.current.instances).toBe(tools)
      expect(read).toHaveBeenCalledTimes(3)
    }
  )

  test('updates send readiness when a subscription-only catalog arrives after the task', async () => {
    const [sub] = providerInstances(false)
    const models = conversationRunnerModels([
      {
        runtime: sub.runtime,
        provider: sub.id,
        provider_instance_id: sub.id,
        account_label: sub.label,
        model_id: 'example',
        local_model_id: 'example',
        label: 'Example',
        is_default: true,
      },
    ])
    const address = {
      deviceId: 'device-a',
      taskId: 'task',
      runtimeHandle: { providerInstanceId: sub.id },
    }
    const controls = {
      models,
      selectedModel: models[0],
      selectedModelOptions: {},
      isModelSelectionReady: false,
      setSelectedModelOption: vi.fn(),
      onModelSelectorOpenChange: vi.fn(),
    }
    const first = deferred<{ models: []; provider_instances: (typeof sub)[] }>()
    const read = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ models: [], errors: ['acp_provider_store_unavailable'] })
      .mockResolvedValueOnce({ models: [], provider_instances: [sub] })
    const { result } = renderHook(() => {
      const catalog = useConversationToolCatalog(address.deviceId, read, true, false)
      const tools = conversationExecutionTools(models, catalog.instances ?? [])
      const picker = useAntigravityBillingPicker(
        controls,
        tools,
        'acp:antigravity',
        address,
        address.runtimeHandle,
        models,
        catalog.useAppKey,
        catalog.billingReady
      )
      return { catalog, ready: picker.isModelSelectionReady }
    })
    expect(result.current.ready).toBe(false)
    await act(async () => first.resolve({ models: [], provider_instances: [sub] }))
    expect(result.current.ready).toBe(true)
    act(() => result.current.catalog.reload())
    expect(result.current.ready).toBe(false)
    await waitFor(() => expect(result.current.catalog.failed).toBe(true))
    expect(result.current.ready).toBe(false)
    act(() => result.current.catalog.reload())
    await waitFor(() => expect(result.current.ready).toBe(true))
  })

  test('keeps other tools visible without assuming subscription when the ACP store fails', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        models: [],
        provider_instances: [{ id: 'codex', runtime: 'codex', label: 'Codex', available: true }],
        errors: ['acp_provider_store_unavailable'],
      })
      .mockResolvedValueOnce({ models: [], provider_instances: providerInstances(true) })
    const { result } = renderHook(() => useConversationToolCatalog('device-a', read, true))
    await waitFor(() => expect(result.current.failed).toBe(true))
    expect(result.current.instances?.[0]?.id).toBe('codex')
    expect(currentAntigravityBilling(read, 'device-a').known).toBe(false)

    act(() => result.current.reload())
    await waitFor(() => expect(result.current.failed).toBe(false))
    expect(currentAntigravityBilling(read, 'device-a')).toEqual({ known: true, useAppKey: true })
  })

  test('keeps the loaded inventory visible while cross-window billing eligibility refreshes', async () => {
    const billing: {
      current?: ReturnType<typeof deferred<{ models: []; antigravity_app_key: boolean }>>
    } = {}
    const read = vi.fn(
      async (_deviceId: string, options?: { inventoryOnly?: boolean; billingOnly?: boolean }) => {
        if (options?.billingOnly) return billing.current!.promise
        return {
          models: [],
          provider_instances: providerInstances(false),
          antigravity_app_key: false,
        }
      }
    )
    const { result } = renderHook(() => useConversationToolCatalog('device-a', read as never, true))
    await waitFor(() => expect(result.current.instances).toHaveLength(2))
    expect(currentAntigravityBilling(read as never, 'device-a')).toEqual({
      known: true,
      useAppKey: false,
    })

    billing.current = deferred()
    dispatchProviderChange({ deviceId: 'device-a', billingOnly: true })
    await waitFor(() =>
      expect(read).toHaveBeenCalledWith('device-a', { inventoryOnly: true, billingOnly: true })
    )

    // The display inventory stays visible while billing is reread, but stale
    // billing cannot mark execution ready.
    expect(result.current.instances?.map(instance => instance.id)).toEqual([
      'antigravity',
      'antigravity_app',
    ])
    expect(result.current.failed).toBe(false)
    expect(currentAntigravityBilling(read as never, 'device-a')).toEqual({
      known: false,
      useAppKey: false,
    })

    act(() => billing.current!.resolve({ models: [], antigravity_app_key: true }))
    await waitFor(() => expect(result.current.useAppKey).toBe(true))
    expect(
      result.current.instances?.find(instance => instance.id === 'antigravity_app')
    ).toMatchObject({ use_for_new_chats: true })
    expect(currentAntigravityBilling(read as never, 'device-a')).toEqual({
      known: true,
      useAppKey: true,
    })
  })

  test('preserves the inventory and reports a retryable error when billing refresh fails', async () => {
    const billing: {
      current?: ReturnType<typeof deferred<{ models: []; antigravity_app_key: boolean }>>
    } = {}
    const read = vi.fn(
      async (_deviceId: string, options?: { inventoryOnly?: boolean; billingOnly?: boolean }) => {
        if (options?.billingOnly) return billing.current!.promise
        return {
          models: [],
          provider_instances: providerInstances(false),
          antigravity_app_key: false,
        }
      }
    )
    const { result } = renderHook(() => useConversationToolCatalog('device-a', read as never, true))
    await waitFor(() => expect(result.current.instances).toHaveLength(2))

    billing.current = deferred()
    dispatchProviderChange({ deviceId: 'device-a', billingOnly: true })
    await waitFor(() =>
      expect(read).toHaveBeenCalledWith('device-a', { inventoryOnly: true, billingOnly: true })
    )
    await act(async () => billing.current!.reject(new Error('billing read failed')))

    await waitFor(() => expect(result.current.failed).toBe(true))
    expect(result.current.instances?.map(instance => instance.id)).toEqual([
      'antigravity',
      'antigravity_app',
    ])
    expect(currentAntigravityBilling(read as never, 'device-a')).toEqual({
      known: false,
      useAppKey: false,
    })
  })
})
