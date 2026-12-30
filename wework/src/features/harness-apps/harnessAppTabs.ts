import type { HarnessAppInstallation } from '@/api/local/harnessApps'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { workspaceTabForRoute } from '@/features/workspace-tabs/workspaceDisplayTabs'
import { getHarnessAppTabState, updateHarnessAppTabState } from './harnessAppLaunchState'

export function harnessAppKey(installationId: string): string {
  return `harness-${installationId}`
}

export function harnessAppRoute(installationId: string): string {
  return `/app/${encodeURIComponent(harnessAppKey(installationId))}`
}

export function registerHarnessAppTab(installation: HarnessAppInstallation): string {
  const key = harnessAppKey(installation.id)
  if (!installation.webUrl) throw new Error('Harness app is not running')
  const { launch } = getHarnessAppTabState(installation.id)
  if (launch?.status === 'stopped') return key
  updateHarnessAppTabState(installation.id, {
    installation,
    launch: installation.state === 'running' && launch?.status === 'failed' ? null : launch,
  })
  return key
}

export function unregisterHarnessAppTab(installationId: string): void {
  updateHarnessAppTabState(installationId, { installation: null })
}

export function resolveRunningHarnessAppInstallation(key: string): HarnessAppInstallation | null {
  if (!key.startsWith('harness-')) return null
  return getHarnessAppTabState(key.slice('harness-'.length)).installation
}

export function openHarnessAppTab(
  workspaceTabs: WorkspaceTabsContextValue,
  installation: HarnessAppInstallation
): void {
  const contentRoute = harnessAppRoute(installation.id)
  const existing = workspaceTabForRoute(workspaceTabs.tabs, contentRoute)
  if (existing) workspaceTabs.selectTab(existing.id)
  else
    workspaceTabs.openTab('auxiliary', { title: installation.manifest.displayName, contentRoute })
}

/**
 * Route scope for the decision router. It carries the installation id and a
 * random suffix so concurrent launches never share a route, and it never
 * embeds anything the user typed.
 */
export function harnessAppDecisionScope(installationId: string): string {
  return `smart-app:${installationId}:${crypto.randomUUID()}`
}
