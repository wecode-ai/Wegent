import { WEWORK_APP_PATH } from './dsh-app-route.js'
import { harnessAppInstallationIdFromPath } from '../shared/smart-app-route.js'
import type { ClaimReturnedPins, ReturnedAppPin } from './fixed-workspace-window-restore.js'

/** Each renderer retains an installation once, regardless of its tab count. */
export class SmartAppWindows {
  private readonly windows = new Map<string, Set<number>>()
  private readonly apps = new Map<number, Map<string, ReturnedAppPin | undefined>>()
  // Only secondary pins from the initial detached-window snapshot can be
  // present without ever participating in the running canvas.
  private readonly unvisited = new Map<number, Map<string, string>>()
  // Development previews share a process, but are not canvas capture targets.
  private readonly previews = new Map<number, Map<string, Set<string>>>()
  private readonly previewWindows = new Map<string, Set<number>>()
  private readonly pending = new Set<string>()
  private readonly cleaning = new Set<string>()
  private readonly stopped = new Map<number, Set<string>>()
  private mainReady = false
  private restoringWindows = false

  constructor(
    private readonly notifyStopped?: (owner: number, id: string, views: string[]) => void
  ) {}

  // The requesting renderer may disappear before its stop response arrives.
  stopOwners(id: string): void {
    const owners = this.windows.get(id)
    const previews = this.stopPreviews(id)
    for (const owner of new Set([...(owners ?? []), ...previews.keys()])) {
      // A pinned tab survives the stop, but it no longer owns a runtime.
      if (owners?.has(owner)) {
        this.release(owner, id, true)
        this.markStopped(owner, id)
      }
      this.notifyStopped?.(owner, id, previews.get(owner) ?? [])
    }
  }

  // The primary renderer is the cleanup consumer. During a Core restart it
  // can subscribe either before or after the pinned windows are recreated.
  beginRestore(): void {
    this.setMainReady(false)
    this.restoringWindows = true
  }

  async finishRestore(restoreWindows: () => Promise<void>): Promise<boolean> {
    if (!this.restoringWindows) return false
    await restoreWindows()
    this.restoringWindows = false
    return true
  }

  setMainReady(ready: boolean): void {
    this.mainReady = ready
    if (!ready) {
      // An interrupted renderer may have received the event without finishing it.
      for (const id of this.cleaning) this.pending.add(id)
      this.cleaning.clear()
    }
  }

  takeUnused(ids: readonly string[]): string[] {
    for (const id of ids) if (this.unused(id)) this.pending.add(id)
    if (!this.mainReady || this.restoringWindows || !this.pending.size) return []
    const unused = [...this.pending]
    for (const id of unused) this.cleaning.add(id)
    this.pending.clear()
    return unused
  }

  cleaningUnused(id: string): boolean {
    return this.cleaning.has(id) && this.unused(id)
  }

  claimCleanup(id: string): boolean {
    if (!this.unused(id)) return false
    if (!this.mainReady || this.restoringWindows) {
      this.pending.add(id)
      return false
    }
    this.cleaning.add(id)
    return true
  }

  cleaned(id: string): boolean {
    return this.cleaning.delete(id)
  }

  async stopUnused(
    ids: readonly string[],
    stop: (id: string) => Promise<void>,
    progress?: (completed: string[], stopped: string[]) => void,
    releasingWindow?: number
  ) {
    const batch = [...new Set(ids)]
    const stopped: string[] = []
    const completed: string[] = []
    let reported = 0
    let scheduled: NodeJS.Immediate | undefined
    // Start together for one registry transaction. Only send progress when a
    // slower route is still pending after the other apps have settled.
    const results = await Promise.allSettled(
      batch.map(async id => {
        const claimed =
          releasingWindow === undefined
            ? this.cleaningUnused(id)
            : this.release(releasingWindow, id) && this.claimCleanup(id)
        try {
          if (claimed) {
            await stop(id)
            if (this.cleaned(id)) stopped.push(id)
          }
        } finally {
          // Failure ends this operation's lock, but leaves its routes pending.
          if (progress && batch.length > 1) {
            completed.push(id)
            scheduled ??= setImmediate(() => {
              scheduled = undefined
              progress(completed.splice(0), stopped.slice(reported))
              reported = stopped.length
            })
          }
        }
      })
    )
    if (scheduled) clearImmediate(scheduled)
    const failed = batch.filter((_, i) => results[i].status === 'rejected')
    return { stopped, failed }
  }

  // A catalog refresh may already be waiting for the Web Lock when the stop
  // event is sent. Block that launch until the receiving tab handles the stop.
  markStopped(windowId: number, id: string): void {
    const ids = this.stopped.get(windowId) ?? new Set<string>()
    ids.add(id)
    this.stopped.set(windowId, ids)
  }

  canStart(windowId: number, id: string): boolean {
    return !this.stopped.get(windowId)?.has(id)
  }

  retainForLaunch(windowId: number, id: string, tabId?: string): 'owned' | 'acquired' | null {
    if (!this.canStart(windowId, id)) return null
    const pins = this.unvisited.get(windowId)
    if (tabId && pins?.get(tabId) === id) {
      pins.delete(tabId)
      if (!pins.size) this.unvisited.delete(windowId)
    }
    if (this.windows.get(id)?.has(windowId)) return 'owned'
    this.retain(windowId, id)
    return 'acquired'
  }

  abandonLaunch(windowId: number, id: string): void {
    // A concurrent explicit stop still needs its acknowledgement.
    if (this.windows.get(id)?.has(windowId)) this.release(windowId, id)
  }

  confirmStop(windowId: number, id: string): boolean {
    const ids = this.stopped.get(windowId)
    if (!ids?.delete(id)) return false
    if (!ids.size) this.stopped.delete(windowId)
    return true
  }

