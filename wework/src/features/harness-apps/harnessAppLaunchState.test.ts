import { act, renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { HarnessAppInstallation } from '@/api/local/harnessApps'
import {
  beginHarnessAppLaunch,
  completeHarnessAppLaunch,
  failHarnessAppLaunch,
  updateHarnessAppTabState,
  useHarnessAppTabState,
} from './harnessAppLaunchState'
import { registerHarnessAppTab } from './harnessAppTabs'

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

test('a confirmed running registration supersedes an earlier launch failure', () => {
  const installation = {
    id: 'recovered-app',
    state: 'running',
    webUrl: 'http://127.0.0.1:8003',
  } as HarnessAppInstallation
  const tab = renderHook(() => useHarnessAppTabState(installation.id))

  act(() => {
    beginHarnessAppLaunch(installation.id, vi.fn())
    failHarnessAppLaunch(installation.id, 'Previous launch failed')
  })
  expect(tab.result.current.launch?.status).toBe('failed')

  act(() => {
    registerHarnessAppTab(installation)
  })
  expect(tab.result.current).toEqual({ launch: null, installation })

  act(() => updateHarnessAppTabState(installation.id, { launch: null, installation: null }))
})
