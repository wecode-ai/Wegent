import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const secureStore = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}))

vi.mock('expo-secure-store', () => ({
  ...secureStore,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
}))

import { useRuntimePermissionPreference } from '@/hooks/useRuntimePermissionPreference'
import {
  DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE,
  DEFAULT_RUNTIME_PERMISSION_MODE,
  loadRuntimeCommandApprovalMode,
  loadRuntimePermissionMode,
  saveRuntimeCommandApprovalMode,
  saveRuntimePermissionMode,
} from './runtimePermissionPreference'

describe('runtime permission preference', () => {
  beforeEach(() => vi.clearAllMocks())

  it('uses the Wework full-access default when no valid choice is stored', async () => {
    secureStore.getItemAsync.mockResolvedValue('legacy-value')

    await expect(loadRuntimePermissionMode()).resolves.toBe(DEFAULT_RUNTIME_PERMISSION_MODE)
    await expect(loadRuntimeCommandApprovalMode()).resolves.toBe(
      DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE
    )
  })

  it('restores the last valid local choice', async () => {
    secureStore.getItemAsync
      .mockResolvedValueOnce('workspace-write')
      .mockResolvedValueOnce('manual')

    await expect(loadRuntimePermissionMode()).resolves.toBe('workspace-write')
    await expect(loadRuntimeCommandApprovalMode()).resolves.toBe('manual')
  })

  it('stores a changed choice on this device', async () => {
    secureStore.setItemAsync.mockResolvedValue(undefined)

    await saveRuntimePermissionMode('read-only')
    await saveRuntimeCommandApprovalMode('automatic')

    expect(secureStore.setItemAsync).toHaveBeenCalledWith(
      'wegent.mobile.runtime-permission-mode.v1',
      'read-only',
      { keychainAccessible: 'when-unlocked-this-device-only' }
    )
    expect(secureStore.setItemAsync).toHaveBeenCalledWith(
      'wegent.mobile.runtime-command-approval.v1',
      'automatic',
      { keychainAccessible: 'when-unlocked-this-device-only' }
    )
  })

  it('isolates grants by account and device across switches and restarts', async () => {
    const values = new Map<string, string>([
      ['wegent.mobile.runtime-command-approval.v1', 'automatic'],
      ['wegent.mobile.runtime-permission-mode.v1', 'workspace-write'],
    ])
    secureStore.getItemAsync.mockImplementation(async key => values.get(key) ?? null)
    secureStore.setItemAsync.mockImplementation(async (key, value) => {
      values.set(key, value)
    })
    let state!: ReturnType<typeof useRuntimePermissionPreference>
    function Harness({ scope }: { scope: string }) {
      state = useRuntimePermissionPreference(scope)
      return null
    }
    let renderer: ReactTestRenderer | undefined
    const select = async (scope: string) =>
      act(async () => {
        const element = React.createElement(Harness, { scope })
        if (renderer) renderer.update(element)
        else renderer = create(element)
      })
    for (const cycle of [1, 2]) {
      await select('account-a/device-a')
      if (cycle === 1) {
        expect(state.commandApproval).toBe('ai')
        await act(() => {
          state.selectPermissionMode('full-access')
          state.selectCommandApproval('automatic')
        })
      }
      expect(state.permissionMode).toBe('full-access')
      expect(state.commandApproval).toBe('automatic')
      for (const scope of ['account-a/device-b', 'account-b/device-a']) {
        await select(scope)
        expect(state.permissionMode).toBe('workspace-write')
        expect(state.commandApproval).toBe('ai')
      }
      await act(() => renderer!.unmount())
      renderer = undefined
    }
  })

  it('does not widen permissions when a scoped preference is corrupt', async () => {
    secureStore.getItemAsync.mockResolvedValue('corrupt')
    expect(await loadRuntimePermissionMode('account/device')).toBe('read-only')
    expect(await loadRuntimeCommandApprovalMode('account/device')).toBe('manual')
  })

  it('does not let delayed initial hydration overwrite an earlier user selection', async () => {
    let resolvePermission!: (value: string | null) => void
    let resolveApproval!: (value: string | null) => void
    secureStore.getItemAsync
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolvePermission = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveApproval = resolve
          })
      )
    secureStore.setItemAsync.mockResolvedValue(undefined)

    let state!: ReturnType<typeof useRuntimePermissionPreference>
    function Harness() {
      state = useRuntimePermissionPreference()
      return null
    }
    let renderer!: ReactTestRenderer
    await act(() => {
      renderer = create(React.createElement(Harness))
    })

    await act(() => {
      state.selectPermissionMode('read-only')
      state.selectCommandApproval('manual')
    })

    await act(async () => {
      resolvePermission('workspace-write')
      resolveApproval('automatic')
    })

    expect(state.permissionMode).toBe('read-only')
    expect(state.commandApproval).toBe('manual')
    await act(() => renderer.unmount())
  })
})
