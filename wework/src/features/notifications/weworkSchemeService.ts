import { track } from '@/telemetry/client'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { WEWORK_OPEN_SCHEME_EVENT, type SchemeRequest } from './schemeEvents'
import { openIndependentPage } from '@/features/workspace-tabs/useOpenSidebarPage'
import type { CloudConnectionContextValue } from '@/features/cloud-connection/CloudConnectionContext'
import type { TFunction } from 'i18next'
import { createHttpClient } from '@/api/http'
import { detailProjectId } from '@wegent/collaboration/platform'
import { createPersonalIssuesApi } from '@/api/personalIssues'
import { getRuntimeConfig } from '@/config/runtime'
import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { harnessAppsApi } from '@/api/local/harnessApps'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { navigateWorkspaceTab } from '@/features/workspace-tabs/workspaceNavigation'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { inferWorkspaceTabKind } from '@/features/workspace-tabs/workspaceTabs'
import { parseWeworkScheme, weworkDestinationRoute } from './scheme'
import { standInConversationTaskId } from '@/api/personalStandIn'
import { isStandInConversationInstance } from '@/lib/runtime-task-visibility'
import { openRuntimeInteractionsTab } from './runtimeInteractionsNavigation'
import { getDshApps, resolveDshApp } from '@/features/dsh-runtime/dshApps'
import { subscribeDshSlot, WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { openHarnessAppTab } from '@/features/harness-apps/harnessAppTabs'

function openAuxiliaryRoute(tabs: WorkspaceTabsContextValue, title: string, contentRoute: string) {
  const pathname = new URL(contentRoute, 'https://wework.invalid').pathname
  if (inferWorkspaceTabKind(pathname) !== 'auxiliary') {
    navigateWorkspaceTab(tabs, inferWorkspaceTabKind(pathname), contentRoute)
    return
  }
  const existing = tabs.tabs.find(tab => tab.contentRoute === contentRoute)
  if (existing) tabs.selectTab(existing.id, { title, contentRoute })
  else tabs.openTab('auxiliary', { title, contentRoute })
}

export interface WeworkSchemeInput {
  tabs: WorkspaceTabsContextValue
  readStandInTask?: NonNullable<WorkbenchServices['standInApi']>['readTask']
  connection: CloudConnectionContextValue | null
  t: TFunction<'common'>
}

/** Route-owned native navigation handles committed commands without React lifecycle mirrors. */
export function createWeworkSchemeService() {
  let input: WeworkSchemeInput | null = null
  let generation = 0
  let navigationOrder = 0
  let focusRequest = 0
  // Deduplicate in-place URLs, but retain each explicit tab or window request.
  let pendingRequests = new Set<SchemeRequest>()
  const openedSchemeIds = new Set<number>()
  let dispose: (() => void) | undefined
  let running = false
  let requested = false
  let previousCloud = ''
  const deferForCloud = (
    request: SchemeRequest,
    deferInRenderer: boolean,
    cloud: CloudConnectionContextValue | null
  ) => {
    if (deferInRenderer) pendingRequests.add(request)
    if (input && cloud?.status !== 'restoring' && cloud?.status !== 'connecting')
      navigateWorkspaceTab(input.tabs, 'task', '/settings/connections')
    return false
  }
  async function open(request: SchemeRequest, deferInRenderer = true): Promise<boolean> {
    if (!input) return false
    const url = typeof request === 'string' ? request : request.url
    const navigate = (tabs: WorkspaceTabsContextValue, kind: 'board' | 'task', route: string) => {
      if (typeof request === 'string') navigateWorkspaceTab(tabs, kind, route)
      else
        return openIndependentPage(
          tabs,
          { kind, contentRoute: route, title: request.title },
          request.target
        )
    }
    const revision = generation
    let destination = parseWeworkScheme(url)
    if (!destination) return true
    const linkKind = destination.kind
    const navigated = () => {
      track('navigation_link_opened', {
        entry: deferInRenderer ? 'in_app' : 'native',
        destination: linkKind,
      })
      return true
    }
    // Only in-place navigation supersedes an earlier in-place request.
    const order = typeof request === 'string' ? ++navigationOrder : undefined
    if (destination.kind === 'interaction') {
      const currentTabs = input.tabs
      const contentRoute = weworkDestinationRoute(destination)
      openRuntimeInteractionsTab(currentTabs, input.t('interactions.title'), contentRoute)
      return navigated()
    }
    if (destination.kind === 'app') {
      const app = resolveDshApp(destination.appId)
      if (!app) {
        if (getDshApps().length === 0) {
          if (deferInRenderer) pendingRequests.add(request)
          return false
        }
        console.warn('[Wework] Rejected an unregistered DSH app deep link')
        return true
      }
      if (app.requiresCloud && (!input.connection?.isConnected || !input.connection.token)) {
        return deferForCloud(request, deferInRenderer, input.connection)
      }
      const contentRoute =
        app.mode === 'native' ? app.path || '/' : `/app/${encodeURIComponent(destination.appId)}`
      const title = input.t(app.labelKey ?? app.id, app.label)
      openAuxiliaryRoute(input.tabs, title, contentRoute)
      return navigated()
    }
    if (destination.kind === 'smart-app') {
      const { smartAppId } = destination
      try {
        const installations = await harnessAppsApi.list()
        if (!input || revision !== generation) return false
        const installation = installations.find(item => item.smartAppId === smartAppId)
        if (installation?.state === 'running') {
          openHarnessAppTab(input.tabs, installation)
          return navigated()
        }
      } catch (error) {
        console.warn('[Wework] Failed to resolve Smart app deep link', error)
      }
      if (!input || revision !== generation) return false
      openAuxiliaryRoute(
        input.tabs,
        input.t('workbench.smart_apps_title', '智能工作台'),
        weworkDestinationRoute(destination)
      )
      return navigated()
    }
    const cloud = input.connection
    if (
      (destination.kind === 'assistant' ||
        destination.kind === 'personal-issue' ||
        (destination.kind === 'board' && destination.projectStore !== 'local')) &&
      (!cloud?.isConnected || !cloud.token)
    ) {
      return deferForCloud(request, deferInRenderer, cloud)
    }
    if (destination.kind === 'personal-issue' && cloud) {
      const client = createHttpClient({
        baseUrl: cloud.apiBaseUrl ?? getRuntimeConfig().apiBaseUrl,
        getToken: () => cloud.token,
        redirectOnUnauthorized: false,
      })
      const issueId = destination.issueId
      const movedProjectId = await createPersonalIssuesApi(client)
        .issueDetail(issueId)
        .then(detailProjectId, () => null)
      if (
        !input ||
        revision !== generation ||
        cloud.user?.id !== input.connection?.user?.id ||
        cloud.apiBaseUrl !== input.connection?.apiBaseUrl
      )
        return false
      // A superseded native request is consumed so it cannot replay on the next drain.
      if (order !== undefined && order !== navigationOrder) return true
      if (movedProjectId) {
        destination = {
          kind: 'board',
          projectId: movedProjectId,
          itemId: issueId,
        }
      }
    }
    if (
      destination.kind === 'task' &&
      destination.taskId.startsWith('stand-in-chat-') &&
      input.readStandInTask
    ) {
      const readTask = input.readStandInTask
      const userId = cloud?.user?.id
      const apiBaseUrl = cloud?.apiBaseUrl
      const isCurrent = () =>
        input &&
        revision === generation &&
        (order === undefined || order === navigationOrder) &&
        input.connection?.user?.id === userId &&
        input.connection?.apiBaseUrl === apiBaseUrl
      const sameConnectivity = () => input?.connection?.isConnected === cloud?.isConnected
      const { deviceId, taskId } = destination
      const result = await readTask(deviceId, taskId).catch(() => null)
      if (!input || !isCurrent()) return true
      const task = result?.task
      const origin = task?.runtimeHandle?.origin as Record<string, unknown> | undefined
      if (
        sameConnectivity() &&
        task &&
        origin?.type === 'stand_in_identity' &&
        typeof origin.userId === 'number' &&
        origin.conversationScope == null &&
        task.runtimeHandle?.standInIdentityHistorical !== true
      ) {
        const roleId = typeof origin.standInId === 'string' ? origin.standInId : undefined
        const identity = standInConversationTaskId(origin.userId, roleId)
        if (isStandInConversationInstance(task, identity)) {
          const current = await readTask(deviceId, identity, {
            resolveIdentityConversation: true,
          }).catch(() => null)
          if (!input || !isCurrent()) return true
          if (sameConnectivity() && current?.task?.taskId === taskId) {
            await navigate(
              input.tabs,
              'task',
              `/stand-in?${new URLSearchParams({ deviceId, userId: String(origin.userId), profileId: roleId ?? '@primary' })}`
            )
            return navigated()
          }
        }
      }
    }
    await navigate(
      input.tabs,
      destination.kind === 'task' || destination.kind === 'assistant' ? 'task' : 'board',
      weworkDestinationRoute(
        destination,
        destination.kind === 'personal-issue' ||
          (destination.kind === 'board' && destination.itemId)
          ? `${Date.now()}-${++focusRequest}`
          : undefined
      )
    )
    return navigated()
  }
  async function drain() {
    if (import.meta.env.VITE_WEWORK_E2E === 'true') {
      console.info('[wework-scheme] drain ' + JSON.stringify({ hasInput: Boolean(input), running }))
    }
    if (!input || !isElectronRuntime() || getDesktopWindowLabel() !== 'main') return
    requested = true
    if (running) return
    running = true
    const revision = generation
    try {
      while (requested && input && revision === generation) {
        requested = false
        const requests = await invokeDesktopHost<Array<{ id: number; url: string }>>(
          'navigation.pendingSchemes'
        )
        for (const request of requests) {
          if (!input || revision !== generation) break
          if (!openedSchemeIds.has(request.id)) {
            const opened = await open(request.url, false)
            if (import.meta.env.VITE_WEWORK_E2E === 'true') {
              console.info(
                '[wework-scheme] resolved ' +
                  JSON.stringify({
                    id: request.id,
                    kind: parseWeworkScheme(request.url)?.kind,
                    opened,
                  })
              )
            }
            if (!opened) continue
            if (!input || revision !== generation) break
            openedSchemeIds.add(request.id)
          }
          try {
            await invokeDesktopHost('navigation.acknowledgeScheme', { id: request.id })
            if (revision === generation) openedSchemeIds.delete(request.id)
          } catch (error) {
            console.error('[Wework] Failed to acknowledge scheme navigation', error)
          }
        }
      }
    } catch (error) {
      console.error('[Wework] Scheme navigation failed', error)
    } finally {
      running = false
      if (requested && input && revision !== generation) void drain()
    }
  }
  function retryPendingSchemes() {
    const pending = pendingRequests
    pendingRequests = new Set()
    const revision = generation
    // Let the renderer commit each independent tab before opening the next one.
    const replay = async () => {
      for (const request of pending) {
        if (!input || revision !== generation) return
        if (typeof request === 'string') void open(request)
        else {
          await open(request)
          if (request.target === 'tab') await new Promise(resolve => setTimeout(resolve, 0))
        }
      }
    }
    void replay()
    void drain()
  }
  return {
    observe(next: WeworkSchemeInput) {
      input = next
      const starting = !dispose
      if (!dispose) {
        const custom = (event: Event) => void open((event as CustomEvent<SchemeRequest>).detail)
        const click = (event: MouseEvent) => {
          const target = event.target instanceof Element ? event.target.closest('a[href]') : null
          const url = target?.getAttribute('href')
          if (!url?.startsWith('wework:')) return
          event.preventDefault()
          event.stopPropagation()
          void open(url)
        }
        window.addEventListener(WEWORK_OPEN_SCHEME_EVENT, custom)
        document.addEventListener('click', click, true)
        const stopSlots = subscribeDshSlot(WEWORK_DSH_SLOTS.app, retryPendingSchemes)
        const stopHost =
          isElectronRuntime() && getDesktopWindowLabel() === 'main'
            ? subscribeDesktopHostEvents(event => {
                if (event.type === 'wework-scheme-requested') void drain()
              })
            : undefined
        dispose = () => {
          window.removeEventListener(WEWORK_OPEN_SCHEME_EVENT, custom)
          document.removeEventListener('click', click, true)
          stopSlots()
          stopHost?.()
        }
      }
      const cloud = JSON.stringify([next.connection?.isConnected, next.connection?.token])
      if (cloud !== previousCloud && next.connection?.isConnected && next.connection.token)
        retryPendingSchemes()
      else if (starting) void drain()
      previousCloud = cloud
    },
    suspend() {
      input = null
    },
    disconnect() {
      input = null
      generation += 1
      requested = false
      dispose?.()
      dispose = undefined
      previousCloud = ''
    },
  }
}
