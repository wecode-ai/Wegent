import { retainAppshotReceiver } from '@/features/appshots/appshotReceiver'
import type { Attachment } from '@/types/api'
import { createWorkbenchOwnerObservations } from './workbenchOwnerObservations'
import { createWorkbenchRouteNavigation } from './workbenchRouteNavigation'
import { createHarnessAppLaunchActor } from '@/features/harness-apps/harnessAppLaunchActor'
import {
  registerFeedbackRemoteRuntimeProvider,
  unregisterFeedbackRemoteRuntimeProvider,
  type FeedbackRemoteRuntimeProvider,
} from '@/components/layout/activePaneDiagnostics'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { getWorkbenchDeviceIds } from '@/lib/workbench-device'
import {
  createWorkbenchDebugPublisher,
  type WorkbenchDiagnosticInput,
} from './workbenchDebugPublisher'
import { createWorkbenchNotificationProducer } from './workbenchNotificationProducer'
import type { NotificationTaskRegistry } from '@/features/notifications/notificationTaskRegistry'
import { EMPTY_RUNTIME_TASK_REMINDERS, type RuntimeTaskReminderState } from './runtimeTaskReminders'
import { createCoreDshModelPublisher } from '@/features/dsh-models/coreDshModelPublisher'
import { createWorkbenchTelemetry } from './workbenchTelemetry'
import type { ExecutorClient } from '@/api/executorAccess'
import { workspaceTabForId } from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { createWorkspaceTabsSession } from '@/features/workspace-tabs/workspaceTabsSession'
import type { WorkspaceTabActivity } from '@/features/workspace-tabs/workspaceTabsContextValue'
import type { AiGenerationTelemetryInput } from './aiGenerationTelemetryService'
import { createAiGenerationTelemetry } from './aiGenerationTelemetryService'
import {
  createWorkbenchSessionOperations,
  type WorkbenchSessionOperations,
} from './workbenchSessionOperations'
import { createWorkbenchSessionStreams, type WorkbenchStreamInput } from './workbenchSessionStreams'
import type { WorkbenchSessionState } from './workbenchSessionState'
import { createWorkbenchSessionProjects } from './workbenchSessionProjects'
import type {
  useGetRemoteProjectRegistrations,
  useEnqueueRemoteProjectStateMutation,
} from './useWorkbenchNavigationCallbacks'
import type { useListLocalApps } from './useWorkbenchPluginCallbacks'
import {
  bindComposerAppsSource,
  notifyComposerAppsListeners,
} from '@/components/chat/composer/composerAppsSnapshot'
import {
  getPluginMarketplaceCache,
  subscribePluginMarketplaceCache,
  type PluginMarketplaceCacheSnapshot,
} from '@/features/plugins/pluginMarketplaceCache'
import { selectComposerPluginApps } from '@/features/plugins/pluginInventory'
import { publishPluginInvocationCatalog } from '@/features/plugins/pluginInvocationTelemetry'
import { consumeWorkbenchNewChatRequest } from '@/lib/workbenchComposerFocus'
import { beginPluginRefreshDiagnostics } from '@/lib/plugin-refresh-diagnostics'
import type { LocalDeviceApp, UnifiedModel } from '@/types/api'
import type { RemoteHostRetentionPlan } from './workbenchCloudStatus'

