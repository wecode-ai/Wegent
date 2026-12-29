import type { CollaborationProject, SharedWorkspaceApi } from '@wegent/collaboration'
import type { StandInBindingTarget } from '@/api/standIn'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { reportStandInError } from '@/lib/stand-in-error-message'
import { sameTarget } from './standInLocalInstanceSource'

interface RoleLocation {
  deviceId: string
  roleId?: string
  settingsRequestKey?: string
}
interface WorkspaceObservation {
  api: SharedWorkspaceApi | null
  accountScope?: string
  target?: StandInBindingTarget | null
  entry?: { key: string; location?: RoleLocation }
  active: boolean
  embedded: boolean
  requestLeave(action: () => void): void
}
interface WorkspaceSnapshot {
  roleLocation?: RoleLocation
  entryKey?: string
  selectionScope?: string
  projects: CollaborationProject[]
  projectsScope?: string
  projectsApi: SharedWorkspaceApi | null
  loadingProjects: boolean
  error: { kind: 'projects'; cause: unknown } | null
}

/** Owns the account workspace's role navigation and independently loaded project directory. */
export function createPersonalStandInWorkspaceSource() {
  let snapshot: WorkspaceSnapshot = {
    projects: [],
    projectsApi: null,
    loadingProjects: false,
    error: null,
  }
  const listeners = new Set<() => void>()
  let observation: WorkspaceObservation | undefined
  let previousEntry: string | undefined
  let projectTarget: WorkspaceObservation['target']
  let projectsLoaded = false
  let projectRead: symbol | undefined
  let startupNotified = false
  let selectionRevision = 0
  const publish = (patch: Partial<WorkspaceSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }
  const loadProjects = async (background = false) => {
    const owner = observation
    if (!owner?.active || owner.embedded || !owner.api || !owner.target) return
    const read = Symbol()
    projectRead = read
    if (!background || !projectsLoaded || snapshot.error) publish({ loadingProjects: true })
    try {
      const projects = await owner.api.projects.list()
      if (projectRead !== read) return
      projectRead = undefined
      projectsLoaded = true
      publish({ projects, loadingProjects: false, error: null })
    } catch (cause) {
      if (projectRead !== read) return
      projectRead = undefined
      if (listeners.size) reportStandInError('load_projects', cause)
      publish({ loadingProjects: false, error: { kind: 'projects', cause } })
    }
  }
  const consumeEntry = () => {
    const owner = observation!
    const entry = owner.entry
    if (previousEntry === entry?.key || !entry) return
    previousEntry = entry.key
    const revision = selectionRevision
    owner.requestLeave(() => {
      if (!listeners.size || selectionRevision !== revision) return
      publish({
        entryKey: entry.key,
        roleLocation: entry.location,
      })
    })
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(owner: WorkspaceObservation, listener: () => void) {
      const activating =
        owner.active && !owner.embedded && (!observation?.active || observation.embedded)
      observation = owner
      listeners.add(listener)
      const ownerChanged =
        snapshot.projectsScope !== owner.accountScope ||
        snapshot.projectsApi !== owner.api ||
        !sameTarget(projectTarget, owner.target) ||
        projectTarget?.backendUrl !== owner.target?.backendUrl
      if (ownerChanged) {
        projectRead = undefined
        projectsLoaded = false
        projectTarget = owner.target
        publish({
          projectsScope: owner.accountScope,
          projectsApi: owner.api,
          projects: [],
          loadingProjects: false,
          error: null,
        })
      }
      if (owner.accountScope && snapshot.selectionScope !== owner.accountScope) {
        const changed = !!snapshot.selectionScope
        selectionRevision++
        publish({
          selectionScope: owner.accountScope,
          ...(changed ? { roleLocation: undefined } : {}),
        })
      }
      consumeEntry()
      // Revalidate on return without disabling a usable directory or duplicating pending reads.
      if ((activating || ownerChanged) && !projectRead) void loadProjects(true)
      if (
        !startupNotified &&
        activating &&
        isElectronRuntime() &&
        getDesktopWindowLabel() === 'main'
      ) {
        startupNotified = true
        void invokeDesktopHost<void>('renderer.startupReady').catch(cause => {
          startupNotified = false
          console.error('[Wework] Failed to reveal the personal stand-in workspace', cause)
        })
      }
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          selectionRevision++
          observation = undefined
        })
      }
    },
    selectLocation(deviceId: string, roleId?: string, openSettings?: boolean) {
      if (!observation || !listeners.size) return
      const settingsRequestKey = openSettings ? crypto.randomUUID() : undefined
      publish({ roleLocation: { deviceId, roleId, settingsRequestKey } })
    },
    reloadProjects: () => {
      void loadProjects()
    },
  }
}
