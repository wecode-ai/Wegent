import { browserCommand, cleanupBrowserCommand } from './browser-debugger-command.js'
import type { BrowserTab } from './browser-tab-directory.js'
import { withDebuggerSession } from './debugger-session.js'

/** Reclaimable pages are not a reason to interrupt a background task. */
export function lowMemory(
  info: Pick<Electron.SystemMemoryInfo, 'free' | 'total'> & Partial<Electron.SystemMemoryInfo>
) {
  const available = info.free + (info.fileBacked ?? 0) + (info.purgeable ?? 0)
  return info.total > 0 && available >= 0 && available < Math.min(info.total * 0.06, 1024 * 1024)
}

function freezePage(tab: BrowserTab, frozen: boolean) {
  return withDebuggerSession(tab.contents, async session => {
    const method = 'Page.setWebLifecycleState'
    try {
      await browserCommand(
        session,
        method,
        { state: frozen ? 'frozen' : 'active' },
        undefined,
        2000
      )
    } catch (error) {
      if (frozen) await cleanupBrowserCommand(session, method, { state: 'active' })
      throw error
    }
  })
}

interface Transition {
  frozen: boolean
  done: Promise<void>
}

/** Consider one inactive page per tab event, without timers or a workbench-wide scan. */
export class BrowserTabLifecycle {
  private readonly hidden = new Set<BrowserTab>()
  private readonly transitions = new Map<BrowserTab, Transition>()
  private pressure = false
  private measuredAt = -Infinity

  constructor(
    private readonly canSuspend: (tab: BrowserTab) => boolean,
    private readonly sample = () => lowMemory(process.getSystemMemoryInfo()),
    private readonly apply = freezePage,
    private readonly notify?: (tab: BrowserTab) => void
  ) {}

  forget(tab: BrowserTab) {
    this.hidden.delete(tab)
    this.transitions.delete(tab)
  }

  changed(tab: BrowserTab, total: number, limit: number) {
    if (tab.visible) {
      this.hidden.delete(tab)
      void this.wake(tab).catch(() => {})
    } else if (!this.transitions.has(tab)) {
      this.hidden.add(tab)
    }
    if (!limit || total - this.transitions.size <= limit || !this.hidden.size) return
    const now = performance.now()
    if (now - this.measuredAt > 10000) {
      this.measuredAt = now
      try {
        this.pressure = this.sample()
      } catch {
        this.pressure = false
      }
    }
    if (!this.pressure) return
    const candidate = this.hidden.values().next().value
    if (!candidate) return
    this.hidden.delete(candidate)
    if (candidate.contents.isDestroyed() || candidate.visible) return
    if (!this.canSuspend(candidate)) {
      this.hidden.add(candidate)
      return
    }
    const pending: Transition = { frozen: true, done: Promise.resolve() }
    this.transitions.set(candidate, pending)
    pending.done = this.apply(candidate, true)
      .then(() => {
        if (this.transitions.get(candidate) !== pending) return
        candidate.suspended = true
        this.notify?.(candidate)
        if (candidate.visible || !this.canSuspend(candidate))
          void this.wake(candidate).catch(() => {})
      })
      .catch(() => {
        if (this.transitions.get(candidate) === pending) this.transitions.delete(candidate)
      })
  }

  wake(tab: BrowserTab): Promise<void> {
    const pending = this.transitions.get(tab)
    if (!pending) return Promise.resolve()
    if (!pending.frozen) return pending.done
    pending.frozen = false
    pending.done = pending.done.then(async () => {
      if (this.transitions.get(tab) !== pending || tab.contents.isDestroyed()) return
      try {
        await this.apply(tab, false)
        if (this.transitions.get(tab) !== pending) return
        tab.suspended = false
        this.transitions.delete(tab)
        this.notify?.(tab)
        if (!tab.visible) this.hidden.add(tab)
      } catch (error) {
        pending.frozen = true
        pending.done = Promise.resolve()
        throw error
      }
    })
    return pending.done
  }

  disable() {
    for (const tab of this.transitions.keys()) void this.wake(tab).catch(() => {})
  }
}
