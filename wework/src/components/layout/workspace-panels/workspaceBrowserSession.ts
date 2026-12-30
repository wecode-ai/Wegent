import { deviceSurfaceExtension } from '@extensions/device-surface'
import { pollWorkbenchPresentation } from '@/desktop/workbenchWindowActivity'
import {
  canUseEmbeddedBrowser,
  consumeEmbeddedBrowserLabelTransfer,
  setEmbeddedBrowserAnnotationOriginalView,
  setEmbeddedBrowserFindOpen,
  EMBEDDED_BROWSER_DEBUG_PANEL_VISIBILITY_EVENT,
  EMBEDDED_BROWSER_OCCLUSION_EVENT,
  type EmbeddedBrowserOcclusionChange,
} from '@/lib/embedded-browser'
import { isElectronRuntime } from '@/lib/runtime-environment'
import {
  embeddedBrowserOverlayMutationAffectsVisibility,
  hasEmbeddedBrowserOverlayConflict,
} from '@/lib/embedded-browser-overlay'
import { BROWSER_ZOOM_DEFAULT_PERCENT } from '@/lib/browser-zoom'
import { browserAgentApprovalSource } from '@/features/notifications/browserAgentApprovalSource'
import { createBrowserDownloads } from './workspaceBrowserDownloads'
import { createBrowserNavigation } from './workspaceBrowserNavigation'
import { createBrowserViewport } from './workspaceBrowserViewport'
import { createBrowserViewportObserver } from './workspaceBrowserViewportObserver'
import { createBrowserAnnotations } from './workspaceBrowserAnnotations'
import { createBrowserActions } from './workspaceBrowserActions'
import {
  observeBrowserFindRequests,
  observeBrowserNativeEvents,
} from './workspaceBrowserNativeEvents'
import { readRightWorkspacePanelLayoutRect } from './rightWorkspacePanelGeometry'
import { browserDisplay } from '@/features/browser-tabs/browserProfile'
import {
  browserOcclusionReducer,
  createBrowserSessionInitial,
  DOWNLOAD_PEEK_DURATION_MS,
  EMBEDDED_BROWSER_STATE_INTERVAL_MS,
  hasQueuedBrowserAnnotationTweaks,
  type BrowserSessionActions,
  type BrowserSessionDom,
  type BrowserSessionModel,
  type BrowserSessionOptions,
  type BrowserSessionState,
} from './workspaceBrowserSessionTypes'

