import { useCallback, useSyncExternalStore } from 'react'
import type { HarnessAppInstallation } from '@/api/local/harnessApps'

export interface HarnessAppLaunchState {
  status: 'starting' | 'failed'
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

export function failHarnessAppLaunch(installationId: string, error: string): void {
  const current = getHarnessAppTabState(installationId).launch
  if (!current) return
  updateHarnessAppTabState(installationId, { launch: { ...current, status: 'failed', error } })
}

export function completeHarnessAppLaunch(installation: HarnessAppInstallation): void {
  updateHarnessAppTabState(installation.id, { installation, launch: null })
}

export function harnessAppInstallationIdFromPath(path: string): string | null {
  const match = path.match(/^\/app\/harness-([^/]+)$/)
  return match ? decodeURIComponent(match[1]) : null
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
