import { getWorkbenchPaneKey } from './workbenchPaneIdentity'
import type { RuntimeTaskAddress } from '@/types/api'
import { retainElectronEmbeddedBrowserView } from './workspace-panels/electronEmbeddedBrowserHost'
import { markEmbeddedBrowserLabelTransferred } from '@/lib/embedded-browser'
import type { SetStateAction } from 'react'
import {
  DEFAULT_EMBEDDED_BROWSER_LABEL,
  listenEmbeddedBrowserOpenRequests,
  type EmbeddedBrowserOpenRequest,
} from '@/lib/embedded-browser'
import type { WorkbenchPaneWorkspaceState } from './desktopWorkbenchMainHelpers'

const DEFERRED_BROWSER_OPEN_TTL_MS = 20_000

interface WorkspaceSnapshot {
  resourceOwnersByPane: Record<string, string[]>
  pendingBrowserOpenRequests: Record<string, EmbeddedBrowserOpenRequest>
}
interface WorkspaceRouting {
  activePaneKey: string
  runtimePanes: ReadonlyMap<string, unknown>
  resolveBrowserOpenRequestPaneKey(request: EmbeddedBrowserOpenRequest): string | null
  refreshRuntimeWork?: () => Promise<void>
}

interface DeferredBrowserOpenRequest {
  request: EmbeddedBrowserOpenRequest
  order: number
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

/** Own retained pane state and native browser requests for this workbench surface. */
export function createDesktopWorkbenchWorkspaceSource() {
  const browserSurfaceId = crypto.randomUUID()
  let snapshot: WorkspaceSnapshot = { resourceOwnersByPane: {}, pendingBrowserOpenRequests: {} }
  const paneWorkspaceStates = new Map<string, WorkbenchPaneWorkspaceState>()
  const provisionalTransfers = new Map<string, symbol>()
  const deferredBrowserOpenRequests = new Map<string, DeferredBrowserOpenRequest>()
  const queuedByPane = new Map<string, Map<string, EmbeddedBrowserOpenRequest>>()
  const latestBrowserOpenOrder = new Map<string, number>()
  let browserOpenOrder = 0
  const paneOwnerListeners = new Set<() => void>()
  const listeners = new Set<() => void>()
  let routing: WorkspaceRouting | null = null
  let nativeListener: ReturnType<typeof listenEmbeddedBrowserOpenRequests> = null
  let generation = 0
  let bindingGeneration = 0
  let refreshInFlight = false
  let refreshQueued = false
  const publish = () => {
    for (const listener of listeners) listener()
  }
  function update<K extends keyof WorkspaceSnapshot>(
    key: K,
    value: SetStateAction<WorkspaceSnapshot[K]>
  ) {
    const next = typeof value === 'function' ? value(snapshot[key]) : value
    if (next === snapshot[key]) return
    snapshot = { ...snapshot, [key]: next }
    publish()
  }
  function removeDeferredRequest(label: string) {
    const entry = deferredBrowserOpenRequests.get(label)
    if (!entry) return
    clearTimeout(entry.timer)
    deferredBrowserOpenRequests.delete(label)
  }
  function enqueue(paneKey: string, request: EmbeddedBrowserOpenRequest, order: number) {
    if (request.expiresAt !== undefined && request.expiresAt <= Date.now()) return
    const latest = latestBrowserOpenOrder.get(paneKey) ?? 0
    if (request.disposition !== 'new-tab' && latest >= order) return
    latestBrowserOpenOrder.set(paneKey, Math.max(order, latest))
    const pending = snapshot.pendingBrowserOpenRequests[paneKey]
    if (!pending) {
      update('pendingBrowserOpenRequests', current => ({ ...current, [paneKey]: request }))
      return
    }
    if (pending.id === request.id) return
    // React can batch multiple native events into one render. Keep the visible head
    // stable until its pane acknowledges it, even for simultaneous background tabs.
    let queued = queuedByPane.get(paneKey)
    if (!queued) {
      queued = new Map()
      queuedByPane.set(paneKey, queued)
    }
    queued.set(request.id, request)
  }
  function markBrowserOpenRequestHandled(paneKey: string, requestId: string) {
    if (snapshot.pendingBrowserOpenRequests[paneKey]?.id !== requestId) return
    const queued = queuedByPane.get(paneKey)
    const head = queued?.values().next().value
    if (head) queued?.delete(head.id)
    if (!queued?.size) queuedByPane.delete(paneKey)
    update('pendingBrowserOpenRequests', current => {
      const next = { ...current }
      if (head) next[paneKey] = head
      else delete next[paneKey]
      return next
    })
  }
  function flushDeferredBrowserOpenRequests(deferPublish: boolean) {
    if (!routing || deferredBrowserOpenRequests.size === 0) return
    const matched: Array<[string, DeferredBrowserOpenRequest]> = []
    for (const [key, entry] of deferredBrowserOpenRequests) {
      if (entry.expiresAt <= Date.now()) {
        removeDeferredRequest(key)
        continue
      }
      const paneKey = routing.resolveBrowserOpenRequestPaneKey(entry.request)
      if (!paneKey) continue
      removeDeferredRequest(key)
      matched.push([paneKey, entry])
    }
    if (matched.length === 0) return
    const apply = () => {
      if (!listeners.size) return
      for (const [paneKey, entry] of matched) {
        if (routing?.resolveBrowserOpenRequestPaneKey(entry.request) !== paneKey) continue
        enqueue(paneKey, entry.request, entry.order)
      }
    }
    if (deferPublish) queueMicrotask(apply)
    else apply()
  }
  function requestRuntimeWorkRefresh() {
    const refresh = routing?.refreshRuntimeWork
    if (!refresh) return
    if (refreshInFlight) {
      refreshQueued = true
      return
    }
    refreshInFlight = true
    refreshQueued = false
    void Promise.resolve(refresh())
      .catch(error => {
        console.warn('[Wework] Failed to refresh runtime work for browser open request', error)
      })
      .finally(() => {
        refreshInFlight = false
        if (!listeners.size) {
          refreshQueued = false
          return
        }
        flushDeferredBrowserOpenRequests(false)
        if (refreshQueued && deferredBrowserOpenRequests.size > 0) {
          refreshQueued = false
          requestRuntimeWorkRefresh()
        } else {
          refreshQueued = false
        }
      })
  }
  return {
    browserSurfaceId,
    readPaneWorkspaceState: (key: string) => paneWorkspaceStates.get(key),
    rememberPaneWorkspaceState(key: string, value: WorkbenchPaneWorkspaceState) {
      provisionalTransfers.delete(key)
      paneWorkspaceStates.set(key, value)
    },
    transferPaneWorkspaceState(sourceKey: string, address: RuntimeTaskAddress) {
      const target = getWorkbenchPaneKey({ currentRuntimeTask: address, currentProject: null })
      if (paneWorkspaceStates.has(target)) {
        provisionalTransfers.delete(target)
        return
      }
      const source = paneWorkspaceStates.get(sourceKey)
      if (!source) return
      for (const browser of Object.values(source.browserStates ?? {})) {
        if (!browser?.label) continue
        retainElectronEmbeddedBrowserView(browser.label)
        markEmbeddedBrowserLabelTransferred(browser.label)
      }
      const transferred = {
        ...source,
        transferredFromBlank: sourceKey.startsWith('blank:'),
      }
      const receipt = Symbol('workspace-transfer')
      provisionalTransfers.set(target, receipt)
      paneWorkspaceStates.set(target, transferred)
      return () => {
        if (
          provisionalTransfers.get(target) !== receipt ||
          paneWorkspaceStates.get(target) !== transferred
        )
          return
        provisionalTransfers.delete(target)
        paneWorkspaceStates.delete(target)
      }
    },
    hasPane(key: string) {
      return (
        key === routing?.activePaneKey ||
        !key.startsWith('runtime:') ||
        routing?.runtimePanes.has(key) === true
      )
    },
    subscribePaneOwners(listener: () => void) {
      paneOwnerListeners.add(listener)
      return () => {
        paneOwnerListeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    setResourceOwnersByPane: (value: SetStateAction<WorkspaceSnapshot['resourceOwnersByPane']>) =>
      update('resourceOwnersByPane', value),
    markBrowserOpenRequestHandled,
    observe(next: WorkspaceRouting) {
      return {
        subscribe(listener: () => void) {
          const previousRouting = routing
          routing = next
          const previous = previousRouting?.runtimePanes
          const panes = next.runtimePanes
          let keysChanged = previous?.size !== panes.size
          if (previous && previous !== panes) {
            // Order changes notify owners too. Only a confirmed removal can discard pane state.
            const orderedKeys = panes.keys()
            for (const key of previous.keys()) {
              if (!keysChanged && orderedKeys.next().value === key) continue
              keysChanged = true
              if (panes.has(key)) continue
              provisionalTransfers.delete(key)
              paneWorkspaceStates.delete(key)
              latestBrowserOpenOrder.delete(key)
              queuedByPane.delete(key)
              const removed = snapshot.pendingBrowserOpenRequests[key]
              if (removed) queueMicrotask(() => markBrowserOpenRequestHandled(key, removed.id))
            }
          }
          if (keysChanged || previousRouting?.activePaneKey !== next.activePaneKey) {
            for (const listener of paneOwnerListeners) listener()
            flushDeferredBrowserOpenRequests(true)
          }
          listeners.add(listener)
          generation += 1
          if (!nativeListener) {
            const binding = ++bindingGeneration
            nativeListener = listenEmbeddedBrowserOpenRequests(request => {
              if (!listeners.size || binding !== bindingGeneration) return
              const requestBaseLabel =
                request.baseLabel || request.label || DEFAULT_EMBEDDED_BROWSER_LABEL
              const paneKey = routing?.resolveBrowserOpenRequestPaneKey(request)
              const order = ++browserOpenOrder
              const key =
                request.disposition === 'new-tab'
                  ? requestBaseLabel + '\0' + request.id
                  : requestBaseLabel
              if (paneKey) {
                removeDeferredRequest(key)
                enqueue(paneKey, request, order)
                return
              }
              if (requestBaseLabel === DEFAULT_EMBEDDED_BROWSER_LABEL) return
              removeDeferredRequest(key)
              const now = Date.now()
              const expiresAt = Math.min(
                request.expiresAt ?? Infinity,
                now + DEFERRED_BROWSER_OPEN_TTL_MS
              )
              if (expiresAt <= now) return
              deferredBrowserOpenRequests.set(key, {
                request,
                order,
                expiresAt,
                timer: setTimeout(() => removeDeferredRequest(key), expiresAt - now),
              })
              requestRuntimeWorkRefresh()
            }, browserSurfaceId)
          }
          return () => {
            listeners.delete(listener)
            const closedGeneration = ++generation
            queueMicrotask(() => {
              if (listeners.size || generation !== closedGeneration) return
              bindingGeneration += 1
              for (const label of deferredBrowserOpenRequests.keys()) removeDeferredRequest(label)
              refreshQueued = false
              const previous = nativeListener
              nativeListener = null
              void previous
                ?.then(unlisten => unlisten())
                .catch(error =>
                  console.error('[Wework] Failed to release browser request routing', error)
                )
            })
          }
        },
      }
    },
  }
}