export interface WorkbenchSessionInput extends WorkbenchStreamInput {
  appshotReceiver?: { onOpenWework(): void }
  addAppshotAttachment: (attachment: Attachment) => void
  cloudConnected: boolean
  taskRouteActive?: boolean
  harnessAppLaunch: Parameters<ReturnType<typeof createHarnessAppLaunchActor>['observe']>[0]
  operations: WorkbenchSessionOperations
  notificationRegistry?: NotificationTaskRegistry | null
  debugSnapshot: WorkbenchDiagnosticInput | null
  coreDshModels: UnifiedModel[] | null
  telemetry: Omit<AiGenerationTelemetryInput, 'contextUsageByRuntimeTask'>
  executorClient: ExecutorClient
  getRemoteProjectRegistrations: ReturnType<typeof useGetRemoteProjectRegistrations>
  getRemoteHostRetention?: () => RemoteHostRetentionPlan | undefined
  getRemoteAccountScope?: () => string | undefined
  enqueueRemoteProjectStateMutation: ReturnType<typeof useEnqueueRemoteProjectStateMutation>
  isWorkspaceTabActive: WorkspaceTabActivity | null
  temporaryProjectSession?: boolean
  syncRuntimeTaskLifecycle: boolean
  syncStreams?: boolean
  syncRemoteProjects: boolean
  consumePluginTrials: boolean
  composerAppsSourceActive: boolean
  marketplaceCacheKey: string
  listLocalApps: ReturnType<typeof useListLocalApps>
  onStartupReadyChange?: (ready: boolean) => void
}
interface TabAccountOwner {
  ownershipKey: string
  sessions: Set<() => void>
}
const tabAccountOwners = new WeakMap<
  ReturnType<typeof createWorkspaceTabsSession>,
  Map<string, TabAccountOwner>
>()

