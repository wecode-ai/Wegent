import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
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

describe('useConversationToolCatalog', () => {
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
