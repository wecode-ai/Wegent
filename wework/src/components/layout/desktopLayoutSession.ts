import { subscribeArchivedCleanupError } from '@/components/settings/archivedConversationsSettingsState'
import type { DesktopLayoutState } from './desktopLayoutState'
import { SIDEBAR_AUTO_COLLAPSE_WINDOW_WIDTH } from './desktopLayoutState'
import {
  createDesktopLayoutConversations,
  type DesktopLayoutConversationInput,
} from './desktopLayoutConversations'
import type { createWorkspaceTabsSession } from '@/features/workspace-tabs/workspaceTabsSession'
import { workspaceTabForId } from '@/features/workspace-tabs/workspaceDisplayTabs'
import { stripAppBasePath } from '@/config/runtime'
import { isSettingsRoute, navigateTo } from '@/lib/navigation'
import { writeSettingsReturnPath } from '@/features/workspace-tabs/settingsReturnPath'
import { consumeNewChatComposerRequest } from '@/lib/workbenchComposerFocus'
import { hasPendingSmartAppDevelopmentPreview } from '@/features/harness-apps/smartAppDevelopmentPreview'
import type { ScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import { listLocalHarnessSessions } from '@/lib/local-terminal'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { LocalHarnessWorkbenchSession } from './localHarnessWorkbench'

export interface DesktopLayoutInput extends DesktopLayoutConversationInput {
  archiveFailureNotice(): string
  routeActive: boolean
  surfaceKind?: 'task' | 'board'
  ownedRoute: string
  showHarnessSessions: boolean
  sidebarCollapsed: boolean
  blankPaneKey: string
  draftStore: ScopedDraftStore
  activatePane(paneKey: string): void
  services: WorkbenchServices
}
interface AccountOwner {
  ownershipKey: string
  entries: Map<string, { retire(): void }>
}
const owners = new WeakMap<
  ReturnType<typeof createWorkspaceTabsSession>,
  Map<string, AccountOwner>
>()

/** Layout snapshots, native exports and restoration queries belong to the actual window/tab owner. */
export function createDesktopLayoutSession(
  state: DesktopLayoutState,
  ownershipKey: string,
  tabs: ReturnType<typeof createWorkspaceTabsSession> | null,
  tabId?: string
) {
  let input: DesktopLayoutInput | null = null
  let accountOwner: AccountOwner | null = null
  let entryKey = ''
  let uiDetached = true
  let observers = 0
  let observationVersion = 0
  let retired = false
  let stopTabs: (() => void) | null = null
  let stopArchived: (() => void) | null = null
  let stopState: (() => void) | null = null
  let previousShowHarnessSessions: boolean | undefined
  let previousServices: WorkbenchServices | null = null
  let previousBlankKey: string | null = null
  let harnessGeneration = 0
  let scheduled = false
  let previousPath = stripAppBasePath(window.location.pathname)
  let settingsReturnPath = previousPath === '/todo' ? '/todo' : '/'
  const key = tabId ?? 'main'
  const inputs = () => {
    if (!input) throw new Error('Layout owner is not committed')
    return input
  }
  const isHeld = () => {
    if (retired || !input) return false
    if (!tabs) return observers > 0
    const snapshot = tabs.getSessionSnapshot()
    return (
      owners.get(tabs)?.get(key) === accountOwner &&
      snapshot.active &&
      (!tabId || workspaceTabForId(snapshot.state.tabs, tabId) !== undefined)
    )
  }
  const isActive = () =>
    isHeld() &&
    Boolean(input?.routeActive) &&
    (!tabs || !tabId || tabs.getSessionSnapshot().state.activeTabId === tabId)
  const conversations = createDesktopLayoutConversations({
    ownershipKey,
    inputs,
    isHeld,
    isActive: () => isActive() && input?.surfaceKind !== 'board',
  })
  const currentRoute = () => {
    if (tabs && tabId)
      return (
        workspaceTabForId(tabs.getSessionSnapshot().state.tabs, tabId)?.contentRoute ??
        inputs().ownedRoute
      )
    return inputs().ownedRoute
  }
  async function queryHarness(openSessionId?: string | null) {
    const generation = ++harnessGeneration
    const mutationRevision = state.getHarnessRevision()
    try {
      const rows = await listLocalHarnessSessions()
      if (
        !isHeld() ||
        generation !== harnessGeneration ||
        mutationRevision !== state.getHarnessRevision()
      )
        return
      const route = inputs().ownedRoute
      const targetId =
        openSessionId ??
        (route.startsWith('/?harnessSession=')
          ? new URLSearchParams(route.slice(2)).get('harnessSession')
          : null)
      let selectedId: string | undefined
      const sessions: LocalHarnessWorkbenchSession[] = rows.map(session => {
        if (session.session_id === targetId) selectedId = session.session_id
        return {
          sessionId: session.session_id,
          harnessId: session.harness_id,
          title: session.title,
          cwd: session.cwd,
          createdAt: session.created_at,
          isPrimary: session.is_primary,
          projectId: session.project_id,
          active: session.active,
          modelKey: session.model_key,
          pluginRoots: session.plugin_roots?.length ? session.plugin_roots : undefined,
          proxyToken: session.proxy_token,
        }
      })
      state.replaceRestoredHarnessSessions(sessions)
      if (selectedId) {
        state.setActiveLocalHarnessSessionId(selectedId)
        if (openSessionId) navigateTo('/')
      }
    } catch (error) {
      if (isHeld() && generation === harnessGeneration)
        console.error('Failed to restore local harness sessions:', error)
    }
  }
  function activateBlankComposer() {
    if (!isHeld()) return
    state.setTaskView('workbench')
    state.setActiveLocalHarnessSessionId(null)
    inputs().activatePane(inputs().blankPaneKey)
  }
  function consumeComposer() {
    if (isHeld() && consumeNewChatComposerRequest(tabId)) activateBlankComposer()
  }
  function retire() {
    if (retired) return
    retired = true
    state.retire()
    harnessGeneration += 1
    conversations.retire()
    stopTabs?.()
    stopTabs = null
    stopArchived?.()
    stopArchived = null
    stopState?.()
    stopState = null
    if (accountOwner?.entries.get(entryKey)?.retire === retire)
      accountOwner.entries.delete(entryKey)
    if (
      tabs &&
      accountOwner &&
      !accountOwner.entries.size &&
      owners.get(tabs)?.get(key) === accountOwner
    )
      owners.get(tabs)?.delete(key)
  }
  function schedule() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (isHeld()) reconcile(false)
    })
  }
  function reconcile(attached: boolean) {
    if (!isHeld() || !input) {
      retire()
      return
    }
    const changedServices = previousServices !== input.services
    const changedSurface = previousShowHarnessSessions !== input.showHarnessSessions
    if (attached || changedServices || changedSurface) {
      harnessGeneration += 1
      if (input.showHarnessSessions) void queryHarness()
    }
    previousServices = input.services
    previousShowHarnessSessions = input.showHarnessSessions
    conversations.reconcile()
    if (attached || previousBlankKey !== input.blankPaneKey) {
      // Restored layouts can keep a runtime pane selected. Activate only the
      // intended builder pane, without broadcasting a new-chat reset to all tabs.
      if (
        consumeNewChatComposerRequest(tabId) ||
        hasPendingSmartAppDevelopmentPreview(input.draftStore, input.blankPaneKey)
      )
        activateBlankComposer()
    }
    previousBlankKey = input.blankPaneKey
    if (
      !input.sidebarCollapsed &&
      !state.getSnapshot().sidebarAutoCollapsed &&
      state.getSnapshot().sidebarPreviewOpen
    )
      state.setSidebarPreviewOpen(false)
  }
  return {
    state,
    isHeld,
    isActive,
    consumeComposer,
    activateBlankComposer,
    captureOwner() {
      const services = inputs().services
      return { isCurrent: () => isHeld() && inputs().services === services }
    },
    onHarnessSessionsChanged(event: CustomEvent<{ openSessionId?: string | null }>) {
      if (isHeld() && input?.showHarnessSessions) void queryHarness(event.detail?.openSessionId)
    },
    onResize() {
      if (isHeld())
        state.setSidebarAutoCollapsed(window.innerWidth <= SIDEBAR_AUTO_COLLAPSE_WINDOW_WIDTH)
    },
    onLocation() {
      if (!isHeld()) return
      const path = stripAppBasePath(window.location.pathname)
      if (isSettingsRoute(path) && !isSettingsRoute(previousPath) && isActive()) {
        settingsReturnPath = currentRoute()
        if (!tabs) writeSettingsReturnPath(settingsReturnPath)
      }
      previousPath = path
      state.setCurrentPath(path)
      state.setSettingsOpen(isSettingsRoute(path))
    },
    rememberSettingsReturnPath() {
      if (!isHeld()) return
      settingsReturnPath = currentRoute()
      writeSettingsReturnPath(settingsReturnPath)
    },
    getSettingsReturnPath: () => settingsReturnPath,
    observe(next: DesktopLayoutInput) {
      return {
        subscribe(listener: () => void) {
          const attached = uiDetached
          uiDetached = false
          input = next
          retired = false
          if (tabs) {
            let entries = owners.get(tabs)
            if (!entries) {
              entries = new Map()
              owners.set(tabs, entries)
            }
            let group = entries.get(key)
            if (group && group.ownershipKey !== ownershipKey) {
              entries.delete(key)
              for (const previous of [...group.entries.values()]) previous.retire()
              group = undefined
            }
            if (!group) {
              group = { ownershipKey, entries: new Map() }
              entries.set(key, group)
            }
            const nextEntry = next.surfaceKind ?? 'legacy'
            const previous = group.entries.get(nextEntry)
            if (previous?.retire !== retire) previous?.retire()
            if (
              accountOwner &&
              entryKey !== nextEntry &&
              accountOwner.entries.get(entryKey)?.retire === retire
            )
              accountOwner.entries.delete(entryKey)
            entryKey = nextEntry
            accountOwner = group
            entries.set(key, group)
            group.entries.set(entryKey, { retire })
          }
          observers += 1
          observationVersion += 1
          state.activate()
          const unsubscribe = state.subscribe(listener)
          if (!stopTabs && tabs) stopTabs = tabs.subscribeSession(() => reconcile(false))
          if (!stopState) stopState = state.subscribe(schedule)
          if (!stopArchived)
            stopArchived = subscribeArchivedCleanupError((failedKey, firstFailure) => {
              if (failedKey && firstFailure && isActive()) {
                state.setNotice({ message: inputs().archiveFailureNotice(), tone: 'error' })
              }
            })
          reconcile(attached)
          return () => {
            unsubscribe()
            observers -= 1
            const version = ++observationVersion
            queueMicrotask(() => {
              if (observationVersion !== version || observers) return
              uiDetached = true
              if (!isHeld()) retire()
            })
          }
        },
      }
    },
  }
}
export type DesktopLayoutSession = ReturnType<typeof createDesktopLayoutSession>