/** One logical browser tab owns native event state; React visibility never closes its session. */
export function createWorkspaceBrowserSession(
  initial: BrowserSessionOptions,
  dom: BrowserSessionDom
) {
  const initialState = createBrowserSessionInitial(initial)
  let state = initialState.state
  let options = initial
  let actions: BrowserSessionActions | null = null
  const listeners = new Set<() => void>()
  let sessionObserved = false
  let pendingListenerNotify = false
  let initializedDevice = false
  let stopEvents: (() => void) | null = null
  let nativeEventObserver: ReturnType<typeof observeBrowserNativeEvents> | null = null
  let overlayObserver: MutationObserver | null = null
  let overlayFrame: number | null = null
  let stopPagePolling: (() => void) | undefined
  let peekTimer: number | null = null
  let findTimer: number | null = null
  let observationGeneration = 0
  let scheduled = false
  let previousState: BrowserSessionState | null = null
  let previousFindEnabled = false
  let previousFindHost: string | null = null
  let previousOptions: BrowserSessionOptions | null = null
  let registeredVisibleLabel: string | null = null
  let stopFindRequests: (() => void) | null = null
  let observedTabLabel: string | null = null
  let stopAgentState: (() => void) | null = null
  const syncTabStateObservation = (label: string | null) => {
    if (observedTabLabel === label) return
    stopAgentState?.()
    observedTabLabel = label
    stopAgentState = label
      ? browserAgentApprovalSource.subscribeAgentState(label, event =>
          model.set('agentState', event)
        )
      : null
  }
  const syncVisibleBrowserLabel = (nextLabel: string | null) => {
    if (registeredVisibleLabel === nextLabel) return
    stopFindRequests?.()
    stopFindRequests = nextLabel ? observeBrowserFindRequests(model) : null
    if (registeredVisibleLabel) {
      browserAgentApprovalSource.unregisterVisibleBrowserLabel(registeredVisibleLabel)
    }
    registeredVisibleLabel = nextLabel
    if (registeredVisibleLabel) {
      browserAgentApprovalSource.registerVisibleBrowserLabel(registeredVisibleLabel)
    }
  }
  const callbacks = {
    onAddCodeComment: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onAddCodeComment']>>
    ) => {
      if (model.observed) options.onAddCodeComment?.(...args)
    },
    onReplaceBrowserCodeComments: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onReplaceBrowserCodeComments']>>
    ) => {
      if (model.observed) options.onReplaceBrowserCodeComments?.(...args)
    },
    onRemoveBrowserCodeComments: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onRemoveBrowserCodeComments']>>
    ) => {
      if (model.observed) options.onRemoveBrowserCodeComments?.(...args)
    },
    onNativeLabelChange: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onNativeLabelChange']>>
    ) => {
      if (model.observed) options.onNativeLabelChange?.(...args)
    },
    onDocumentChange: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onDocumentChange']>>
    ) => {
      if (model.observed) options.onDocumentChange?.(...args)
    },
    onMediaChange: (...args: Parameters<NonNullable<BrowserSessionOptions['onMediaChange']>>) => {
      if (model.observed) options.onMediaChange?.(...args)
    },
    onDownloadActivityChange: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onDownloadActivityChange']>>
    ) => {
      if (model.observed) options.onDownloadActivityChange?.(...args)
    },
    onFaviconChange: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onFaviconChange']>>
    ) => {
      if (model.observed) options.onFaviconChange?.(...args)
    },
    onLoadingChange: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onLoadingChange']>>
    ) => {
      if (model.observed) options.onLoadingChange?.(...args)
    },
    onTitleChange: (...args: Parameters<NonNullable<BrowserSessionOptions['onTitleChange']>>) => {
      if (model.observed) options.onTitleChange?.(...args)
    },
    onAgentActiveChange: (
      ...args: Parameters<NonNullable<BrowserSessionOptions['onAgentActiveChange']>>
    ) => {
      if (model.observed) options.onAgentActiveChange?.(...args)
    },
    onUrlChange: (...args: Parameters<NonNullable<BrowserSessionOptions['onUrlChange']>>) => {
      if (model.observed) options.onUrlChange?.(...args)
    },
  }
  let guardedOptions: BrowserSessionOptions = { ...initial, ...callbacks }
  const model: BrowserSessionModel = {
    get state() {
      return state
    },
    get options() {
      return guardedOptions
    },
    runtime: initialState.runtime,
    dom,
    get observed() {
      return listeners.size > 0
    },
    get actions() {
      if (!actions) throw new Error('Browser session commands are not initialized')
      return actions
    },
    electronRuntime: isElectronRuntime(),
    embeddedBrowserAvailable: canUseEmbeddedBrowser(),
    get activePageUrl() {
      return state.pageUrl ?? state.currentUrl
    },
    get internalExtensionPage() {
      return Boolean(
        model.activePageUrl && deviceSurfaceExtension.isInternalPageUrl(model.activePageUrl)
      )
    },
    get embeddedBrowserOccluded() {
      return (
        state.browserOcclusion.overlayIds.size > 0 ||
        (options.active &&
          Boolean(state.currentUrl) &&
          state.browserOcclusion.documentOverlayOccluded)
      )
    },
    get pendingCommentContextCount() {
      return Math.max(options.codeCommentCount, options.codeCommentContexts.length)
    },
    get hasQueuedTweaks() {
      return hasQueuedBrowserAnnotationTweaks(state.annotations)
    },
    get originalViewEnabled() {
      return state.annotationMode && model.hasQueuedTweaks && state.originalViewHeld
    },
    get canUsePageFind() {
      return Boolean(model.activePageUrl) && !model.internalExtensionPage
    },
    scheduleReconciliation,
    set(key, update) {
      if (!listeners.size && !sessionObserved) return
      const value = typeof update === 'function' ? update(state[key]) : update
      if (Object.is(state[key], value)) return
      // Invalidate pending guest replies immediately, before the next debounced search.
      if (key === 'findQuery' || key === 'pageUrl') model.runtime.findRequestSequence += 1
      state = { ...state, [key]: value }
      if (listeners.size > 0) {
        for (const listener of listeners) listener()
      } else {
        // State mutated during a synchronous React re-subscription gap; notify on re-attach.
        pendingListenerNotify = true
      }
      scheduleReconciliation()
    },
    dispatchOcclusion(action) {
      model.set('browserOcclusion', current => browserOcclusionReducer(current, action))
    },
  }
  actions = {
    ...createBrowserNavigation(model),
    ...createBrowserDownloads(model),
    ...createBrowserViewport(model),
    ...createBrowserAnnotations(model),
    ...createBrowserActions(model),
  }

  function scheduleReconciliation() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (model.observed) reconcileSession()
    })
  }

  function observeOverlays(active: boolean) {
    if (!active) {
      overlayObserver?.disconnect()
      overlayObserver = null
      return
    }
    if (overlayObserver || typeof MutationObserver === 'undefined') return
    overlayObserver = new MutationObserver(mutations => {
      if (embeddedBrowserOverlayMutationAffectsVisibility(mutations)) recheckOverlay()
    })
    overlayObserver.observe(document.body, {
      attributes: true,
      attributeFilter: [
        'aria-hidden',
        'aria-modal',
        'class',
        'data-embedded-browser-occlusion',
        'hidden',
        'role',
        'style',
      ],
      childList: true,
      subtree: true,
    })
  }

  function recheckOverlay() {
    if (!options.active || overlayFrame !== null || !model.observed) return
    overlayFrame = window.requestAnimationFrame(() => {
      overlayFrame = null
      if (
        !model.observed ||
        !options.active ||
        !model.embeddedBrowserAvailable ||
        !state.currentUrl
      )
        return
      const host = dom.host
      model.dispatchOcclusion({
        type: 'document',
        occluded: Boolean(
          host &&
          hasEmbeddedBrowserOverlayConflict(host, document, readRightWorkspacePanelLayoutRect(host))
        ),
      })
    })
  }

  function reconcileSession() {
    const before = previousState
    const configuration = previousOptions
    const pageChanged = !before || (before.pageUrl ?? before.currentUrl) !== model.activePageUrl
    const findEnabled = pageChanged ? model.canUsePageFind : previousFindEnabled
    if (state.findOpen && (!options.active || !findEnabled)) {
      model.actions.closeFindBar()
    }
    previousState = state
    previousOptions = options
    const activeChanged = configuration?.active !== options.active
    const navigationChanged =
      !before ||
      before.currentUrl !== state.currentUrl ||
      before.browserOpenAttempt !== state.browserOpenAttempt
    const geometryChanged = configuration?.geometry !== options.geometry
    if (
      before?.status !== state.status ||
      configuration?.onLoadingChange !== options.onLoadingChange
    )
      callbacks.onLoadingChange(state.status === 'loading')
    if (
      configuration?.onAgentActiveChange !== options.onAgentActiveChange &&
      configuration?.onAgentActiveChange
    )
      configuration.onAgentActiveChange(false)
    if (
      !before ||
      before.agentState?.status !== state.agentState?.status ||
      before.agentCursor?.visible !== state.agentCursor?.visible ||
      configuration?.onAgentActiveChange !== options.onAgentActiveChange
    ) {
      callbacks.onAgentActiveChange(
        state.agentState?.status === 'running' || Boolean(state.agentCursor?.visible)
      )
    }
    const findHost = model.runtime.nativeBrowserOpen ? model.runtime.nativeLabel : null
    if (
      model.runtime.nativeBrowserOpen &&
      (findHost !== previousFindHost ||
        configuration?.label !== options.label ||
        previousFindEnabled !== findEnabled ||
        before?.findOpen !== state.findOpen)
    ) {
      void setEmbeddedBrowserFindOpen(state.findOpen, options.label, findEnabled).catch(error =>
        console.error('Failed to synchronize browser find state:', error)
      )
    }
    previousFindHost = findHost
    previousFindEnabled = findEnabled
    if (activeChanged) {
      model.runtime.pageStateRequestGeneration += 1
      // Visibility changes do not move focus; only real focus/pointer
      // interaction or full-width expansion hands Cmd/Ctrl+F to the browser.
      model.runtime.findFocusOwned = false
      if (options.active && model.runtime.nativeLabel)
        model.actions.reconcileDownloadSnapshot(model.runtime.nativeLabel)
      if (!options.active) {
        model.set('originalViewHeld', false)
        model.set('occlusionSnapshot', null)
      }
    }
    model.actions.consumeOpenRequest()
    model.actions.consumeAnnotationCommand()
    if (navigationChanged || activeChanged) {
      model.actions.ensureNativeBrowser()
      model.actions.adoptExistingBrowser()
    }
    if (!options.active && activeChanged)
      void model.actions
        .hideEmbeddedBrowser()
        .catch(error => console.error('Failed to hide embedded browser:', error))
    if (
      geometryChanged ||
      activeChanged ||
      navigationChanged ||
      before?.navigationError !== state.navigationError
    ) {
      model.actions.scheduleEmbeddedBrowserBoundsSync(options.active)
      recheckOverlay()
    }
    if (
      before?.status !== state.status &&
      state.status === 'ready' &&
      (state.zoomPercent !== BROWSER_ZOOM_DEFAULT_PERCENT || model.runtime.deviceFitScale !== 1)
    )
      model.actions.scheduleEmbeddedBrowserBoundsSync(options.active)
    if (!model.hasQueuedTweaks && state.originalViewHeld) model.set('originalViewHeld', false)
    const previousOriginal =
      before &&
      before.annotationMode &&
      before.originalViewHeld &&
      hasQueuedBrowserAnnotationTweaks(before.annotations)
    if (
      state.annotationMode &&
      (before?.annotationMode !== state.annotationMode ||
        Boolean(previousOriginal) !== model.originalViewEnabled)
    ) {
      void setEmbeddedBrowserAnnotationOriginalView(model.originalViewEnabled, options.label).catch(
        error => console.error('Failed to update embedded browser original view state:', error)
      )
    }
    const beforeOccluded =
      before &&
      (before.browserOcclusion.overlayIds.size > 0 ||
        (configuration?.active &&
          Boolean(before.currentUrl) &&
          before.browserOcclusion.documentOverlayOccluded))
    if (!model.embeddedBrowserOccluded && state.occlusionSnapshot)
      model.set('occlusionSnapshot', null)
    if (
      !before ||
      before.browserOcclusion.generation !== state.browserOcclusion.generation ||
      Boolean(beforeOccluded) !== model.embeddedBrowserOccluded ||
      before.occlusionCaptureRetry !== state.occlusionCaptureRetry ||
      activeChanged
    ) {
      model.runtime.occlusionSnapshotReady = model.electronRuntime || !model.embeddedBrowserOccluded
      void model.actions
        .syncOcclusionState(state.browserOcclusion.generation)
        .catch(error =>
          console.error('Failed to sync embedded browser occlusion visibility:', error)
        )
    }
    if (options.active && state.downloadsOpen && (!before?.downloadsOpen || activeChanged)) {
      model.set('downloadPeek', null)
      model.actions.markDownloadsRead()
      void model.actions.refreshDownloads()
    } else if (before?.downloadsOpen && !state.downloadsOpen && model.runtime.nativeLabel) {
      model.actions.reconcileDownloadSnapshot(model.runtime.nativeLabel)
    }
    if (before?.downloadPeek !== state.downloadPeek) {
      if (peekTimer !== null) window.clearTimeout(peekTimer)
      peekTimer = state.downloadPeek
        ? window.setTimeout(() => model.set('downloadPeek', null), DOWNLOAD_PEEK_DURATION_MS)
        : null
    }
    if (!state.findOpen) model.runtime.findPageUrl = model.activePageUrl
    const pageSearchChanged =
      state.status === 'ready' && model.runtime.findPageUrl !== model.activePageUrl
    if (pageSearchChanged) model.runtime.findPageUrl = model.activePageUrl
    if (
      !before ||
      before.findOpen !== state.findOpen ||
      before.findQuery !== state.findQuery ||
      pageSearchChanged
    ) {
      if (findTimer !== null) window.clearTimeout(findTimer)
      findTimer = state.findOpen
        ? window.setTimeout(() => model.actions.runFindSearch(state.findQuery), 150)
        : null
    }
    const polling =
      options.active && model.embeddedBrowserAvailable && model.runtime.nativeBrowserOpen
    if (!polling) {
      stopPagePolling?.()
      stopPagePolling = undefined
    } else if (!stopPagePolling) {
      stopPagePolling = pollWorkbenchPresentation(
        () => void model.actions.refreshPageState(),
        EMBEDDED_BROWSER_STATE_INTERVAL_MS,
        5_000
      )
    }
  }

  function observeViewport(label: string) {
    if (!model.embeddedBrowserAvailable) return
    if (model.runtime.viewportObserver?.label !== label) {
      model.runtime.viewportObserver?.release()
      model.runtime.viewportObserver = createBrowserViewportObserver(label)
    }
    if (model.runtime.nativeBrowserOpen) model.runtime.viewportObserver.register()
  }

  function releaseViewportObservation() {
    model.runtime.viewportObserver?.release()
    model.runtime.viewportObserver = null
  }

  function stopObservation() {
    sessionObserved = false
    pendingListenerNotify = false
    syncVisibleBrowserLabel(null)
    syncTabStateObservation(null)
    stopEvents?.()
    stopEvents = null
    releaseViewportObservation()
    observeOverlays(false)
    if (overlayFrame !== null) window.cancelAnimationFrame(overlayFrame)
    overlayFrame = null
    stopPagePolling?.()
    stopPagePolling = undefined
    if (peekTimer !== null) window.clearTimeout(peekTimer)
    if (findTimer !== null) window.clearTimeout(findTimer)
    peekTimer = findTimer = null
    model.actions.clearScheduledBoundsSync()
    model.actions.cancelViewportResize()
    model.runtime.pageStateRequestGeneration += 1
    model.runtime.findRequestSequence += 1
    model.runtime.browserBoundsSyncGeneration += 1
    if (model.runtime.occlusionSnapshotFallbackTimer !== null)
      window.clearTimeout(model.runtime.occlusionSnapshotFallbackTimer)
    model.runtime.occlusionSnapshotFallbackTimer = null
    options.onAgentActiveChange?.(false)
    // Explicit close-tab commands own native close. Offscreen only releases these observers.
    consumeEmbeddedBrowserLabelTransfer(options.label)
    previousState = previousOptions = null
  }

  return {
    actions: model.actions,
    setAddressEditing: (editing: boolean) => {
      model.runtime.addressEditing = editing
    },
    getPageUrl: () => model.activePageUrl,
    set: model.set,
    getSnapshot: () => state,
    recheckOverlay,
    boundsChanged: () => {
      if (model.observed) model.actions.scheduleEmbeddedBrowserBoundsSync(options.active)
      recheckOverlay()
    },
    pageHide: () => {
      if (!model.observed) return
      releaseViewportObservation()
      model.actions.cancelViewportResize()
      model.set('originalViewHeld', false)
      void model.actions
        .hideEmbeddedBrowser()
        .catch(error => console.error('Failed to hide embedded browser before page unload:', error))
    },
    pageShow: () => {
      if (model.observed) observeViewport(options.label)
      if (options.active) model.actions.scheduleEmbeddedBrowserBoundsSync(true)
    },
    resetOriginalView: () => model.set('originalViewHeld', false),
    documentVisibilityChanged: () => {
      if (document.visibilityState === 'hidden') model.set('originalViewHeld', false)
    },
    debugPanelVisibility: (event: Event) => {
      const expanded = Boolean((event as CustomEvent<{ expanded?: boolean }>).detail?.expanded)
      if (!options.active && expanded) return
      model.dispatchOcclusion({ id: 'debug-panel', occluded: expanded, type: 'overlay' })
    },
    browserOcclusionChanged: (event: Event) => {
      const detail = (event as CustomEvent<EmbeddedBrowserOcclusionChange>).detail
      if (!detail?.id || (!options.active && detail.occluded)) return
      model.dispatchOcclusion({ id: detail.id, occluded: detail.occluded, type: 'overlay' })
    },
    observe(next: BrowserSessionOptions) {
      return {
        subscribe(listener: () => void) {
          options = next
          guardedOptions = {
            ...options,
            ...callbacks,
            onAddCodeComment: options.onAddCodeComment ? callbacks.onAddCodeComment : undefined,
            onReplaceBrowserCodeComments: options.onReplaceBrowserCodeComments
              ? callbacks.onReplaceBrowserCodeComments
              : undefined,
          }
          const generation = ++observationGeneration
          const first = stopEvents === null
          sessionObserved = true
          listeners.add(listener)
          if (first) {
            nativeEventObserver = observeBrowserNativeEvents(model)
            const initialDeviceState = state.deviceToolbar
            let unsubscribeDisplay: (() => void) | undefined
            const applyDevicePreference = () => {
              const snapshot = browserDisplay.getSnapshot()
              if (initializedDevice || snapshot.status !== 'ready' || !snapshot.data) return
              initializedDevice = true
              unsubscribeDisplay?.()
              unsubscribeDisplay = undefined
              if (
                snapshot.data.deviceToolbar &&
                initialDeviceState === state.deviceToolbar &&
                !initialDeviceState.isEnabled &&
                !model.options.hideToolbar
              )
                model.actions.updateDeviceToolbar({ isEnabled: true })
            }
            if (!initializedDevice && model.embeddedBrowserAvailable) {
              unsubscribeDisplay = browserDisplay.subscribe(applyDevicePreference)
              applyDevicePreference()
              if (initializedDevice) {
                unsubscribeDisplay?.()
                unsubscribeDisplay = undefined
              }
            }
            stopEvents = () => {
              nativeEventObserver?.stop()
              nativeEventObserver = null
              unsubscribeDisplay?.()
              unsubscribeDisplay = undefined
            }
          }
          nativeEventObserver?.setLabel(options.label)
          observeOverlays(options.active)
          observeViewport(options.label)
          // Restore the shared approval before hiding the floating notice.
          syncTabStateObservation(options.label)
          syncVisibleBrowserLabel(options.active ? options.label : null)
          scheduleReconciliation()
          if (pendingListenerNotify) {
            pendingListenerNotify = false
            listener()
          }
          return () => {
            listeners.delete(listener)
            if (!listeners.size)
              queueMicrotask(() => {
                if (observationGeneration === generation && !listeners.size) stopObservation()
              })
          }
        },
      }
    },
  }
}
export { EMBEDDED_BROWSER_DEBUG_PANEL_VISIBILITY_EVENT, EMBEDDED_BROWSER_OCCLUSION_EVENT }
