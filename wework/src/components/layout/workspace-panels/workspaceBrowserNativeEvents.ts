import {
  readBrowserDraftImage,
  listenEmbeddedBrowserFindRequests,
  listenEmbeddedBrowserInvalidTlsCertificates,
  listenEmbeddedBrowserTabEvents,
  type EmbeddedBrowserPageState,
} from '@/lib/embedded-browser'
import { subscribeEmbeddedBrowserDownloadEvents } from '@/lib/embedded-browser-download-store'
import { track } from '@/telemetry/client'
import { resetElectronEmbeddedBrowserView } from './electronEmbeddedBrowserHost'
import type { BrowserSessionModel } from './workspaceBrowserSessionTypes'

export function observeBrowserFindRequests(model: BrowserSessionModel) {
  return listenEmbeddedBrowserFindRequests(model.options.label, request => {
    if (!model.observed || !model.options.active) return
    if (
      request.label !== model.options.label ||
      (model.runtime.nativeLabel !== null && request.nativeLabel !== model.runtime.nativeLabel)
    ) {
      return
    }
    if (!model.canUsePageFind || (model.state.annotationMode && !model.internalExtensionPage)) {
      return
    }
    if (request.action === 'open') {
      model.actions.openFindBar()
    } else if (model.state.findOpen) {
      if (request.action === 'close') model.actions.closeFindBar()
      else if (request.action === 'next') model.actions.stepFind(1)
      else if (request.action === 'previous') model.actions.stepFind(-1)
    }
  })
}

