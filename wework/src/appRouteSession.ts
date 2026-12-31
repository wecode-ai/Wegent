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
import { createHarnessAppViews } from '@/features/harness-apps/harnessAppViews'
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
  let snapshot = tabs?.getMountedTabs() ?? {
    ids: new Set<string>(),
    nativeWorkbenchKinds: new Map<string, 'task' | 'board'>(),
  }
  const listeners = new Set<() => void>()
  let release: (() => void) | undefined
  let serviceOwner: AppRouteConnections | undefined
  let releaseConnections: (() => void) | undefined
  let releaseTaskActivity: (() => void) | undefined
  let routeKey: string | undefined
  const synchronize = () => {
    if (!tabs) return
    const state = tabs.getSessionSnapshot()
    if (!state.active) return
    setActiveWorkspaceTabPortalOwner(state.state.activeTabId)
    const next = tabs.getMountedTabs()
    if (next === snapshot) return
    snapshot = next
    listeners.forEach(listener => listener())
  }
  return {
    harnessAppViews: createHarnessAppViews(),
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
      lifecycleServices?: WorkbenchServices,
      retainConnections = true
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
      if (retainConnections) {
        if (serviceOwner !== services) {
          const previous = releaseConnections
          releaseConnections = retainWorkbenchServiceConnections(services)
          serviceOwner = services
          previous?.()
        }
      } else if (releaseConnections) {
        // A read-only surface owns no tab session, so it must not hold sockets open.
        releaseConnections()
        releaseConnections = undefined
        serviceOwner = undefined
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
