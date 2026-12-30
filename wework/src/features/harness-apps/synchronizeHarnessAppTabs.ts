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

function updateWindow(
  installationId: string,
  action: 'retain' | 'release' | 'release-preview',
  viewId?: string
) {
  return runHarnessAppRuntimeOperation(installationId, async () => {
    const update = window.weworkElectronLifecycle?.smartAppWindow
    if (!update) throw new Error('Smart app window tracking is unavailable')
    if (action === 'retain') {
      await update(action, installationId, viewId)
      return
    }
    if (!(await update(action, installationId, viewId))) return
    // The last tab may destroy its renderer immediately. The primary window
    // owns cleanup and acknowledges it only after both operations finish.
    await harnessAppsApi.stop(installationId, 'unused')
    if (await update('cleaned', installationId)) notifyHarnessAppsStopped([installationId])
  }).catch(error => {
    console.error('[Wework] Smart app window transition failed', action, installationId, error)
  })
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
    const targets = releaseTabs
      ? claimed.filter(id => !current?.get(id)?.mounted || isStopped(id))
      : claimed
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
    entry?: 'receive' | 'visit'
  ) => {
    if (owner !== session) return
    const route = next.size ? active?.contentRoute : undefined
    const activeId = route ? harnessAppInstallationIdFromPath(route.split(/[?#]/, 1)[0]) : null
    if (entry === 'receive' && route) resumeHarnessAppTab(route)
    if (!current) {
      const restore = window.weworkElectronLifecycle?.restoreSmartAppWindows
      if (!restore) {
        console.error('[Wework] Smart app window tracking is unavailable')
        return
      }
      current = next
      void restore([...next.keys()], activeId).catch(error => {
        console.error('[Wework] Smart app window restore failed', error)
      })
      return
    }
    // A passive pin is not a launch. An explicit transfer can arrive after
    // preferences already added the tab, but before the source releases it.
    const pin = label !== 'main' && active?.fixed && entry ? active.id : undefined
    if (activeId && (pin || entry === 'receive' || !current.has(activeId)))
      void updateWindow(activeId, 'retain', pin)
    if (current === next) return
    const removed: string[] = []
    for (const [id, app] of current) {
      // A passive pin may own a handoff from another window. When its exact
      // tab leaves, the host checks whether any such handoff is still live.
      const remaining = next.get(id)
      if (remaining?.retained === app.tabIds.size) continue
      const stopped = remaining && isStopped(id)
      if (remaining?.mounted && !stopped) continue
      if (!stopped) updateHarnessAppTabState(id, { installation: null, launch: null })
      removed.push(id)
    }
    current = next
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