export interface BrowserNativeEventObserver {
  stop: () => void
  setLabel: (label: string) => void
}
export function observeBrowserNativeEvents(model: BrowserSessionModel): BrowserNativeEventObserver {
  let listening = true
  let pageStateFrame: number | null = null
  let pendingPageState: { state: EmbeddedBrowserPageState; generation: number } | null = null
  const clearPendingPageState = () => {
    if (pageStateFrame !== null) window.cancelAnimationFrame(pageStateFrame)
    pageStateFrame = null
    pendingPageState = null
  }
  const stops: (() => void)[] = []
  const retain = (pending: Promise<() => void> | null | undefined) => {
    if (!pending) return
    void pending
      .then(stop => {
        if (listening) stops.push(stop)
        else stop()
      })
      .catch(error => console.error('Failed to subscribe to embedded browser events:', error))
  }
  stops.push(
    subscribeEmbeddedBrowserDownloadEvents(download => {
      if (!model.observed) return
      if ('historyUnavailable' in download) {
        model.actions.applyDownloadHistoryStatus(download.revision, download.historyUnavailable)
        return
      }
      if ('cleared' in download) {
        model.actions.clearDownloadHistory(download.revision, download.retained)
        return
      }
      if (model.options.active || download.historyRemoval)
        model.actions.applyDownloadEvent(download)
      if (download.historyRemoval || download.nativeLabel !== model.runtime.nativeLabel) return
      if (download.status === 'started' || download.status === 'progress') {
        model.runtime.activeDownloadIds.add(download.id)
      } else {
        model.runtime.activeDownloadIds.delete(download.id)
      }
      model.options.onDownloadActivityChange?.(model.runtime.activeDownloadIds.size > 0)
      if (
        (download.status === 'finished' ||
          download.status === 'failed' ||
          download.status === 'deleted') &&
        !model.runtime.trackedTerminalDownloadIds.has(download.id)
      ) {
        model.runtime.trackedTerminalDownloadIds.add(download.id)
        track('browser_download_completed', {
          result:
            download.status === 'finished'
              ? 'success'
              : download.status === 'failed'
                ? 'failure'
                : 'cancelled',
        })
      }
    })
  )
  const tabEvents = listenEmbeddedBrowserTabEvents(model.options.label, {
    agentCursor: event => {
      if (!model.observed) return
      if (event.label !== model.options.label) return
      model.set('agentCursor', event)
    },
    localFilePreview: event => {
      if (!model.observed) return
      if (!model.options.active || event.nativeLabel !== model.runtime.nativeLabel) return
      model.set('localFilePreviewToast', {
        id: Date.now(),
        message: model.options.t('workbench.browser_local_file_notice'),
      })
    },
    resizeRequest: request => {
      if (
        !model.observed ||
        request.label !== model.options.label ||
        (model.runtime.nativeLabel !== null && request.nativeLabel !== model.runtime.nativeLabel)
      ) {
        return
      }
      model.runtime.viewportResizeRequest = request
      if (request.size) {
        model.actions.handleDeviceDimensionsChange(request.size.width, request.size.height, true)
      } else {
        model.actions.updateDeviceToolbar({ isEnabled: false })
      }
    },
    panelRequest: event => {
      if (!model.observed || event.label !== model.options.label) return
      if (event.nativeLabel !== model.runtime.nativeLabel) return
      model.options.onPanelRequest?.(event.visible, event.nativeLabel)
    },
    closeRequest: event => {
      if (!model.observed) return
      if (event.label !== model.options.label || event.nativeLabel !== model.runtime.nativeLabel) {
        return
      }
      clearPendingPageState()
      console.info(
        '[Wework] Embedded browser close consumed',
        JSON.stringify({ label: event.label, nativeLabel: event.nativeLabel })
      )
      // A retired tab has no next document. Replacing its guest here would create
      // another renderer just before the workspace removes the tab.
      if (event.removeTab && model.options.onCloseBrowserTab) {
        model.runtime.nativeGeneration += 1
        model.runtime.nativeBrowserOpen = false
        model.runtime.nativeLabel = null
        model.options.onCloseBrowserTab(event.nativeLabel)
        return
      }
      resetElectronEmbeddedBrowserView(event.label)
      model.runtime.nativeGeneration += 1
      model.runtime.nativeBrowserOpen = false
      model.runtime.nativeLabel = null
      model.runtime.viewportResizeRequest = null
      model.runtime.adoptedDownloadOwnerLabel = null
      model.runtime.activeDownloadIds = new Set()
      model.options.onNativeLabelChange?.(null)
      model.options.onDownloadActivityChange?.(false)
      model.runtime.pendingNavigationUrl = null
      model.runtime.pendingBridgeOpenNavigation = false
      model.runtime.pageStateRequestGeneration += 1
      model.set('currentUrl', null)
      model.set('pageUrl', null)
      model.set('address', '')
      model.options.onUrlChange?.(null)
      model.set('status', 'ready')
      model.set('error', null)
      model.set('invalidTlsCertificate', null)
      model.set('annotationMode', false)
      model.set('originalViewHeld', false)
      model.set('annotations', [])
      model.set('downloads', [])
      model.set('downloadsOpen', false)
      model.actions.markDownloadsRead()
      model.set('downloadPeek', null)
      model.set('localFilePreviewToast', null)
      model.set('clearDataNotice', null)
      model.set('clearingDataKind', null)
      model.set('agentState', null)
      model.set('agentCursor', null)
      model.options.onTitleChange?.(null)
      model.options.onFaviconChange?.(null)
    },
    pageState: pageState => {
      if (!ownsPageState(pageState)) return
      pendingPageState = { state: pageState, generation: model.runtime.pageStateRequestGeneration }
      if (pageStateFrame !== null) return
      pageStateFrame = window.requestAnimationFrame(() => {
        const latest = pendingPageState
        clearPendingPageState()
        if (latest?.generation === model.runtime.pageStateRequestGeneration) {
          applyPageState(latest.state)
        }
      })
    },
    draftImage: request => {
      const attach = model.options.onAttachBrowserImage
      const current = () =>
        model.observed &&
        model.options.active &&
        request.label === model.options.label &&
        request.nativeLabel === model.runtime.nativeLabel &&
        model.options.onAttachBrowserImage === attach
      if (!attach || !current()) return
      void readBrowserDraftImage(request)
        .then(file => {
          if (current()) return attach(file)
        })
        .catch(() => {
          if (current())
            model.set('localFilePreviewToast', {
              id: Date.now(),
              message: model.options.t('workbench.browser_draft_image_failed'),
            })
        })
    },
    annotationState: model.actions.applyAnnotationState,
    annotationRequest: request => {
      if (!model.observed) return
      if (
        !model.options.active ||
        request.label !== model.options.label ||
        request.nativeLabel !== model.runtime.nativeLabel
      ) {
        return
      }
      void model.actions.enterAnnotationMode({
        mode: request.mode,
        point: { x: request.x, y: request.y },
      })
    },
    shortcut: request => {
      if (!model.observed || !model.options.active) return
      if (request.label !== model.options.label) return
      if (model.runtime.nativeLabel && request.nativeLabel !== model.runtime.nativeLabel) return
      switch (request.action) {
        case 'focus-address':
          model.actions.focusAddressBar()
          return
        case 'bookmark':
          model.actions.openBookmarkDialog()
          return
        case 'zoom-in':
          model.actions.zoomIn()
          return
        case 'zoom-out':
          model.actions.zoomOut()
          return
        case 'zoom-reset':
          model.actions.resetZoom()
          return
        default:
          return
      }
    },
  })
  retain(
    listenEmbeddedBrowserInvalidTlsCertificates(certificate => {
      if (!model.observed) return
      if (!model.options.active || certificate.nativeLabel !== model.runtime.nativeLabel) return
      model.set('invalidTlsCertificate', certificate)
    })
  )
  const ownsPageState = (pageState: EmbeddedBrowserPageState) =>
    model.observed &&
    (!pageState.label || pageState.label === model.options.label) &&
    (!model.runtime.nativeLabel || pageState.nativeLabel === model.runtime.nativeLabel)
  function applyPageState(pageState: EmbeddedBrowserPageState): void {
    if (!ownsPageState(pageState)) return
    model.actions.applyNativePageStatus(pageState)
    if (pageState.isLoading) return
    model.set('invalidTlsCertificate', pageState.invalidTlsCertificate ?? null)
    if (model.actions.completeBridgeOpenNavigation(pageState)) return
    const nextUrl = pageState.url || model.state.currentUrl
    if (nextUrl && model.runtime.pendingNavigationUrl === nextUrl) {
      model.runtime.pendingNavigationUrl = null
    }
    model.actions.updatePageUrl(nextUrl, pageState.title)
  }
  return {
    setLabel: label => tabEvents?.setLabel(label),
    stop: () => {
      listening = false
      clearPendingPageState()
      tabEvents?.stop()
      stops.splice(0).forEach(stop => stop())
    },
  }
}
