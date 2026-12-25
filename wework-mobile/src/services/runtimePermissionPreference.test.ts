import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const secureStore = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}))

vi.mock('expo-secure-store', () => ({
  ...secureStore,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
}))
vi.mock('./errorAlerts', () => ({ showErrorAlert: vi.fn() }))

import { useRuntimePermissionPreference } from '@/hooks/useRuntimePermissionPreference'
import { showErrorAlert } from './errorAlerts'
import { loadRuntimePermissionPreference } from './runtimePermissionPreference'

describe('runtime permission preference', () => {
  const values = new Map<string, string>()
  const restricted = { permissionMode: 'read-only', commandApproval: 'manual' }
  const scope = 'account-a/device-a'
  let renderer: ReactTestRenderer | undefined
  let state!: ReturnType<typeof useRuntimePermissionPreference>
  function Harness({ target }: { target: string | null }) {
    state = useRuntimePermissionPreference(target)
    return null
  }
  async function select(target: string | null) {
    await act(() => {
      const element = React.createElement(Harness, { target })
      if (renderer) renderer.update(element)
      else renderer = create(element)
    })
  }
  async function unmount() {
    await act(() => renderer?.unmount())
    renderer = undefined
  }
  beforeEach(() => {
    vi.clearAllMocks()
    values.clear()
    secureStore.getItemAsync.mockImplementation(async key => values.get(key) ?? null)
    secureStore.setItemAsync.mockImplementation(async (key, value) => {
      values.set(key, value)
    })
  })
  afterEach(unmount)

  it('applies the desktop defaults only after reading an empty scope', async () => {
    await select(null)
    expect(state).toMatchObject(restricted)
    await act(() => state.selectPermissionMode('full-access', 'automatic'))
    expect(secureStore.setItemAsync).not.toHaveBeenCalled()
    await select(scope)
    expect(state).toMatchObject({ permissionMode: 'full-access', commandApproval: 'ai' })
  })

  it('restores a scoped v1 pair and replaces it with one device-only choice', async () => {
    secureStore.getItemAsync
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('workspace-write')
      .mockResolvedValueOnce('automatic')
    await select(scope)
    expect(state).toMatchObject({ permissionMode: 'workspace-write', commandApproval: 'automatic' })
    await act(() => state.selectPermissionMode('full-access', 'manual'))
    expect(secureStore.setItemAsync).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.any(String),
      { keychainAccessible: 'when-unlocked-this-device-only' }
    )
    expect(await loadRuntimePermissionPreference(scope)).toEqual({
      permissionMode: 'full-access',
      commandApproval: 'manual',
    })
  })

  it('isolates grants by account and device across switches and restarts', async () => {
    values.set('wegent.mobile.runtime-command-approval.v1', 'automatic')
    values.set('wegent.mobile.runtime-permission-mode.v1', 'workspace-write')
    for (const cycle of [1, 2]) {
      await select(scope)
      if (cycle === 1) {
        expect(state.commandApproval).toBe('ai')
        await act(() => state.selectPermissionMode('full-access', 'automatic'))
      }
      expect(state.permissionMode).toBe('full-access')
      expect(state.commandApproval).toBe('automatic')
      for (const target of ['account-a/device-b', 'account-b/device-a']) {
        await select(target)
        expect(state.permissionMode).toBe('workspace-write')
        expect(state.commandApproval).toBe('ai')
      }
      await unmount()
    }
  })

  it.each(['corrupt', '{"permissionMode":"full-access"}', null])(
    'reports corrupt or inaccessible preferences and denies grants (%s)',
    async stored => {
      if (stored === null) secureStore.getItemAsync.mockRejectedValueOnce(new Error('locked'))
      else secureStore.getItemAsync.mockResolvedValueOnce(stored)
      await select(scope)
      expect(state).toMatchObject(restricted)
      expect(showErrorAlert).toHaveBeenCalledOnce()
      expect(secureStore.setItemAsync).not.toHaveBeenCalled()
    }
  )

  it('does not let delayed initial hydration overwrite a user selection', async () => {
    let finish!: (value: string) => void
    secureStore.getItemAsync.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    try {
      await select(scope)
      expect(state).toMatchObject(restricted)
      await act(() => state.selectPermissionMode('full-access', 'manual'))
    } finally {
      await act(() => finish('{"permissionMode":"workspace-write","commandApproval":"automatic"}'))
    }
    expect(state).toMatchObject({ permissionMode: 'full-access', commandApproval: 'manual' })
  })

  it('publishes only the latest successful pair and reports a failed save without granting access', async () => {
    let finish!: () => void
    secureStore.setItemAsync.mockImplementationOnce(async (key, value) => {
      await new Promise<void>(resolve => {
        finish = resolve
      })
      values.set(key, value)
    })
    await select(scope)
    await act(() => state.selectCommandApproval('automatic'))
    try {
      await act(() => state.selectPermissionMode('workspace-write', 'manual'))
      expect(secureStore.setItemAsync).toHaveBeenCalledOnce()
      expect(state).toMatchObject(restricted)
    } finally {
      await act(() => finish())
    }
    const previous = { permissionMode: 'workspace-write', commandApproval: 'manual' }
    expect(state).toMatchObject(previous)
    await act(() => state.selectPermissionMode('workspace-write'))
    expect(secureStore.setItemAsync).toHaveBeenCalledTimes(2)
    secureStore.setItemAsync.mockRejectedValueOnce(new Error('locked'))
    await act(() => state.selectPermissionMode('full-access', 'automatic'))
    expect(state).toMatchObject(restricted)
    expect(showErrorAlert).toHaveBeenCalledOnce()
    expect(await loadRuntimePermissionPreference(scope)).toEqual(previous)
    await act(() => state.selectPermissionMode('full-access', 'manual'))
    expect(state).toMatchObject({ permissionMode: 'full-access', commandApproval: 'manual' })
  })
})
