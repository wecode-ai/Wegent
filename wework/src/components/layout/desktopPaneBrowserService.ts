import { recordBrowserStatesDelta } from '@/features/browser-tabs/browserMentions'
import {
  closeEmbeddedBrowsers,
  listenEmbeddedBrowserPanelShortcuts,
  listenEmbeddedBrowserPopupRequests,
  listenEmbeddedBrowserShortcuts,
  migrateEmbeddedBrowserLabelSequence,
  type EmbeddedBrowserOpenRequest,
  type EmbeddedBrowserShortcutAction,
} from '@/lib/embedded-browser'
import {
  findBrowserTabByPopupParent,
  isDuplicateBrowserPopupRequest,
} from '@/features/browser-tabs/browserPopupRouting'
import { openPendingSmartAppDevelopmentPreview } from '@/features/harness-apps/smartAppDevelopmentPreview'
import type { ScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import {
  releaseHarnessAppPreview,
  trackHarnessAppPreview,
} from '@/features/harness-apps/synchronizeHarnessAppTabs'
import type { WorkbenchPaneWorkspaceState } from './desktopWorkbenchMainHelpers'
import {
  browserLabelForRightWorkspaceTab,
  isRightWorkspaceBrowserTab,
} from './desktopWorkbenchMainHelpers'
import { sameBrowserTab, type DesktopPaneWorkspaceState } from './desktopPaneWorkspaceState'
import type { DesktopPaneWorkspaceSession } from './desktopPaneWorkspaceSession'
import type {
  RightWorkspaceBrowserState,
  RightWorkspaceBrowserTab,
} from './workspace-panels/RightWorkspacePanel'

export type DesktopPaneBrowserPanelShortcut =
  | 'toggle'
  | 'close'
  | 'new-tab'
  | 'reopen-tab'
  | 'select-tab-1'
  | 'select-tab-2'
  | 'select-tab-3'
  | 'select-tab-4'
  | 'select-tab-5'
  | 'select-tab-6'
  | 'select-tab-7'
  | 'select-tab-8'
  | 'select-tab-last'

const PANEL_LEVEL_BROWSER_SHORTCUTS = new Set<EmbeddedBrowserShortcutAction>([
  'new-tab',
  'reopen-tab',
  'select-tab-1',
  'select-tab-2',
  'select-tab-3',
  'select-tab-4',
  'select-tab-5',
  'select-tab-6',
  'select-tab-7',
  'select-tab-8',
  'select-tab-last',
])

export interface DesktopPaneBrowserInput {
  paneKey: string
  draftStore: ScopedDraftStore
  active: boolean
  visible: boolean
  workspaceTabId?: string
  sourceBrowserLabel: string
  initialBlankWorkspaceState: WorkbenchPaneWorkspaceState | null
  currentTaskKey: string | null
  pendingBrowserOpenRequest: EmbeddedBrowserOpenRequest | null
  routeBrowserOpenRequest(request: EmbeddedBrowserOpenRequest, assignedToPane?: boolean): void
  openBrowserTab(
    request?: EmbeddedBrowserOpenRequest | null,
    tab?: RightWorkspaceBrowserTab,
    overrides?: Partial<RightWorkspaceBrowserState>
  ): RightWorkspaceBrowserTab
  loadSmartPreview(
    tab: RightWorkspaceBrowserTab,
    installationId: string,
    reload: boolean,
    displayName?: string
  ): Promise<void>
  onBrowserPanelShortcut(
    action: DesktopPaneBrowserPanelShortcut,
    tab: RightWorkspaceBrowserTab
  ): void
  onBrowserOpenRequestHandled(paneKey: string, requestId: string): void
}
/** Native popup routing, transferred browser labels and development previews share pane ownership. */
export function createDesktopPaneBrowserService(
  state: DesktopPaneWorkspaceState,
  resources: DesktopPaneWorkspaceSession['resources']
) {
  let input: DesktopPaneBrowserInput | null = null
  let popup: ReturnType<typeof listenEmbeddedBrowserPopupRequests> = null
  let popupGeneration = 0
  let panelShortcutLabel: string | null = null
  let releasePanelShortcutListener: ReturnType<typeof listenEmbeddedBrowserPanelShortcuts> = null
  let browserShortcutGeneration = 0
  let releaseBrowserShortcutPromise: ReturnType<typeof listenEmbeddedBrowserShortcuts> = null
  let migration: AbortController | null = null
  let migrationKey: string | null = null
  let previousActive = false
  let running = false
  function releasePopup() {
    popupGeneration += 1
    const previous = popup
    popup = null
    void previous
      ?.then(unlisten => unlisten())
      .catch(error => console.error('[Wework] Failed to release browser popup routing', error))
  }

  function releasePanelShortcut() {
    browserShortcutGeneration += 1
    releasePanelShortcutListener?.()
    releasePanelShortcutListener = null
    const previousShortcut = releaseBrowserShortcutPromise
    releaseBrowserShortcutPromise = null
    void previousShortcut
      ?.then(unlisten => unlisten())
      .catch(error => console.error('[Wework] Failed to release browser shortcut listener', error))
    panelShortcutLabel = null
  }

  function reconcilePanelShortcut(visible: boolean) {
    const { rightPanelView, browserStates } = state.getSnapshot()
    const label =
      visible && isRightWorkspaceBrowserTab(rightPanelView)
        ? (browserStates[rightPanelView]?.label ?? null)
        : null
    if (label === panelShortcutLabel) return
    releasePanelShortcut()
    if (!label) return
    panelShortcutLabel = label
    const shortcutGeneration = ++browserShortcutGeneration
    releasePanelShortcutListener = listenEmbeddedBrowserPanelShortcuts(
      label,
      (request, shortcut) => {
        if (!running || !input?.visible) return
        const snapshot = state.getSnapshot()
        if (!isRightWorkspaceBrowserTab(snapshot.rightPanelView)) return
        const browser = snapshot.browserStates[snapshot.rightPanelView]
        if (browser?.label !== request.label) return
        if (browser.nativeLabel && browser.nativeLabel !== request.nativeLabel) return
        if (shortcut === 'close-panel-tab-request') {
          if (!snapshot.rightPanelOpen || !browser.nativeLabel) return
          input.onBrowserPanelShortcut('close', snapshot.rightPanelView)
        } else {
          input.onBrowserPanelShortcut('toggle', snapshot.rightPanelView)
        }
      }
    )
    releaseBrowserShortcutPromise = listenEmbeddedBrowserShortcuts(request => {
      if (!running || shortcutGeneration !== browserShortcutGeneration || !input?.visible) return
      if (!PANEL_LEVEL_BROWSER_SHORTCUTS.has(request.action)) return
      const snapshot = state.getSnapshot()
      if (!snapshot.rightPanelOpen || !isRightWorkspaceBrowserTab(snapshot.rightPanelView)) return
      const browser = snapshot.browserStates[snapshot.rightPanelView]
      if (browser?.label !== request.label) return
      if (browser.nativeLabel && browser.nativeLabel !== request.nativeLabel) return
      input.onBrowserPanelShortcut(
        request.action as DesktopPaneBrowserPanelShortcut,
        snapshot.rightPanelView
      )
    }, label)
  }
  function closePreviews(
    removed: ReadonlyArray<readonly [RightWorkspaceBrowserTab, RightWorkspaceBrowserState]>,
    stopped = false
  ) {
    if (!removed.length) return
    const snapshot = state.getSnapshot()
    const states = snapshot.browserStates
    const next = { ...states }
    for (const [tab, browser] of removed) {
      resources.smartAppDevelopmentPreviewRequestsRef.current.set(
        tab,
        (resources.smartAppDevelopmentPreviewRequestsRef.current.get(tab) ?? 0) + 1
      )
      if (!stopped && browser.developmentPreview)
        void releaseHarnessAppPreview(browser.developmentPreview)
      delete next[tab]
    }
    void closeEmbeddedBrowsers(removed.map(([, browser]) => browser)).catch(error =>
      console.error('Failed to close Smart app browsers with their workspace tabs:', error)
    )
    const closedTabs = new Set(removed.map(([tab]) => tab))
    recordBrowserStatesDelta(states, next, [...closedTabs])
    const tabs = snapshot.rightPanelTabs.filter(
      tab => !closedTabs.has(tab as RightWorkspaceBrowserTab)
    )
    state.replaceSnapshot({
      ...snapshot,
      browserStates: next,
      rightPanelTabs: tabs,
      rightPanelOpen: tabs.length ? snapshot.rightPanelOpen : false,
      rightPanelExpanded: tabs.length ? snapshot.rightPanelExpanded : false,
      rightPanelView: !tabs.length
        ? 'launcher'
        : closedTabs.has(snapshot.rightPanelView as RightWorkspaceBrowserTab)
          ? tabs[tabs.length - 1]
          : snapshot.rightPanelView,
    })
  }
  function closeStoppedPreviews(views: ReadonlyMap<string, RightWorkspaceBrowserTab>) {
    const { browserStates } = state.getSnapshot()
    const removed: [RightWorkspaceBrowserTab, RightWorkspaceBrowserState][] = []
    for (const [viewId, tab] of views) {
      const browser = browserStates[tab]
      if (browser?.developmentPreview?.viewId === viewId) removed.push([tab, browser])
    }
    closePreviews(removed, true)
  }
  return {
    adoptPreviews(load: DesktopPaneBrowserInput['loadSmartPreview']) {
      for (const [tab, browser] of Object.entries(state.getSnapshot().browserStates)) {
        const preview = browser?.developmentPreview
        if (!preview) continue
        const key = tab as RightWorkspaceBrowserTab
        trackHarnessAppPreview(preview.viewId, key, closeStoppedPreviews)
        // The old session invalidated pending results. Rejoin the same runtime under its lock.
        if (preview.status === 'starting' || preview.status === 'reloading')
          void load(key, preview.installationId, false, preview.displayName)
      }
    },
    reconcile(next: DesktopPaneBrowserInput) {
      input = next
      running = true
      reconcilePanelShortcut(next.visible)
      if (!popup) {
        const generation = ++popupGeneration
        popup = listenEmbeddedBrowserPopupRequests(request => {
          if (!running || generation !== popupGeneration || !input) return
          const parent = findBrowserTabByPopupParent(
            state.getSnapshot().browserStates,
            request.parentLabel,
            request.parentNativeLabel
          )
          if (
            !parent ||
            isDuplicateBrowserPopupRequest(
              resources.recentBrowserPopupRequestsRef.current,
              parent,
              request.url
            )
          )
            return
          input.routeBrowserOpenRequest({
            id: request.popupId,
            url: request.url,
            baseLabel: input.sourceBrowserLabel,
            source: 'popup',
            disposition: 'new-tab',
            parentLabel: request.parentLabel,
            ...(request.agentAttributed ? { agentAttributed: true } : {}),
          })
        })
      }
      const transferKey =
        next.initialBlankWorkspaceState && next.currentTaskKey
          ? JSON.stringify([next.currentTaskKey, next.sourceBrowserLabel])
          : null
      if (transferKey !== migrationKey) {
        migration?.abort()
        migration = null
        migrationKey = transferKey
        if (transferKey) {
          const controller = new AbortController()
          migration = controller
          const mappings = Object.entries(
            next.initialBlankWorkspaceState?.browserStates ?? {}
          ).flatMap(([tab, browser]) =>
            browser?.label
              ? [
                  {
                    tab: tab as RightWorkspaceBrowserTab,
                    fromLabel: browser.label,
                    ownerLabel: next.sourceBrowserLabel,
                    toLabel: browserLabelForRightWorkspaceTab(
                      next.sourceBrowserLabel,
                      tab as RightWorkspaceBrowserTab
                    ),
                    waitForSource: Boolean(browser.nativeLabel || browser.openRequest),
                  },
                ]
              : []
          )
          void migrateEmbeddedBrowserLabelSequence(mappings, {
            signal: controller.signal,
            onMigrated: ({ tab, toLabel }) => {
              if (!running || controller.signal.aborted) return
              state.setBrowserStates(current => {
                const browser = current[tab]
                return !browser || browser.label === toLabel
                  ? current
                  : recordBrowserStatesDelta(
                      current,
                      {
                        ...current,
                        [tab]: { ...browser, label: toLabel, ownerLabel: next.sourceBrowserLabel },
                      },
                      [tab]
                    )
              })
            },
          }).catch(error => console.error('Failed to migrate embedded browser label:', error))
        }
      }
      const pending = next.pendingBrowserOpenRequest
      if (pending && resources.routedBrowserOpenRequestIdRef.current !== pending.id) {
        resources.routedBrowserOpenRequestIdRef.current = pending.id
        if (pending.expiresAt === undefined || pending.expiresAt > Date.now()) {
          next.routeBrowserOpenRequest(pending, true)
        }
        next.onBrowserOpenRequestHandled(next.paneKey, pending.id)
      }
      if (next.active && !previousActive) {
        openPendingSmartAppDevelopmentPreview(next.draftStore, next.paneKey, preview => {
          const viewId = crypto.randomUUID()
          const tab = next.openBrowserTab(null, undefined, {
            label: `smart-app-preview:${viewId}`,
            developmentPreview: {
              installationId: preview.installationId,
              viewId,
              displayName: preview.displayName,
              workspaceTabId: next.workspaceTabId,
              status: 'starting',
              verificationStatus: 'unverified',
            },
          })
          trackHarnessAppPreview(viewId, tab, closeStoppedPreviews)
          // The pane now owns the preview. Runtime startup can outlive this draft.
          void next
            .loadSmartPreview(tab, preview.installationId, false, preview.displayName)
            .catch(error => console.error('Failed to start development preview:', error))
        })
      }
      previousActive = next.active
    },
    closeWorkspaceTabs(closedTabIds: ReadonlySet<string>) {
      if (!input) return
      const states = state.getSnapshot().browserStates
      const removed = Object.entries(states).flatMap(([tab, browser]) => {
        const preview = browser?.developmentPreview
        const owner = preview?.workspaceTabId ?? input?.workspaceTabId
        return preview && owner && closedTabIds.has(owner)
          ? [[tab as RightWorkspaceBrowserTab, browser] as const]
          : []
      })
      closePreviews(removed)
    },
    suspend() {
      running = false
      previousActive = false
      releasePopup()
      releasePanelShortcut()
      migration?.abort()
      migration = null
      migrationKey = null
    },
    disposePreviews(replacement?: DesktopPaneWorkspaceState) {
      const previews: RightWorkspaceBrowserState[] = []
      const target = replacement?.getSnapshot().browserStates
      const transferred: RightWorkspaceBrowserTab[] = []
      const updates: NonNullable<WorkbenchPaneWorkspaceState['browserStates']> = {}
      for (const [tab, browser] of Object.entries(state.getSnapshot().browserStates)) {
        const preview = browser?.developmentPreview
        if (!preview) continue
        const key = tab as RightWorkspaceBrowserTab
        const next = target?.[key]
        // Transfer live ownership only between matching panes, never from saved state.
        if (
          sameBrowserTab(next, browser) &&
          (!next.developmentPreview || next.developmentPreview.viewId === preview.viewId)
        ) {
          updates[key] = {
            ...next,
            developmentPreview:
              preview.verificationStatus === 'running'
                ? { ...preview, verificationStatus: 'unverified' }
                : preview,
          }
          transferred.push(key)
          continue
        }
        void releaseHarnessAppPreview(preview)
        previews.push(browser)
      }
      if (target && transferred.length)
        replacement?.setBrowserStates(
          recordBrowserStatesDelta(target, { ...target, ...updates }, transferred)
        )
      void closeEmbeddedBrowsers(previews).catch(error =>
        console.error('Failed to close Smart app browsers during workbench disposal:', error)
      )
    },
  }
}
