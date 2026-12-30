import { createRuntimeTaskLifecycleStream } from '@/features/workbench/runtimeTaskLifecycle/runtimeTaskLifecycleStream'
import {
  createWeworkSchemeService,
  type WeworkSchemeInput,
} from '@/features/notifications/weworkSchemeService'
import { createWorkspaceMenuService, type WorkspaceMenuInput } from '@/desktop/workspaceMenuService'
import {
  createPluginAutoUpdateActor,
  type PluginAutoUpdateProfile,
} from '@/features/plugins/pluginAutoUpdateActor'
import {
  createRouteNotificationEvents,
  type RouteNotificationInput,
} from '@/features/notifications/routeNotificationEvents'
import { retainRuntimeTaskSystemSleep } from '@/features/workbench/runtimeTaskSystemSleep'
import type { createWorkspaceTabsSession } from '@/features/workspace-tabs/workspaceTabsSession'
import { INTERACTIONS_PATH } from '@/features/notifications/RuntimeInteractionsContext'
import { workspaceTabForId } from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { retainWorkbenchServiceConnections } from '@/features/workbench/workbenchServiceConnections'
import {
  registerRuntimeTaskLifecycleAutomation,
  type RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import { setActiveWorkspaceTabPortalOwner } from '@/components/topnav/workspaceTabPortalOwnership'
import { resolveTelemetryRoute } from '@/telemetry/routeRegistry'
import { telemetryFeatureForLocation } from '@/telemetry/routes'
import { track } from '@/telemetry/client'

type AppRouteConnections = Pick<WorkbenchServices, 'socketClient' | 'projectChatClient'>

interface MountedTabsSnapshot {
  lastWorkspaceId?: string
  ids: Set<string>
  nativeWorkbenchKinds: Map<string, 'task' | 'board'>
}
function projectMountedTabs(previous: MountedTabsSnapshot, tabs: WorkspaceTab[], activeId: string) {
  const open = (id: string) => Boolean(workspaceTabForId(tabs, id))
  const ids = new Set([...previous.ids].filter(open))
  if (activeId) ids.add(activeId)
  const nativeWorkbenchKinds = new Map(
    [...previous.nativeWorkbenchKinds].filter(([id]) => open(id))
  )
  for (const tab of tabs)
    if (tab.kind === 'task' || tab.kind === 'board') nativeWorkbenchKinds.set(tab.id, tab.kind)
  // The inbox can also be opened from the tab menu, with no return route.
  const current = workspaceTabForId(tabs, activeId)
  const lastWorkspaceId = current?.contentRoute.startsWith(INTERACTIONS_PATH)
    ? previous.lastWorkspaceId && ids.has(previous.lastWorkspaceId)
      ? previous.lastWorkspaceId
      : undefined
    : current?.id
  if (
    lastWorkspaceId === previous.lastWorkspaceId &&
    ids.size === previous.ids.size &&
    [...ids].every(id => previous.ids.has(id)) &&
    nativeWorkbenchKinds.size === previous.nativeWorkbenchKinds.size &&
    [...nativeWorkbenchKinds].every(([id, kind]) => previous.nativeWorkbenchKinds.get(id) === kind)
  )
    return previous
  return { ids, nativeWorkbenchKinds, lastWorkspaceId }
}
/** The window/account route owner retains mounted surfaces and their runtime services. */
export function createAppRouteSession({
  tabs,
  lifecycleStore,
}: {
  tabs: ReturnType<typeof createWorkspaceTabsSession> | null
  lifecycleStore: RuntimeTaskLifecycleStore
}) {
  const notificationEvents = createRouteNotificationEvents()
  const workspaceMenu = createWorkspaceMenuService()
  const schemes = createWeworkSchemeService()
  const lifecycleStream = createRuntimeTaskLifecycleStream(lifecycleStore)
  const pluginUpdates = createPluginAutoUpdateActor()
  let snapshot: MountedTabsSnapshot = { ids: new Set(), nativeWorkbenchKinds: new Map() }
  const initial = tabs?.getSnapshot()
  let indexedTabs = initial?.tabs
  if (initial) snapshot = projectMountedTabs(snapshot, initial.tabs, initial.activeTabId)
  const listeners = new Set<() => void>()
  let release: (() => void) | undefined
  let serviceOwner: AppRouteConnections | undefined
  let releaseConnections: (() => void) | undefined
  let releaseTaskActivity: (() => void) | undefined
  let routeKey: string | undefined
  const synchronize = () => {
    const state = tabs?.getSessionSnapshot()
    if (!state?.active) return
    const { tabs: openTabs, activeTabId } = state.state
    setActiveWorkspaceTabPortalOwner(activeTabId)
    // Revisiting a mounted tab changes only the destination for returning from the inbox.
    if (openTabs === indexedTabs && snapshot.ids.has(activeTabId)) {
      const current = workspaceTabForId(openTabs, activeTabId)
      if (
        snapshot.lastWorkspaceId === activeTabId ||
        current?.contentRoute.startsWith(INTERACTIONS_PATH)
      )
        return
      snapshot = { ...snapshot, lastWorkspaceId: activeTabId }
    } else {
      indexedTabs = openTabs
      const next = projectMountedTabs(snapshot, openTabs, activeTabId)
      if (next === snapshot) return
      snapshot = next
    }
    listeners.forEach(listener => listener())
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(
      listener: () => void,
      location: { pathname: string; search: string },
      popout: boolean,
      services: AppRouteConnections,
      taskActivityEnabled: boolean,
      notifications?: RouteNotificationInput,
      pluginUpdateInput?: PluginAutoUpdateProfile,
      menuInput?: WorkspaceMenuInput,
      schemeInput?: WeworkSchemeInput,
      lifecycleServices?: WorkbenchServices
    ) {
      listeners.add(listener)
      if (!release) {
        const unregister = registerRuntimeTaskLifecycleAutomation(lifecycleStore)

        const unsubscribe = tabs?.subscribeSession(synchronize)
        release = () => {
          lifecycleStream.disconnect()
          schemes.disconnect()
          workspaceMenu.disconnect()
          pluginUpdates.disconnect()
          notificationEvents.disconnect()
          unsubscribe?.()
          releaseTaskActivity?.()
          releaseTaskActivity = undefined
          releaseConnections?.()
          releaseConnections = undefined
          serviceOwner = undefined
          unregister()
        }
      }
      if (schemeInput) schemes.observe(schemeInput)
      else schemes.disconnect()
      if (menuInput) workspaceMenu.observe(menuInput)
      else workspaceMenu.disconnect()
      if (pluginUpdateInput) pluginUpdates.observe(pluginUpdateInput)
      else pluginUpdates.disconnect()
      if (taskActivityEnabled && lifecycleServices) lifecycleStream.observe(lifecycleServices)
      else lifecycleStream.disconnect()
      if (taskActivityEnabled && notifications) notificationEvents.observe(notifications)
      else notificationEvents.disconnect()
      if (taskActivityEnabled && !releaseTaskActivity) {
        releaseTaskActivity = retainRuntimeTaskSystemSleep(lifecycleStore)
      } else if (!taskActivityEnabled && releaseTaskActivity) {
        releaseTaskActivity()
        releaseTaskActivity = undefined
      }
      if (serviceOwner !== services) {
        const previous = releaseConnections
        releaseConnections = retainWorkbenchServiceConnections(services)
        serviceOwner = services
        previous?.()
      }
      synchronize()
      const nextRouteKey = JSON.stringify([location.pathname, location.search, popout])
      if (routeKey !== nextRouteKey) {
        routeKey = nextRouteKey
        if (!resolveTelemetryRoute(location.pathname, location.search))
          track('feature_opened', {
            feature: popout
              ? 'popout'
              : telemetryFeatureForLocation(location.pathname, location.search),
          })
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          notificationEvents.suspend()
          schemes.suspend()
        }
        queueMicrotask(() => {
          if (listeners.size) return
          release?.()
          release = undefined
        })
      }
    },
  }
}
