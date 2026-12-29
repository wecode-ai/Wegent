import type { BrowserOpenTarget } from '../shared/browser-open-target.js'

class Surface {
  mounts = 0
  constructor(private readonly owner: WindowPanes) {}
  readonly isClosed = () => this.owner.closed || this.mounts === 0
}

interface Pane extends BrowserOpenTarget {
  surface: Surface
}

class WindowPanes {
  readonly panes = new Map<string, Pane>()
  readonly surfaces = new Map<string, Surface>()
  closed = false

  retain(id: string): Surface {
    let surface = this.surfaces.get(id)
    if (!surface) {
      surface = new Surface(this)
      this.surfaces.set(id, surface)
    }
    surface.mounts++
    return surface
  }
}

// A window contributes one candidate per task, even with many retained copies.
type Owners = Map<WindowPanes, Set<Pane>>
type Index = Map<string, Owners>

function firstLive(owners?: Owners): Pane | undefined {
  if (!owners) return
  for (const [window, panes] of owners) {
    if (!window.closed) return panes.values().next().value
    owners.delete(window)
  }
}

/** Resolve once, before the host event reaches independent renderer queues. */
export class BrowserOpenTargets {
  private readonly windows = new Map<string, WindowPanes>()
  private readonly visible: Index = new Map()
  private readonly retained: Index = new Map()
  private readonly active = new Map<WindowPanes, Pane>()
  private readonly workbenches = new Set<WindowPanes>()
  focusedWindow = 'main'

  update(windowLabel: string, id: string, target: BrowserOpenTarget | null) {
    let owner = this.windows.get(windowLabel)
    if (!owner) {
      if (!target) return
      owner = new WindowPanes()
      this.windows.set(windowLabel, owner)
      // A popout cannot mount an unrelated background task.
      if (windowLabel !== 'popout-window') this.workbenches.add(owner)
    }
    const previous = owner.panes.get(id)
    if (previous) {
      this.remove(owner, previous)
      owner.panes.delete(id)
      if (previous.surfaceId !== target?.surfaceId) {
        previous.surface.mounts--
        if (!previous.surface.mounts) owner.surfaces.delete(previous.surfaceId)
      }
    }
    if (!target) {
      if (!owner.panes.size) this.clearWindow(windowLabel)
      return
    }
    const { surfaceId, baseLabel, visible, active } = target
    const surface = previous?.surfaceId === surfaceId ? previous.surface : owner.retain(surfaceId)
    const pane = { surfaceId, baseLabel, visible, active, surface }
    owner.panes.set(id, pane)
    const index = visible ? this.visible : this.retained
    const owners = index.get(baseLabel) ?? new Map<WindowPanes, Set<Pane>>()
    const panes = owners.get(owner) ?? new Set<Pane>()
    panes.add(pane)
    owners.set(owner, panes)
    index.set(baseLabel, owners)
    if (active) this.active.set(owner, pane)
  }

  clearWindow(windowLabel: string) {
    const owner = this.windows.get(windowLabel)
    if (!owner) return
    this.windows.delete(windowLabel)
    this.workbenches.delete(owner)
    this.active.delete(owner)
    owner.closed = true
    const remaining = owner.panes.values()
    const release = () => {
      for (let i = 0; i < 256; i++) {
        const next = remaining.next()
        if (next.done) return
        this.remove(owner, next.value)
      }
      setImmediate(release)
    }
    release()
  }

  private remove(owner: WindowPanes, pane: Pane) {
    const index = pane.visible ? this.visible : this.retained
    const owners = index.get(pane.baseLabel)
    const panes = owners?.get(owner)
    panes?.delete(pane)
    if (!panes?.size) owners?.delete(owner)
    if (!owners?.size) index.delete(pane.baseLabel)
    if (this.active.get(owner) === pane) this.active.delete(owner)
  }

  resolve(baseLabel: string, focusedWindow = this.focusedWindow): Pane | undefined {
    const focused = this.windows.get(focusedWindow)
    const primary = this.windows.get('main')
    const current = focused && this.active.get(focused)
    const main = primary && this.active.get(primary)
    if (baseLabel === 'workspace-browser') {
      return current ?? main ?? this.active.values().next().value
    }
    if (current?.baseLabel === baseLabel) return current
    const visible = this.visible.get(baseLabel)
    const owner =
      (focused && visible?.get(focused)?.values().next().value) ??
      firstLive(visible) ??
      firstLive(this.retained.get(baseLabel))
    // A newly created or unloaded task still needs one workbench to resolve its pane.
    return owner ?? main ?? this.workbenches.values().next().value?.panes.values().next().value
  }
}
