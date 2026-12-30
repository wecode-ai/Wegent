import { useCallback, useSyncExternalStore } from 'react'
import type { HarnessAppInstallation } from '@/api/local/harnessApps'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { harnessAppInstallationIdFromPath } from '../../../electron/src/shared/smart-app-route'
export { harnessAppInstallationIdFromPath }

export interface HarnessAppLaunchState {
  status: 'starting' | 'failed' | 'stopped'
  error: string | null
  retry: () => void
}

interface HarnessAppTabState {
  launch: HarnessAppLaunchState | null
  installation: HarnessAppInstallation | null
}

const emptyTabState: HarnessAppTabState = { launch: null, installation: null }
const states = new Map<string, HarnessAppTabState>()
const listeners = new Map<string, Set<() => void>>()

export function getHarnessAppTabState(installationId: string): HarnessAppTabState {
  return states.get(installationId) ?? emptyTabState
}

export function updateHarnessAppTabState(
  installationId: string,
  patch: Partial<HarnessAppTabState>
): void {
  const current = getHarnessAppTabState(installationId)
  const next = { ...current, ...patch }
  if (next.launch === current.launch && next.installation === current.installation) return
  if (next.launch || next.installation) states.set(installationId, next)
  else states.delete(installationId)
  listeners.get(installationId)?.forEach(listener => listener())
}

export function beginHarnessAppLaunch(installationId: string, retry: () => void): void {
  updateHarnessAppTabState(installationId, {
    launch: {
      status: 'starting',
      error: null,
      retry,
    },
  })
}

// Stopping an installation leaves pinned tabs in place. They must not start the
// runtime again when a sibling closes or the model catalog refreshes.
export function stopHarnessAppTabs(
  installationId: string,
  closeTabs: WorkspaceTabsContextValue['closeTabs'],
  beforeResume: () => void
): void {
  const stopped: HarnessAppLaunchState = {
    status: 'stopped',
    error: null,
    retry: () => {
      if (getHarnessAppTabState(installationId).launch === stopped) {
        beforeResume()
        updateHarnessAppTabState(installationId, { launch: null, installation: null })
      }
    },
  }
  updateHarnessAppTabState(installationId, {
    launch: listeners.has(installationId) ? stopped : null,
    installation: null,
  })
  closeTabs(
    tab => harnessAppInstallationIdFromPath(tab.contentRoute.split(/[?#]/, 1)[0]) === installationId
  )
}

export function resumeHarnessAppTab(contentRoute: string): void {
  if (!contentRoute.startsWith('/app/harness-')) return
  const id = harnessAppInstallationIdFromPath(
    new URL(contentRoute, window.location.origin).pathname
  )
  if (!id) return
  const { launch } = getHarnessAppTabState(id)
  if (launch?.status === 'stopped') launch.retry()
}

export function failHarnessAppLaunch(installationId: string, error: string): void {
  const current = getHarnessAppTabState(installationId).launch
  if (!current) return
  updateHarnessAppTabState(installationId, { launch: { ...current, status: 'failed', error } })
}

export function completeHarnessAppLaunch(installation: HarnessAppInstallation): void {
  updateHarnessAppTabState(installation.id, { installation, launch: null })
}

export function subscribeHarnessAppTab(installationId: string, listener: () => void) {
  const subscribers = listeners.get(installationId) ?? new Set()
  listeners.set(installationId, subscribers)
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
    if (!subscribers.size) listeners.delete(installationId)
  }
}

export function useHarnessAppTabState(installationId: string | null): HarnessAppTabState {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!installationId) return () => undefined
      return subscribeHarnessAppTab(installationId, listener)
    },
    [installationId]
  )
  return useSyncExternalStore(subscribe, () =>
    installationId ? getHarnessAppTabState(installationId) : emptyTabState
  )
}
