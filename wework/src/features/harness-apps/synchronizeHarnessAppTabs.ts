import { harnessAppsApi } from '@/api/local/harnessApps'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import type { WorkspaceAppTabs } from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import type { RightWorkspaceBrowserTab } from '@/components/layout/workspace-panels/RightWorkspacePanel.types'
import { notifyHarnessAppsStopped } from './harnessAppInstallationsChanged'
import {
  getHarnessAppTabState,
  harnessAppInstallationIdFromPath,
  resumeHarnessAppTab,
  updateHarnessAppTabState,
} from './harnessAppLaunchState'
import { releaseUnusedRuntimes, runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

// A source can close as soon as the destination accepts its tab, even while
// a previous close and the new retain are both waiting for the Web Lock.
const incoming = new Map<string, object>()

function updateWindow(
  installationId: string,
  action: 'retain' | 'receive' | 'release-preview' | 'release',
  detail?: string
) {
  const receipt = action === 'receive' ? {} : undefined
  if (receipt) incoming.set(installationId, receipt)
  const clearReceipt = () => {
    if (receipt && incoming.get(installationId) === receipt) incoming.delete(installationId)
  }
  return runHarnessAppRuntimeOperation(installationId, async () => {
    clearReceipt()
    // A normal reopen still needs to release its previous model routes.
    if (action === 'release' && incoming.has(installationId) && !canRelease(installationId)) return
    const update = window.weworkElectronLifecycle?.smartAppWindow
    if (!update) throw new Error('Smart app window tracking is unavailable')
    if (action === 'retain' || action === 'receive') {
      await update('retain', installationId, detail)
      return
    }
    if (!(await update(action, installationId, detail))) return
    // The last tab may destroy its renderer immediately. The primary window
    // owns cleanup and acknowledges it only after both operations finish.
    await harnessAppsApi.stop(installationId, 'unused')
    if (await update('cleaned', installationId)) notifyHarnessAppsStopped([installationId])
  }).catch(error => {
    clearReceipt()
    console.error('[Wework] Smart app window transition failed', action, installationId, error)
  })
}

// Partial closes leave the installation running. Keep the same per-app
// ordering as retain/release and send one delta for locks granted together.
function forgetClosedTabs(closed: ReadonlyMap<string, string[]>) {
  void releaseUnusedRuntimes([...closed.keys()], async ids => {
    const forget = window.weworkElectronLifecycle?.forgetSmartAppTabs
    if (!forget) throw new Error('Smart app window tracking is unavailable')
    await forget(ids.map(id => [id, closed.get(id)!]))
  }).catch(error => console.error('[Wework] Cannot release closed tab identities', error))
}

type ClosePreviews = (views: ReadonlyMap<string, RightWorkspaceBrowserTab>) => void
const previewClosers = new Map<string, { tab: RightWorkspaceBrowserTab; close: ClosePreviews }>()

export function trackHarnessAppPreview(
  viewId: string,
  tab: RightWorkspaceBrowserTab,
  close: ClosePreviews
) {
  previewClosers.set(viewId, { tab, close })
}

export function releaseHarnessAppPreview(preview: { installationId: string; viewId: string }) {
  previewClosers.delete(preview.viewId)
  return updateWindow(preview.installationId, 'release-preview', preview.viewId)
}

// Native window closure and closing several tabs share a single host transaction.
function stopUnused(ids: string[], releaseTabs = false) {
  void releaseUnusedRuntimes(ids, async (claimed, finish) => {
    const stop = window.weworkElectronLifecycle?.stopUnusedSmartApps
    if (!stop) throw new Error('Smart app window tracking is unavailable')
    // Only an actual reopen cancels a queued release. A preference update
    // can put an unvisited pin at the same route while this lock is busy.
    const targets = releaseTabs ? claimed.filter(canRelease) : claimed
    if (!targets.length) return
    const pending = new Set(targets)
    if (targets.length !== claimed.length) finish(claimed.filter(id => !pending.has(id)))
    const { stopped, failed } = await stop(targets, releaseTabs, (completed, cleaned) => {
      notifyHarnessAppsStopped(cleaned.filter(id => pending.has(id)))
      finish(completed.filter(id => pending.delete(id)))
    })
    // The final reply also covers progress delivered late or during navigation.
    notifyHarnessAppsStopped(stopped.filter(id => pending.has(id)))
    if (failed.length) throw new Error(`Failed to stop ${failed.length} unused Smart apps`)
  }).catch(error => console.error('[Wework] Smart app cleanup failed', error))
}

/** The current renderer owns one projection, even across account/session replacement. */
let current: WorkspaceAppTabs | undefined
let owner: object | undefined

function isStopped(id: string) {
  return getHarnessAppTabState(id).launch?.status === 'stopped'
}

export function mountedHarnessAppTabId(id: string) {
  return current?.get(id)?.mountedTabId
}

function canRelease(id: string) {
  return !mountedHarnessAppTabId(id) || isStopped(id)
}

export function observeHarnessAppTabs(onStopped?: (id: string) => void) {
  if (!isElectronRuntime()) return
  const label = getDesktopWindowLabel()
  if (label !== 'main' && !label.startsWith('workspace-')) return
  const session = {}
  owner = session
  const unsubscribeStop = window.weworkElectronLifecycle?.onSmartAppStopped?.((id, previewIds) => {
    const groups = new Map<ClosePreviews, Map<string, RightWorkspaceBrowserTab>>()
    for (const view of previewIds) {
      const entry = previewClosers.get(view)
      if (!entry) continue
      previewClosers.delete(view)
      const group = groups.get(entry.close) ?? new Map<string, RightWorkspaceBrowserTab>()
      group.set(view, entry.tab)
      groups.set(entry.close, group)
    }
    for (const [close, views] of groups) close(views)
    if (!current?.has(id)) return
    // A delayed explicit stop must not close a newly started canvas.
    void runHarnessAppRuntimeOperation(id, async () => {
      if (owner !== session || !current?.has(id)) return
      const result = await window.weworkElectronLifecycle?.smartAppWindow?.('confirm-stop', id)
      if (!result || owner !== session || !current?.has(id)) return
      onStopped?.(id)
      if (result === 'stopped') notifyHarnessAppsStopped([id])
    }).catch(error => console.error('[Wework] Cannot synchronize stopped Smart app', error))
  })
  const unsubscribe =
    label === 'main'
      ? window.weworkElectronLifecycle?.onSmartAppsUnused?.(ids => stopUnused(ids))
      : undefined
  const synchronize = (
    next: WorkspaceAppTabs,
    active?: WorkspaceTab,
    entry?: 'receive' | 'visit',
    closing?: ReadonlyMap<string, string[]>
  ) => {
    if (owner !== session) return
    const route = next.size ? active?.contentRoute : undefined
    const activeId = route ? harnessAppInstallationIdFromPath(route.split(/[?#]/, 1)[0]) : null
    // The session reuses this private index when only the active tab changes.
    const visited = activeId && next.get(activeId)
    if (visited && active) visited.mountedTabId = active.id
    if (!current) {
      const restore = window.weworkElectronLifecycle?.restoreSmartAppWindows
      if (!restore) {
        console.error('[Wework] Smart app window tracking is unavailable')
        return
      }
      current = next
      void restore(
        Array.from(next, ([id, app]) => [id, [...app.tabIds]]),
        activeId && active ? active.id : null
      ).catch(error => console.error('[Wework] Smart app window restore failed', error))
      return
    }
    // A passive pin is not a launch. An explicit transfer can arrive after
    // preferences already added the tab, but before the source releases it.
    if (activeId && active) {
      if (entry === 'receive') {
        void updateWindow(activeId, 'receive', active.id)
        resumeHarnessAppTab(active.contentRoute)
      } else if ((entry || !current.get(activeId)?.tabIds.has(active.id)) && !isStopped(activeId))
        void updateWindow(activeId, 'retain', active.id)
    }
    if (current === next) return
    const removed: string[] = []
    const partial = new Map<string, string[]>()
    for (const id of closing?.keys() ?? current.keys()) {
      const app = current.get(id)
      if (!app) continue
      // A passive pin may own a handoff from another window. When its exact
      // tab leaves, the host checks whether any such handoff is still live.
      const remaining = next.get(id)
      if (remaining?.retained === app.tabIds.size) continue
      const stopped = remaining && isStopped(id)
      if (remaining?.mountedTabId && !stopped) {
        const closed =
          closing?.get(id) ?? [...app.tabIds].filter(tabId => !remaining.tabIds.has(tabId))
        partial.set(id, closed)
        continue
      }
      if (!stopped) updateHarnessAppTabState(id, { installation: null, launch: null })
      removed.push(id)
    }
    current = next
    if (partial.size) forgetClosedTabs(partial)
    if (removed.length === 1) void updateWindow(removed[0], 'release')
    else if (removed.length) stopUnused(removed, true)
  }
  return {
    update: synchronize,
    dispose() {
      unsubscribeStop?.()
      unsubscribe?.()
      if (owner !== session) return
      synchronize(new Map())
      owner = undefined
    },
  }
}
