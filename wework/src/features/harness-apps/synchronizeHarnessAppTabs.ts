import { harnessAppsApi } from '@/api/local/harnessApps'
import { createLocalAppServices } from '@/api/local/localServices'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { workspaceAppInstallations } from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import { notifyHarnessAppInstallationsChanged } from './harnessAppInstallationsChanged'
import { updateHarnessAppTabState } from './harnessAppLaunchState'
import { releaseHarnessAppRoutes } from './harnessAppRoutes'
import { runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

function updateWindow(
  installationId: string,
  action: 'retain' | 'release' | 'unused' | 'release-preview',
  previewId?: string
) {
  return runHarnessAppRuntimeOperation(installationId, async () => {
    const update = window.weworkElectronLifecycle?.smartAppWindow
    if (!update) throw new Error('Smart app window tracking is unavailable')
    const unused = await update(action, installationId, previewId)
    if (action === 'retain' || !unused) return
    // The last tab may destroy its renderer immediately. The primary window
    // owns cleanup and acknowledges it only after both operations finish.
    const services = createLocalAppServices()
    await harnessAppsApi.stop(installationId)
    await releaseHarnessAppRoutes(
      installationId,
      services.localHarnessModelApi,
      services.localDecisionRouterApi
    )
    await update('cleaned', installationId)
    notifyHarnessAppInstallationsChanged({ type: 'stopped', installationId })
  }).catch(error => {
    console.error('[Wework] Smart app window transition failed', action, installationId, error)
  })
}

export function releaseHarnessAppPreview(preview: { installationId: string; viewId: string }) {
  return updateWindow(preview.installationId, 'release-preview', preview.viewId)
}

/** The current renderer owns one set, even across account/session replacement. */
let current: ReadonlySet<string> | undefined
let owner: object | undefined

export function observeHarnessAppTabs(onStopped?: (id: string) => void) {
  if (!isElectronRuntime()) return
  const label = getDesktopWindowLabel()
  if (label !== 'main' && !label.startsWith('workspace-')) return
  const session = {}
  owner = session
  const unsubscribeStop = window.weworkElectronLifecycle?.onSmartAppStopped?.(id => {
    // A delayed explicit stop must not close a newly started canvas.
    void runHarnessAppRuntimeOperation(id, async () => {
      const stopped = await window.weworkElectronLifecycle?.smartAppWindow?.('confirm-stop', id)
      if (!stopped || owner !== session || !current?.has(id)) return
      onStopped?.(id)
      notifyHarnessAppInstallationsChanged({ type: 'stopped', installationId: id })
    }).catch(error => console.error('[Wework] Cannot synchronize stopped Smart app', error))
  })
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
      updateHarnessAppTabState(id, { installation: null, launch: null })
      void updateWindow(id, 'release')
    }
    current = next
  }
  return {
    update: (tabs: WorkspaceTab[]) => synchronize(workspaceAppInstallations(tabs)),
    dispose() {
      unsubscribeStop?.()
      unsubscribe?.()
      if (owner !== session) return
      synchronize(new Set())
      owner = undefined
    },
  }
}
