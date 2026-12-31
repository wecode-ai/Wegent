import {
  updateAppPreferences,
  type AppPreferences,
  type FixedWorkspaceTabPreference,
} from '@/desktop/appPreferences'
import type { WorkspaceTab } from './workspaceTabs'
import { harnessAppInstallationIdFromPath } from '../../../electron/src/shared/smart-app-route'
import { namedWorkspaceTab } from './workspaceTabTitles'

export function fixedWorkspaceTabPreference(
  tab: WorkspaceTab,
  pinned?: FixedWorkspaceTabPreference
): FixedWorkspaceTabPreference {
  const installationId = harnessAppInstallationIdFromPath(tab.contentRoute.split(/[?#]/, 1)[0])
  if (installationId) {
    // Moving a pin changes its window, not the name to restore at startup.
    const movingPin =
      pinned?.kind === 'smart_app' &&
      pinned.id === tab.id &&
      pinned.installationId === installationId
    return {
      id: tab.id,
      kind: 'smart_app',
      installationId,
      title: movingPin ? pinned.title : namedWorkspaceTab(tab).title,
    }
  }
  return {
    id: tab.id,
    kind: tab.kind,
    title: tab.title,
    contentRoute: tab.contentRoute,
  }
}

export function fixedWorkspaceTabsPatch(
  fixedWorkspaceTabs: FixedWorkspaceTabPreference[],
  startupWorkspaceTabId: string
): Pick<AppPreferences, 'fixedWorkspaceTabs' | 'startupWorkspaceTabId'> {
  return {
    fixedWorkspaceTabs,
    startupWorkspaceTabId: fixedWorkspaceTabs.some(tab => tab.id === startupWorkspaceTabId)
      ? startupWorkspaceTabId
      : (fixedWorkspaceTabs[0]?.id ?? ''),
  }
}

export function saveFixedWorkspaceTabs(
  fixedWorkspaceTabs: FixedWorkspaceTabPreference[],
  startupWorkspaceTabId: string
): Promise<AppPreferences> {
  return updateAppPreferences(fixedWorkspaceTabsPatch(fixedWorkspaceTabs, startupWorkspaceTabId))
}

export function fixedWorkspaceWindowLabel(tabId: string): string {
  const safeTabId = tabId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'tab'
  return `workspace-${safeTabId}-${crypto.randomUUID()}`
}
