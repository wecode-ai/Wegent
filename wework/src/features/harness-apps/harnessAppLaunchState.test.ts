import { act, renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { HarnessAppInstallation } from '@/api/local/harnessApps'
import {
  beginHarnessAppLaunch,
  completeHarnessAppLaunch,
  updateHarnessAppTabState,
  useHarnessAppTabState,
} from './harnessAppLaunchState'

test('publishes the runtime URL and clears launch feedback in the same tab update', () => {
  const installation = {
    id: 'memory',
    webUrl: 'http://127.0.0.1:8001',
  } as HarnessAppInstallation
  const unrelatedTab = vi.fn(() => useHarnessAppTabState('another-app'))
  renderHook(unrelatedTab)
  const tab = renderHook(() => useHarnessAppTabState(installation.id))

  act(() => beginHarnessAppLaunch(installation.id, vi.fn()))
  expect(tab.result.current.launch?.status).toBe('starting')
  expect(tab.result.current.installation).toBeNull()

  act(() => completeHarnessAppLaunch(installation))
  expect(tab.result.current).toEqual({ launch: null, installation })

  const restarted = { ...installation, webUrl: 'http://127.0.0.1:8002' }
  act(() => completeHarnessAppLaunch(restarted))
  expect(tab.result.current.installation?.webUrl).toBe(restarted.webUrl)
  expect(unrelatedTab).toHaveBeenCalledOnce()

  act(() => updateHarnessAppTabState(installation.id, { launch: null, installation: null }))
})
