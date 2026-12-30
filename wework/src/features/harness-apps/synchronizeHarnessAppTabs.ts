import { harnessAppsApi } from '@/api/local/harnessApps'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { workspaceAppInstallations } from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import { notifyHarnessAppInstallationsChanged } from './harnessAppInstallationsChanged'
import { updateHarnessAppTabState } from './harnessAppLaunchState'
import { releaseUnusedRuntimes, runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

function updateWindow(
  installationId: string,
  action: 'retain' | 'release' | 'release-preview',
  previewId?: string
) {
  return runHarnessAppRuntimeOperation(installationId, async () => {
    const update = window.weworkElectronLifecycle?.smartAppWindow
    if (!update) throw new Error('Smart app window tracking is unavailable')
    const unused = await update(action, installationId, previewId)
    if (action === 'retain' || !unused) return
    // The last tab may destroy its renderer immediately. The primary window
    // owns cleanup and acknowledges it only after both operations finish.
    await harnessAppsApi.stop(installationId)
    await update('cleaned', installationId)
    notifyHarnessAppInstallationsChanged({ type: 'stopped', installationId })
  }).catch(error => {
    console.error('[Wework] Smart app window transition failed', action, installationId, error)
  })
}

const previewClosers = new Map<string, () => void>()

export function trackHarnessAppPreview(viewId: string, close: () => void) {
  previewClosers.set(viewId, close)
}

export function releaseHarnessAppPreview(preview: { installationId: string; viewId: string }) {
  previewClosers.delete(preview.viewId)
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
  const unsubscribeStop = window.weworkElectronLifecycle?.onSmartAppStopped?.((id, previewIds) => {
    for (const view of previewIds) {
      const close = previewClosers.get(view)
      previewClosers.delete(view)
      close?.()
    }
    if (!current?.has(id)) return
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
          void releaseUnusedRuntimes(ids, async claimed => {
            const stop = window.weworkElectronLifecycle?.stopUnusedSmartApps
            if (!stop) throw new Error('Smart app window tracking is unavailable')
            const { stopped, failed } = await stop(claimed)
            for (const installationId of stopped)
              notifyHarnessAppInstallationsChanged({ type: 'stopped', installationId })
            if (failed.length) throw new Error(`Failed to stop ${failed.length} unused Smart apps`)
          }).catch(error => console.error('[Wework] Smart app cleanup failed', error))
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
