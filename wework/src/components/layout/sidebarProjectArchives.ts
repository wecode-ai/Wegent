import type { DesktopSidebarProps } from './desktopSidebarTypes'

type ArchivePhase = 'confirm' | 'pending' | 'force'
type ArchiveProject = NonNullable<DesktopSidebarProps['onArchiveProjectConversations']>

// Rows can move between sortable lists during device discovery or a view change.
// Keep active operations in the owning sidebar and notify only the affected project.
export function createSidebarProjectArchives() {
  const phases = new Map<string, ArchivePhase>()
  const listeners = new Map<string, Set<() => void>>()
  return (key: string) => {
    const getSnapshot = () => phases.get(key)
    // A replacement row subscribes in the same commit. A project that has
    // actually left the sidebar should not retain a stale confirmation.
    const releaseConfirmation = () => {
      if (!phases.has(key) || getSnapshot() === 'pending') return
      queueMicrotask(() => {
        if (!listeners.has(key) && getSnapshot() !== 'pending') phases.delete(key)
      })
    }
    const update = (phase?: ArchivePhase) => {
      if (phase) phases.set(key, phase)
      else phases.delete(key)
      const observers = listeners.get(key)
      if (observers) observers.forEach(listener => listener())
      else releaseConfirmation()
    }
    return {
      getSnapshot,
      subscribe(listener: () => void) {
        const observers = listeners.get(key) ?? new Set<() => void>()
        observers.add(listener)
        listeners.set(key, observers)
        return () => {
          observers.delete(listener)
          if (!observers.size) {
            listeners.delete(key)
            releaseConfirmation()
          }
        }
      },
      open() {
        if (!getSnapshot()) update('confirm')
      },
      close() {
        if (getSnapshot() !== 'pending') update()
      },
      async confirm(projectKey: string, archive: ArchiveProject) {
        const phase = getSnapshot()
        if (phase !== 'confirm' && phase !== 'force') return
        update('pending')
        let needsForce = false
        try {
          const result = await archive(projectKey, phase === 'force' ? { force: true } : undefined)
          needsForce = result?.status === 'dirty_worktree'
        } finally {
          update(needsForce ? 'force' : undefined)
        }
      },
    }
  }
}
