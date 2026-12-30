import type { SidebarView } from '@/features/dsh-runtime/dshSidebarNavigation'
import { createContext, useCallback, useContext, useSyncExternalStore } from 'react'

export const WorkspaceTabPortalOwnerContext = createContext<string | null>(null)

export function getWorkspaceTabPortalTargetId(baseId: string, ownerId: string | null) {
  return ownerId ? `${baseId}:${ownerId}` : baseId
}

export function useWorkspaceTabPortalTargetId(baseId: string) {
  return getWorkspaceTabPortalTargetId(baseId, useContext(WorkspaceTabPortalOwnerContext))
}

// A retained surface can present its header without resuming foreground work.
export const BackdropHeaderContext = createContext<SidebarView | null>(null)

export function useWorkbenchHeaderVisible(view: SidebarView, active: boolean) {
  const backdrop = useContext(BackdropHeaderContext)
  return active || backdrop === view
}

const portalTargets = new Map<string, HTMLElement>()
const portalTargetListeners = new Map<string, Set<() => void>>()
const detachingPortalTargets = new WeakSet<HTMLElement>()

function notifyPortalTargetListeners(id: string) {
  portalTargetListeners.get(id)?.forEach(listener => listener())
}

export function getPortalTargetElement(id: string): HTMLElement | null {
  const registered = portalTargets.get(id)
  if (registered) return registered
  if (typeof document === 'undefined') return null
  const fallback = document.getElementById(id)
  return fallback && !detachingPortalTargets.has(fallback) ? fallback : null
}

export function subscribeToPortalTargetIds(ids: readonly string[], listener: () => void) {
  for (const id of ids) {
    let listeners = portalTargetListeners.get(id)
    if (!listeners) {
      listeners = new Set()
      portalTargetListeners.set(id, listeners)
    }
    listeners.add(listener)
  }
  return () => {
    for (const id of ids) {
      const listeners = portalTargetListeners.get(id)
      if (!listeners) continue
      listeners.delete(listener)
      if (listeners.size === 0) portalTargetListeners.delete(id)
    }
  }
}

export function usePortalTargetRef(id: string) {
  return useCallback(
    (element: HTMLElement | null) => {
      if (!element) return
      detachingPortalTargets.delete(element)
      portalTargets.set(id, element)
      notifyPortalTargetListeners(id)
      return () => {
        detachingPortalTargets.add(element)
        if (portalTargets.get(id) === element) {
          portalTargets.delete(id)
          notifyPortalTargetListeners(id)
        }
      }
    },
    [id]
  )
}

let activeWorkspaceTabPortalOwner: string | null = null
const portalOwnerElements = new Map<string, Set<HTMLElement>>()

export function getActiveWorkspaceTabPortalOwner() {
  return activeWorkspaceTabPortalOwner
}

export function syncWorkspaceTabPortalOwnerElement(element: HTMLElement, ownerId: string) {
  const active = ownerId === activeWorkspaceTabPortalOwner
  element.hidden = !active
  element.style.display = active ? 'contents' : 'none'
}

export function registerWorkspaceTabPortalOwnerElement(element: HTMLElement, ownerId: string) {
  let elements = portalOwnerElements.get(ownerId)
  if (!elements) {
    elements = new Set()
    portalOwnerElements.set(ownerId, elements)
  }
  elements.add(element)
  syncWorkspaceTabPortalOwnerElement(element, ownerId)
  return () => {
    const ownerElements = portalOwnerElements.get(ownerId)
    if (!ownerElements) return
    ownerElements.delete(element)
    if (ownerElements.size === 0) portalOwnerElements.delete(ownerId)
  }
}

export function setActiveWorkspaceTabPortalOwner(ownerId: string | null) {
  if (ownerId === activeWorkspaceTabPortalOwner) return
  const previousOwnerId = activeWorkspaceTabPortalOwner
  activeWorkspaceTabPortalOwner = ownerId
  // Hidden React Activities defer child updates, while their portals remain attached to
  // global titlebar targets. Update the portal wrappers from the active tab boundary.
  if (previousOwnerId) {
    portalOwnerElements.get(previousOwnerId)?.forEach(element => {
      syncWorkspaceTabPortalOwnerElement(element, previousOwnerId)
    })
  }
  if (ownerId) {
    portalOwnerElements.get(ownerId)?.forEach(element => {
      syncWorkspaceTabPortalOwnerElement(element, ownerId)
    })
  }
}

export function usePortalTarget(baseId: string | null, fallbackToGlobal: boolean) {
  const ownerId = useContext(WorkspaceTabPortalOwnerContext)
  const scopedId = baseId && ownerId ? getWorkspaceTabPortalTargetId(baseId, ownerId) : null
  const globalId = baseId && (!scopedId || fallbackToGlobal) ? baseId : null

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const ids: string[] = []
      if (scopedId) ids.push(scopedId)
      if (globalId) ids.push(globalId)
      return ids.length > 0 ? subscribeToPortalTargetIds(ids, onStoreChange) : () => {}
    },
    [scopedId, globalId]
  )

  const getSnapshot = useCallback(() => {
    if (scopedId) {
      const scopedTarget = getPortalTargetElement(scopedId)
      if (scopedTarget || !globalId) return scopedTarget
    }
    return globalId ? getPortalTargetElement(globalId) : null
  }, [scopedId, globalId])

  return useSyncExternalStore(subscribe, getSnapshot, () => null)
}