  owners(id: string): ReadonlySet<number> | undefined {
    return this.windows.get(id)
  }

  // loadURL can resolve before the destination's React session subscribes.
  reserve(windowId: number, target: URL, additionalRoutes?: readonly string[]): void {
    this.reserveRoute(windowId, target, true)
    for (const route of additionalRoutes ?? [])
      this.reserveRoute(windowId, new URL(route, target), false)
  }

  private reserveRoute(windowId: number, target: URL, active: boolean): void {
    const path = target.pathname.startsWith(WEWORK_APP_PATH + '/')
      ? target.pathname.slice(WEWORK_APP_PATH.length)
      : target.pathname
    const installationId = harnessAppInstallationIdFromPath(path)
    // A background pin is only a route unless a Core restart interrupted its owner.
    if (!installationId) return
    if (active || this.pending.has(installationId)) return this.retain(windowId, installationId)
    const tabId = target.searchParams.get('workspaceTab')
    if (!tabId) return
    const pins = this.unvisited.get(windowId) ?? new Map<string, string>()
    pins.set(tabId, installationId)
    this.unvisited.set(windowId, pins)
  }

  returnPinned(
    sourceId: number,
    mainId: number,
    returnedApps: ReadonlyMap<string, ClaimReturnedPins>
  ): void {
    const owned = this.apps.get(sourceId)
    if (!owned) return
    for (const [id, claim] of returnedApps) {
      if (!owned.has(id)) continue
      const pin = claim(this.apps.get(mainId)?.get(id), this.unvisited.get(sourceId))
      if (pin) this.retain(mainId, id, pin)
    }
  }

  retain(windowId: number, installationId: string, pin?: ReturnedAppPin): void {
    this.confirmStop(windowId, installationId)
    this.pending.delete(installationId)
    this.cleaning.delete(installationId)
    const owners = this.windows.get(installationId) ?? new Set<number>()
    owners.add(windowId)
    this.windows.set(installationId, owners)
    const ids = this.apps.get(windowId) ?? new Map<string, ReturnedAppPin | undefined>()
    ids.set(installationId, pin ?? ids.get(installationId))
    this.apps.set(windowId, ids)
  }

  unused(installationId: string): boolean {
    return !this.windows.has(installationId) && !this.previewWindows.has(installationId)
  }

  retainPreview(windowId: number, id: string, view: string): void {
    const apps = this.previews.get(windowId) ?? new Map<string, Set<string>>()
    const views = apps.get(id) ?? new Set<string>()
    if (views.has(view)) return
    views.add(view)
    apps.set(id, views)
    this.previews.set(windowId, apps)
    const windows = this.previewWindows.get(id) ?? new Set<number>()
    windows.add(windowId)
    this.previewWindows.set(id, windows)
    this.pending.delete(id)
    this.cleaning.delete(id)
  }

  releasePreview(windowId: number, id: string, view: string): boolean {
    const apps = this.previews.get(windowId)
    const views = apps?.get(id)
    if (!apps || !views?.delete(view)) return false
    if (!views.size) {
      apps.delete(id)
      const windows = this.previewWindows.get(id)
      windows?.delete(windowId)
      if (!windows?.size) this.previewWindows.delete(id)
    }
    if (!apps.size) this.previews.delete(windowId)
    return this.unused(id)
  }

  exclusivePreview(windowId: number, id: string, view: string): boolean {
    return (
      !this.windows.has(id) &&
      this.previewWindows.get(id)?.size === 1 &&
      this.previews.get(windowId)?.get(id)?.size === 1 &&
      this.previews.get(windowId)?.get(id)?.has(view) === true
    )
  }

  // Invalidate the exact views before another launch can reuse this installation.
  stopPreviews(id: string): Map<number, string[]> {
    const stopped = new Map<number, string[]>()
    for (const windowId of this.previewWindows.get(id) ?? []) {
      const apps = this.previews.get(windowId)
      const views = apps?.get(id)
      if (!apps || !views) continue
      stopped.set(windowId, [...views])
      apps.delete(id)
      if (!apps.size) this.previews.delete(windowId)
    }
    this.previewWindows.delete(id)
    return stopped
  }

  // A reloaded renderer keeps its WebContents ID but may restore a different
  // set of tabs. Keep surviving leases throughout the handoff.
  restore(windowId: number, ids: ReadonlySet<string>, activeId: string | null): string[] {
    this.stopped.delete(windowId)
    if (activeId && ids.has(activeId)) this.retain(windowId, activeId)
    const unused: string[] = []
    for (const id of this.apps.get(windowId)?.keys() ?? []) {
      if (!ids.has(id) && this.release(windowId, id, true)) unused.push(id)
    }
    for (const [id, views] of this.previews.get(windowId) ?? []) {
      for (const view of views) if (this.releasePreview(windowId, id, view)) unused.push(id)
    }
    return unused
  }

  release(windowId: number, installationId: string, force = false): boolean {
    // A tab release can still be queued when a live pin arrives, even before
    // the receiving renderer has processed the saved preferences.
    const ids = this.apps.get(windowId)
    if (!force && ids?.get(installationId)?.isPinned()) return false
    this.confirmStop(windowId, installationId)
    const owners = this.windows.get(installationId)
    if (!owners?.delete(windowId)) return false
    ids?.delete(installationId)
    if (!ids?.size) this.apps.delete(windowId)
    if (owners.size) return false
    this.windows.delete(installationId)
    return this.unused(installationId)
  }

  close(windowId: number): string[] {
    this.unvisited.delete(windowId)
    return this.restore(windowId, new Set(), null)
  }
}
