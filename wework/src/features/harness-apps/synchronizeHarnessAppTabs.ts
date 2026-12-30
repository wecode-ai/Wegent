import { harnessAppsApi } from '@/api/local/harnessApps'
import { createLocalAppServices } from '@/api/local/localServices'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { workspaceAppInstallations } from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import { notifyHarnessAppInstallationsChanged } from './harnessAppInstallationsChanged'
import { getHarnessAppTabState, updateHarnessAppTabState } from './harnessAppLaunchState'
import { releaseHarnessAppRoutes } from './harnessAppRoutes'
import { runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

function updateWindow(
  installationId: string,
  action: 'retain' | 'release' | 'unused',
  stopped = false
) {
  return runHarnessAppRuntimeOperation(installationId, async () => {
    const update = window.weworkElectronLifecycle?.smartAppWindow
    if (!update) throw new Error('Smart app window tracking is unavailable')
    const unused = await update(action, installationId)
    if (action === 'retain' || !unused || stopped) return
    // Only the last window can take the host's shared route handles.
    const services = createLocalAppServices()
    try {
      await harnessAppsApi.stop(installationId)
    } finally {
      await releaseHarnessAppRoutes(
        installationId,
        services.localHarnessModelApi,
        services.localDecisionRouterApi
      )
    }
    notifyHarnessAppInstallationsChanged({ type: 'stopped', installationId })
  }).catch(error => {
    console.error('[Wework] Smart app window transition failed', action, installationId, error)
  })
}

/** The current renderer owns one set, even across account/session replacement. */
let current: ReadonlySet<string> | undefined
let owner: object | undefined

export function observeHarnessAppTabs() {
  if (!isElectronRuntime()) return
  const label = getDesktopWindowLabel()
  if (label !== 'main' && !label.startsWith('workspace-')) return
  const session = {}
  owner = session
  const unsubscribe =
    label === 'main'
      ? window.weworkElectronLifecycle?.onSmartAppsUnused?.(ids => {
          // A native window close can destroy its renderer without a tab action.
          // Recheck under the same lock in case another window has since opened.
          for (const id of ids) void updateWindow(id, 'unused')
        })
      : undefined
  const synchronize = (next: ReadonlySet<string>) => {
    if (owner !== session || current === next) return
    if (!current) {
      const restore = window.weworkElectronLifecycle?.restoreSmartAppWindows
      if (!restore) {
        console.error('[Wework] Smart app window tracking is unavailable')
        return
      }
      current = next
      void restore([...next]).catch(error => {
        console.error('[Wework] Smart app window restore failed', error)
      })
      return
    }
    for (const id of next) {
      if (!current.has(id)) void updateWindow(id, 'retain')
    }
    for (const id of current) {
      if (next.has(id)) continue
      const stopped = getHarnessAppTabState(id).launch?.status === 'stopped'
      updateHarnessAppTabState(id, { installation: null, launch: null })
      void updateWindow(id, 'release', stopped)
    }
    current = next
  }
  return {
    update: (tabs: WorkspaceTab[]) => synchronize(workspaceAppInstallations(tabs)),
    dispose() {
      unsubscribe?.()
      if (owner !== session) return
      synchronize(new Set())
      owner = undefined
    },
  }
}
