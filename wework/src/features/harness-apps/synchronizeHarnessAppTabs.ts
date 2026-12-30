import { harnessAppsApi } from '@/api/local/harnessApps'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import {
  workspaceAppInstallations,
  workspaceTabForId,
} from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import type { RightWorkspaceBrowserTab } from '@/components/layout/workspace-panels/RightWorkspacePanel.types'
import { notifyHarnessAppsStopped } from './harnessAppInstallationsChanged'
import {
  harnessAppInstallationIdFromPath,
  resumeHarnessAppTab,
  updateHarnessAppTabState,
} from './harnessAppLaunchState'
import { releaseUnusedRuntimes, runHarnessAppRuntimeOperation } from './harnessAppRuntimeOperations'

function updateWindow(
  installationId: string,
  action: 'retain' | 'release' | 'release-preview',
  previewId?: string
) {
  return runHarnessAppRuntimeOperation(installationId, async () => {
    const update = window.weworkElectronLifecycle?.smartAppWindow
    if (!update) throw new Error('Smart app window tracking is unavailable')
    if (action === 'retain') {
      await update(action, installationId)
      return
    }
    if (!(await update(action, installationId, previewId))) return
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
    const targets = releaseTabs ? claimed.filter(id => !owner?.has(id)) : claimed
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

/** The current renderer owns one set, even across account/session replacement. */
let current: ReadonlySet<string> | undefined
let owner: ReadonlySet<string> | undefined

export function observeHarnessAppTabs(onStopped?: (id: string) => void) {
  if (!isElectronRuntime()) return
  const label = getDesktopWindowLabel()
  if (label !== 'main' && !label.startsWith('workspace-')) return
  const session = new Set<string>()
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
  const synchronize = (next: ReadonlySet<string>, activeId: string | null, received = false) => {
    if (owner !== session) return
    if (activeId) session.add(activeId)
    if (current === next && !received) return
    if (!current) {
      const restore = window.weworkElectronLifecycle?.restoreSmartAppWindows
      if (!restore) {
        console.error('[Wework] Smart app window tracking is unavailable')
        return
      }
      current = next
      void restore([...next], activeId).catch(error => {
        console.error('[Wework] Smart app window restore failed', error)
      })
      return
    }
    // A passive pin is not a launch. An explicit transfer can arrive after
    // preferences already added the tab, but before the source releases it.
    if (activeId && (received || !current.has(activeId))) void updateWindow(activeId, 'retain')
    const removed: string[] = []
    for (const id of current) {
      if (next.has(id)) continue
      session.delete(id)
      updateHarnessAppTabState(id, { installation: null, launch: null })
      removed.push(id)
    }
    current = next
    if (removed.length === 1) void updateWindow(removed[0], 'release')
    else if (removed.length) stopUnused(removed, true)
  }
  return {
    update(tabs: WorkspaceTab[], activeTabId: string, received = false) {
      const next = workspaceAppInstallations(tabs)
      const route = next.size ? workspaceTabForId(tabs, activeTabId)?.contentRoute : undefined
      if (received && route) resumeHarnessAppTab(route)
      synchronize(
        next,
        route ? harnessAppInstallationIdFromPath(route.split(/[?#]/, 1)[0]) : null,
        received
      )
    },
    dispose() {
      unsubscribeStop?.()
      unsubscribe?.()
      if (owner !== session) return
      synchronize(new Set(), null)
      owner = undefined
    },
  }
}