/** State, native services and parser ownership live as long as the actual tab remains in its session. */
export function createWorkbenchSession(
  state: WorkbenchSessionState,
  ownershipKey: string,
  tabs: ReturnType<typeof createWorkspaceTabsSession> | null,
  tabId?: string
) {
  let accountOwner: TabAccountOwner | null = null
  let input: WorkbenchSessionInput | null = null
  let taskReminders = EMPTY_RUNTIME_TASK_REMINDERS
  let releaseAppshots: (() => void) | undefined
  const suspendAppshots = () => {
    releaseAppshots?.()
    releaseAppshots = undefined
  }
  let observers = 0
  let observerVersion = 0
  let running = false
  let streams: ReturnType<typeof createWorkbenchSessionStreams> | null = null
  let stopTabs: (() => void) | null = null
  let stopState: (() => void) | null = null
  let stopInventory: (() => void) | null = null
  let unbindApps: (() => void) | null = null
  let appsKey = ''
  let appsSnapshot: PluginMarketplaceCacheSnapshot | null | undefined
  let appsProjectKey: string | null | undefined
  let projectedApps: LocalDeviceApp[] = []
  let previousActive = false
  let previousTrials = false
  let previousReady: boolean | undefined
  let previousReadyCallback: WorkbenchSessionInput['onStartupReadyChange']
  let scheduled = false
  const inputs = () => {
    if (!input) throw new Error('Workbench capabilities are not committed')
    return input
  }
  const isHeld = () => {
    if (tabs && tabId) {
      if (!accountOwner || tabAccountOwners.get(tabs)?.get(tabId) !== accountOwner) return false
      const snapshot = tabs.getSessionSnapshot()
      return snapshot.active && Boolean(workspaceTabForId(snapshot.state.tabs, tabId))
    }
    return observers > 0
  }
  // A retained tab owns its session while hidden, but only a mounted view can activate it.
  const canNavigate = () => {
    if (!observers || !isHeld()) return false
    if (tabs && tabId) return tabs.getSessionSnapshot().state.activeTabId === tabId
    return !tabId || !input?.isWorkspaceTabActive || input.isWorkspaceTabActive(tabId)
  }
  const canSyncLifecycle = () =>
    isHeld() && Boolean(input?.syncRuntimeTaskLifecycle) && (!tabs || !tabId || canNavigate())
  const operations = createWorkbenchSessionOperations(() => {
    if (!isHeld()) throw new Error('Workbench owner has closed')
    return inputs().operations
  })
  const notifications = createWorkbenchNotificationProducer(
    state,
    ownershipKey,
    tabId,
    operations.stableRefreshWorkLists
  )
  const telemetry = createAiGenerationTelemetry(() => ({
    ...inputs().telemetry,
    contextUsageByRuntimeTask: state.getSnapshot().contextUsageByRuntimeTask,
  }))
  const owner = {
    state,
    operations,
    telemetry,
    inputs,
    isHeld,
    canNavigate,
    canSyncLifecycle,
    ownershipKey,
    canSyncRemote: () => Boolean(input?.syncRemoteProjects) && canNavigate(),
  }
  const routeNavigation = createWorkbenchRouteNavigation(state, operations.stableOpenRuntimeTask)
  const mainWindowTab = Boolean(tabId) && isElectronRuntime() && getDesktopWindowLabel() === 'main'
  function updateNavigation(active: boolean) {
    routeNavigation.update({
      taskRouteActive: active && input?.taskRouteActive === true,
      trayReminders:
        active && mainWindowTab && input?.syncRuntimeTaskLifecycle ? taskReminders : undefined,
    })
  }
  const harnessLauncher = createHarnessAppLaunchActor()
  const diagnostics = createWorkbenchDebugPublisher()
  const feedbackRemoteRuntime: FeedbackRemoteRuntimeProvider = {
    isActive: canNavigate,
    getDevices: () => {
      const devices = state.getSnapshot().state.devices
      const knownLocalId = getKnownLocalExecutorDeviceId()
      const localAliases = new Set<string>(knownLocalId ? [knownLocalId] : [])
      for (const device of devices) {
        if (device.device_type === 'local') {
          for (const alias of getWorkbenchDeviceIds(device)) localAliases.add(alias)
        }
      }
      return devices.map(device => {
        const aliases = getWorkbenchDeviceIds(device)
        const isLocal =
          device.device_type === 'local' || aliases.some(alias => localAliases.has(alias))
        return {
          deviceId: device.device_id,
          aliases,
          isLocal,
          name: device.name || device.device_id,
          deviceType:
            device.device_type === 'cloud' ||
            device.device_type === 'remote' ||
            device.device_type === 'app'
              ? device.device_type
              : 'local',
          status: device.status,
          executorVersion: device.executor_version ?? null,
        }
      })
    },
    tailDeviceLogs: (deviceId, options) => {
      const tail = input?.services.tailRemoteDeviceLogs
      if (!tail) return Promise.reject(new Error('Remote device diagnostics are unavailable'))
      return tail(deviceId, options)
    },
  }
  const coreDshModels = createCoreDshModelPublisher()
  const workbenchTelemetry = createWorkbenchTelemetry(state)
  const ownerObservations = createWorkbenchOwnerObservations(state, tabId)
  const projects = createWorkbenchSessionProjects(owner)
  function schedule() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (input && running) reconcile()
    })
  }
  function stop() {
    routeNavigation.stop()
    harnessLauncher.dispose()
    diagnostics.suspend()
    unregisterFeedbackRemoteRuntimeProvider(feedbackRemoteRuntime)
    notifications.release()
    suspendAppshots()
    if (!running) return
    running = false
    ownerObservations.suspend()
    workbenchTelemetry.deactivate()
    coreDshModels.suspend()
    input?.dataRefresh.source.stop()
    state.dispose()
    projects.suspend()
    streams?.dispose()
    streams = null
    stopState?.()
    stopState = null
    stopInventory?.()
    stopInventory = null
    unbindApps?.()
    unbindApps = null
    appsKey = ''
    telemetry.dispose()
  }
  function retire() {
    if (tabs && tabId && accountOwner) {
      accountOwner.sessions.delete(retire)
      const owners = tabAccountOwners.get(tabs)
      if (!accountOwner.sessions.size && owners?.get(tabId) === accountOwner) owners.delete(tabId)
      accountOwner = null
    }
    stop()
    stopTabs?.()
    stopTabs = null
  }
  function claimAccount() {
    if (!tabs || !tabId) return
    let owners = tabAccountOwners.get(tabs)
    if (!owners) {
      owners = new Map()
      tabAccountOwners.set(tabs, owners)
    }
    const previous = owners.get(tabId)
    if (!previous || previous.ownershipKey !== ownershipKey) {
      const next: TabAccountOwner = { ownershipKey, sessions: new Set([retire]) }
      accountOwner = next
      owners.set(tabId, next)
      // Invalidate old handlers before releasing their native connections.
      if (previous) for (const release of [...previous.sessions]) release()
    } else {
      accountOwner = previous
      previous.sessions.add(retire)
    }
  }
  function reconcile() {
    if (!input) return
    if (!isHeld()) {
      stop()
      if (!observers) {
        retire()
        stopTabs?.()
        stopTabs = null
      }
      return
    }
    const staleInventory = state.setLifecycleEnabled(
      canSyncLifecycle(),
      input.dataRefresh.source.cloudReadPending
    )
    const active = canNavigate()
    input.dataRefresh.source.setViewActive(active, staleInventory)
    if (!running) {
      running = true
      state.activate()
      // A read-only surface such as the isolated device desktop does not own the
      // conversation socket or local workspace listeners. This flag is read once
      // when the session starts; callers pass a constant for the session lifetime.
      if (input.syncStreams !== false) streams = createWorkbenchSessionStreams(owner, tabId)
      stopState = state.subscribe(schedule)
      stopInventory = subscribePluginMarketplaceCache(snapshot => {
        if (snapshot && snapshot.cacheKey !== inputs().marketplaceCacheKey) return
        if (snapshot)
          publishPluginInvocationCatalog(snapshot.deviceId, snapshot.installedPlugins, [])
        notifyComposerAppsListeners()
      })
    } else streams?.update()
    if (observers) {
      ownerObservations.observe(input.services, input.cloudConnected, active)
      workbenchTelemetry.activate()
      coreDshModels.update(input.coreDshModels, input.services.localHarnessModelApi)
    } else {
      ownerObservations.suspend()
      workbenchTelemetry.deactivate()
      coreDshModels.suspend()
    }
    harnessLauncher.observe(input.harnessAppLaunch)
    const desiredApps = active && input.composerAppsSourceActive ? input.marketplaceCacheKey : ''
    if (desiredApps !== appsKey) {
      unbindApps?.()
      unbindApps = null
      appsKey = desiredApps
      appsSnapshot = undefined
      appsProjectKey = undefined
      if (desiredApps)
        unbindApps = bindComposerAppsSource(() => {
          if (!state.resources.localAppsRequestedRef.current) return projectedApps
          const snapshot = getPluginMarketplaceCache(desiredApps)
          const names = state.resources.projectPluginNamesRef.current
          const key = names === null ? null : JSON.stringify([...names])
          if (snapshot !== appsSnapshot || key !== appsProjectKey) {
            appsSnapshot = snapshot
            appsProjectKey = key
            projectedApps = snapshot ? selectComposerPluginApps(snapshot, names ?? undefined) : []
          }
          return projectedApps
        })
    }
    if (active !== previousActive) {
      previousActive = active
      notifyComposerAppsListeners()
      if (active) startRequestedChat()
    }
    const trials = active && input.consumePluginTrials
    if (trials && !previousTrials)
      queueMicrotask(() => {
        if (isHeld() && canNavigate() && inputs().consumePluginTrials)
          operations.stableConsumeQueuedPluginTrial()
      })
    previousTrials = trials
    const ready = !state.getSnapshot().state.isBootstrapping
    if (previousReady !== ready || previousReadyCallback !== input.onStartupReadyChange) {
      previousReady = ready
      previousReadyCallback = input.onStartupReadyChange
      input.onStartupReadyChange?.(ready)
    }
    updateNavigation(active)
    if (active) registerFeedbackRemoteRuntimeProvider(feedbackRemoteRuntime)
    else unregisterFeedbackRemoteRuntimeProvider(feedbackRemoteRuntime)
    if (active && input.appshotReceiver) {
      releaseAppshots ??= retainAppshotReceiver(
        () => {
          if (canNavigate()) inputs().appshotReceiver?.onOpenWework()
        },
        attachment => {
          if (canNavigate()) inputs().addAppshotAttachment(attachment)
        }
      )
    } else suspendAppshots()
    notifications.setActive(active)
    projects.reconcile()
  }
  function startRequestedChat() {
    if (!canNavigate()) return
    const requested = consumeWorkbenchNewChatRequest()
    if (requested) operations.stableStartNewChat(requested)
  }
  function updateNotificationSource() {
    if (!input || !isHeld()) return
    notifications.update(
      input.notificationRegistry ?? null,
      taskReminders,
      input.services,
      canNavigate()
    )
  }
  function activateInput(next: WorkbenchSessionInput) {
    const previous = input
    input = next
    claimAccount()
    if (!stopTabs && tabs) stopTabs = tabs.subscribeSession(reconcile)
    if (
      previous &&
      (previous.marketplaceCacheKey !== next.marketplaceCacheKey ||
        previous.services !== next.services)
    ) {
      state.resources.localAppsLoadGenerationRef.current += 1
      state.resources.localAppsInflightRef.current = null
    }
    reconcile()
    // Inventory belongs to the tab session. A hidden Activity only detaches its readers.
    const { source, options } = next.dataRefresh
    if (previous && previous.dataRefresh.source !== source) previous.dataRefresh.source.stop()
    if (running) source.observe(options)
    diagnostics.update(isHeld() ? next.debugSnapshot : null)
    updateNotificationSource()
  }
  /** Provider and child readers share one activation but hold independent leases. */
  function acquire(next: WorkbenchSessionInput) {
    observers += 1
    observerVersion += 1
    if (observers === 1 || input !== next || !running) activateInput(next)
    let released = false
    return () => {
      if (released) return
      released = true
      observers -= 1
      const version = ++observerVersion
      if (!observers)
        queueMicrotask(() => {
          if (observerVersion !== version || observers) return
          // An iframe may outlive the provider borrowed for a project request.
          if (input?.temporaryProjectSession || !tabs || !tabId || !isHeld()) return retire()
          reconcile()
          diagnostics.suspend()
          notifications.release()
        })
    }
  }

  return {
    operations,
    resources: state.resources,
    state,
    canNavigate,
    canSyncLifecycle,
    isHeld,
    startRequestedChat,
    getTaskReminders: () => taskReminders,
    publishTaskReminders(next: RuntimeTaskReminderState) {
      if (taskReminders === next) return
      taskReminders = next
      if (!input || !observers || !isHeld()) return
      updateNavigation(canNavigate())
      diagnostics.update(input.debugSnapshot)
      updateNotificationSource()
    },
    consumeQueuedPluginTrial: () => {
      if (canNavigate() && input?.consumePluginTrials) operations.stableConsumeQueuedPluginTrial()
    },
    invalidatePluginApps: () => {
      if (!isHeld() || !input) return
      const resources = state.resources
      resources.localAppsLoadGenerationRef.current += 1
      resources.localAppsInflightRef.current = null
      if (!resources.localAppsRequestedRef.current) return
      if (resources.localAppsRefreshTimerRef.current !== null)
        window.clearTimeout(resources.localAppsRefreshTimerRef.current)
      resources.localAppsRefreshObservationRef.current?.()
      const finishRefresh = beginPluginRefreshDiagnostics('refresh')
      resources.localAppsRefreshObservationRef.current = finishRefresh ?? null
      resources.localAppsRefreshTimerRef.current = window.setTimeout(() => {
        resources.localAppsRefreshTimerRef.current = null
        resources.localAppsRefreshObservationRef.current = null
        if (isHeld())
          void inputs()
            .listLocalApps({ supersedeInstalledRequest: true })
            .catch(error => console.error('[Wework] Failed to refresh composer plugins.', error))
            .finally(finishRefresh)
        else finishRefresh?.()
      }, 250)
    },
    observe(next: WorkbenchSessionInput) {
      return {
        retain: () => acquire(next),
        subscribe(listener: () => void) {
          const unsubscribe = state.subscribe(listener)
          const release = acquire(next)
          return () => {
            unsubscribe()
            release()
          }
        },
      }
    },
  }
}
export type WorkbenchSession = ReturnType<typeof createWorkbenchSession>
