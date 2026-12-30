import { WEWORK_APP_PATH } from './dsh-app-route.js'
import { harnessAppInstallationIdFromPath } from '../shared/smart-app-route.js'

/** Each renderer retains an installation once, regardless of its tab count. */
export class SmartAppWindows {
  private readonly windows = new Map<string, Set<number>>()
  private readonly apps = new Map<number, Set<string>>()

  // loadURL can resolve before the destination's React session subscribes.
  reserve(windowId: number, target: URL): void {
    const path = target.pathname.startsWith(WEWORK_APP_PATH + '/')
      ? target.pathname.slice(WEWORK_APP_PATH.length)
      : target.pathname
    const installationId = harnessAppInstallationIdFromPath(path)
    if (installationId) this.retain(windowId, installationId)
  }

  returnPinned(sourceId: number, mainId: number, tabs: unknown): void {
    const owned = this.apps.get(sourceId)
    if (!owned || !Array.isArray(tabs)) return
    for (const tab of tabs) {
      if (tab?.kind === 'smart_app' && !tab.windowLabel && owned.has(tab.installationId))
        this.retain(mainId, tab.installationId)
    }
  }

  retain(windowId: number, installationId: string): void {
    const owners = this.windows.get(installationId) ?? new Set<number>()
    owners.add(windowId)
    this.windows.set(installationId, owners)
    const ids = this.apps.get(windowId) ?? new Set<string>()
    ids.add(installationId)
    this.apps.set(windowId, ids)
  }

  unused(installationId: string): boolean {
    return !this.windows.has(installationId)
  }

  // A reloaded renderer keeps its WebContents ID but may restore a different
  // set of tabs. Keep surviving leases throughout the handoff.
  restore(windowId: number, ids: ReadonlySet<string>): string[] {
    for (const id of ids) this.retain(windowId, id)
    const unused: string[] = []
    for (const id of this.apps.get(windowId) ?? []) {
      if (!ids.has(id) && this.release(windowId, id)) unused.push(id)
    }
    return unused
  }

  release(windowId: number, installationId: string): boolean {
    const owners = this.windows.get(installationId)
    if (!owners?.delete(windowId)) return false
    const ids = this.apps.get(windowId)
    ids?.delete(installationId)
    if (!ids?.size) this.apps.delete(windowId)
    if (owners.size) return false
    this.windows.delete(installationId)
    return true
  }

  close(windowId: number): string[] {
    return this.restore(windowId, new Set())
  }
}
