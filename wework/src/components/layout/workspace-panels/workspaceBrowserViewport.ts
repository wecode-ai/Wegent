import {
  captureEmbeddedBrowserSnapshot,
  completeEmbeddedBrowserViewportResize,
  isEmbeddedBrowserLabelTransferred,
  setEmbeddedBrowserBounds,
  setEmbeddedBrowserDeviceMetrics,
  setEmbeddedBrowserZoom,
} from '@/lib/embedded-browser'
import { zoomPercentToScaleFactor } from '@/lib/browser-zoom'
import { computeDeviceViewportPlacement } from '@/lib/browser-device-toolbar'
import type { BrowserViewportResizeRequest } from '../../../../electron/src/shared/browser-viewport'
import type { BrowserSessionModel } from './workspaceBrowserSessionTypes'
import {
  EMBEDDED_BROWSER_BOUNDS_DEBOUNCE_MS,
  EMBEDDED_BROWSER_POST_OPEN_SYNC_DELAYS_MS,
  getElementBounds,
} from './workspaceBrowserSessionTypes'
export function createBrowserViewport(model: BrowserSessionModel) {
  const applyBrowserViewport = async (
    visible: boolean,
    isCurrent: () => boolean,
    request: BrowserViewportResizeRequest | null
  ): Promise<boolean> => {
    if (
      !model.observed ||
      !model.embeddedBrowserAvailable ||
      !model.runtime.nativeBrowserOpen ||
      isEmbeddedBrowserLabelTransferred(model.options.label)
    ) {
      return false
    }
    const host = model.dom.host
    const bounds = host && getElementBounds(host)
    if (!bounds) {
      if ((!visible || request) && isCurrent()) {
        await setEmbeddedBrowserBounds(
          { x: 0, y: 0, width: 1, height: 1 },
          false,
          model.options.label
        )
      }
      // Hidden tabs have no panel geometry. Their CSS viewport can still be
      // emulated; the next visible bounds sync will calculate the fit scale.
      if (!request || !isCurrent()) return false
    }
    const nativeVisible =
      visible &&
      !model.state.navigationError &&
      (model.electronRuntime ||
        !model.embeddedBrowserOccluded ||
        !model.runtime.occlusionSnapshotReady)
    const deviceState = model.state.deviceToolbar
    const placement =
      deviceState.isEnabled && bounds
        ? computeDeviceViewportPlacement(bounds, deviceState, model.state.zoomPercent)
        : null
    const nativeZoomScale = deviceState.isEnabled
      ? 1
      : zoomPercentToScaleFactor(model.state.zoomPercent)
    if (placement && bounds) {
      model.runtime.deviceFitScale = placement.fitScale
      const nextVisualRect = {
        x: placement.visualRect.x - bounds.x,
        y: placement.visualRect.y - bounds.y,
        width: placement.visualRect.width,
        height: placement.visualRect.height,
        hostWidth: bounds.width,
        hostHeight: bounds.height,
      }
      model.set('deviceVisualRect', current =>
        current &&
        current.x === nextVisualRect.x &&
        current.y === nextVisualRect.y &&
        current.width === nextVisualRect.width &&
        current.height === nextVisualRect.height &&
        current.hostWidth === nextVisualRect.hostWidth &&
        current.hostHeight === nextVisualRect.hostHeight
          ? current
          : nextVisualRect
      )
      if (!isCurrent()) return false
      await setEmbeddedBrowserBounds(placement.webviewBounds, nativeVisible, model.options.label)
      if (!isCurrent()) return false
    } else {
      model.runtime.deviceFitScale = 1
      model.set('deviceVisualRect', current => (current === null ? current : null))
      if (!isCurrent()) return false
      if (bounds) {
        try {
          await setEmbeddedBrowserBounds(bounds, nativeVisible, model.options.label)
        } catch (error) {
          if (!deviceState.isEnabled && isCurrent()) {
            await setEmbeddedBrowserDeviceMetrics(null, model.options.label).catch(() => undefined)
          }
          throw error
        }
        if (!isCurrent()) return false
      }
      if (!deviceState.isEnabled) {
        await setEmbeddedBrowserDeviceMetrics(null, model.options.label)
        if (!isCurrent()) return false
      }
    }
    // Regular pages use Electron zoom. Device mode keeps Electron zoom at 1
    // because setZoomFactor changes the emulated CSS viewport; CDP metrics
    // applies the combined fit and page zoom through its image scale instead.
    await setEmbeddedBrowserZoom(nativeZoomScale, model.options.label).catch(error => {
      if (request) throw error
      console.error('Failed to apply embedded browser zoom:', error)
    })
    if (!isCurrent()) return false
    // Electron applies zoom to the CSS viewport. Reassert device metrics
    // after zoom so window.innerWidth/innerHeight remain the selected preset.
    if (deviceState.isEnabled) {
      await setEmbeddedBrowserDeviceMetrics(
        {
          width: deviceState.width,
          height: deviceState.height,
          scale: placement?.scale ?? 1,
        },
        model.options.label
      )
    }
    return isCurrent()
  }
  const completeViewportResize = async (
    request: BrowserViewportResizeRequest,
    error?: string
  ): Promise<void> => {
    if (model.runtime.viewportResizeRequest !== request) return
    model.runtime.viewportResizeRequest = null
    await completeEmbeddedBrowserViewportResize(request, error)
  }
  const syncEmbeddedBrowserBounds = async (visible = model.options.active): Promise<void> => {
    const generation = ++model.runtime.browserBoundsSyncGeneration
    const label = model.options.label
    const nativeLabel = model.runtime.nativeLabel
    const isCurrent = () =>
      model.observed &&
      model.runtime.browserBoundsSyncGeneration === generation &&
      model.options.label === label &&
      model.runtime.nativeLabel === nativeLabel &&
      !isEmbeddedBrowserLabelTransferred(label)
    let request = model.runtime.viewportResizeRequest
    try {
      if (
        request &&
        (!model.observed ||
          !model.embeddedBrowserAvailable ||
          isEmbeddedBrowserLabelTransferred(model.options.label))
      ) {
        await completeViewportResize(
          request,
          'Browser viewport controls are no longer attached to this tab'
        )
        request = null
      }
      if (
        request &&
        (!model.runtime.nativeBrowserOpen || model.runtime.nativeLabel !== request.nativeLabel)
      ) {
        if (model.runtime.nativeBrowserOpening && !model.runtime.nativeBrowserOpen) return
        await completeViewportResize(request, 'Browser tab changed before resize completed')
        request = null
      }
      if (!(await applyBrowserViewport(visible, isCurrent, request)) || !request || !isCurrent())
        return
      const state = model.state.deviceToolbar
      const matches = request.size
        ? state.isEnabled &&
          state.width === request.size.width &&
          state.height === request.size.height
        : !state.isEnabled
      await completeViewportResize(
        request,
        matches ? undefined : 'Browser device settings changed during resize'
      )
    } catch (error) {
      if (request && isCurrent()) {
        await completeViewportResize(
          request,
          error instanceof Error ? error.message : String(error)
        )
      }
      throw error
    }
  }
  const cancelViewportResize = (
    reason = 'Browser panel stopped observing before resize completed'
  ): void => {
    const request = model.runtime.viewportResizeRequest
    if (request) {
      void completeViewportResize(request, reason).catch(error => {
        console.error('Failed to cancel embedded browser resize:', error)
      })
    }
  }
  const hideEmbeddedBrowser = async (): Promise<void> => {
    if (
      !model.embeddedBrowserAvailable ||
      !model.runtime.nativeBrowserOpen ||
      isEmbeddedBrowserLabelTransferred(model.options.label)
    ) {
      return
    }
    await setEmbeddedBrowserBounds({ x: 0, y: 0, width: 1, height: 1 }, false, model.options.label)
  }
  const clearPostOpenBoundsSync = (): void => {
    model.runtime.postOpenSyncTimer.forEach(timer => window.clearTimeout(timer))
    model.runtime.postOpenSyncTimer = []
  }
  const clearScheduledBoundsSync = (): void => {
    if (model.runtime.syncBoundsAnimationFrame !== null) {
      window.cancelAnimationFrame(model.runtime.syncBoundsAnimationFrame)
      model.runtime.syncBoundsAnimationFrame = null
    }
    if (model.runtime.syncBoundsTimer !== null) {
      window.clearTimeout(model.runtime.syncBoundsTimer)
      model.runtime.syncBoundsTimer = null
    }
    clearPostOpenBoundsSync()
  }
  const scheduleEmbeddedBrowserBoundsSync = (visible = model.options.active): void => {
    if (model.runtime.syncBoundsAnimationFrame !== null) {
      window.cancelAnimationFrame(model.runtime.syncBoundsAnimationFrame)
      model.runtime.syncBoundsAnimationFrame = null
    }
    if (model.runtime.syncBoundsTimer !== null) {
      window.clearTimeout(model.runtime.syncBoundsTimer)
      model.runtime.syncBoundsTimer = null
    }
    model.runtime.syncBoundsAnimationFrame = window.requestAnimationFrame(() => {
      model.runtime.syncBoundsAnimationFrame = null
      void model.actions.syncEmbeddedBrowserBounds(visible).catch(error => {
        console.error('Failed to sync embedded browser bounds:', error)
      })
    })
    model.runtime.syncBoundsTimer = window.setTimeout(() => {
      model.runtime.syncBoundsTimer = null
      void model.actions.syncEmbeddedBrowserBounds(visible).catch(error => {
        console.error('Failed to sync embedded browser bounds:', error)
      })
    }, EMBEDDED_BROWSER_BOUNDS_DEBOUNCE_MS)
  }
  const schedulePostOpenBoundsSync = (): void => {
    clearPostOpenBoundsSync()
    EMBEDDED_BROWSER_POST_OPEN_SYNC_DELAYS_MS.forEach(delay => {
      const timer = window.setTimeout(() => {
        model.runtime.postOpenSyncTimer = model.runtime.postOpenSyncTimer.filter(
          pendingTimer => pendingTimer !== timer
        )
        model.actions.scheduleEmbeddedBrowserBoundsSync(model.options.active)
      }, delay)
      model.runtime.postOpenSyncTimer.push(timer)
    })
  }
  const syncOcclusionState = async (generation: number): Promise<void> => {
    if (!model.observed) return
    if (model.electronRuntime) {
      await model.actions.syncEmbeddedBrowserBounds(model.options.active)
      return
    }
    if (!model.options.active || !model.embeddedBrowserOccluded) {
      await model.actions.syncEmbeddedBrowserBounds(model.options.active)
      return
    }
    if (model.runtime.occlusionSnapshotInFlight || !model.runtime.nativeBrowserOpen) return
    model.runtime.occlusionSnapshotInFlight = true
    try {
      const fallbackTimeoutId = window.setTimeout(() => {
        if (
          model.observed &&
          model.options.active &&
          model.embeddedBrowserOccluded &&
          generation === model.state.browserOcclusion.generation
        ) {
          // A stuck native capture must not prevent the menu from becoming usable.
          model.runtime.occlusionSnapshotReady = true
          void model.actions.syncEmbeddedBrowserBounds(model.options.active)
        }
      }, 2000)
      model.runtime.occlusionSnapshotFallbackTimer = fallbackTimeoutId
      const snapshotUrl = await captureEmbeddedBrowserSnapshot(model.options.label)
      if (
        model.observed &&
        model.options.active &&
        model.embeddedBrowserOccluded &&
        generation === model.state.browserOcclusion.generation
      ) {
        model.set('occlusionSnapshot', { generation, url: snapshotUrl })
      }
    } catch (error) {
      console.error('Failed to capture embedded browser occlusion snapshot:', error)
      if (
        model.observed &&
        model.embeddedBrowserOccluded &&
        generation === model.state.browserOcclusion.generation
      ) {
        // Keep menus usable if snapshot capture fails, even though the native
        // browser cannot be visually preserved for this interaction.
        model.runtime.occlusionSnapshotReady = true
        await model.actions.syncEmbeddedBrowserBounds(model.options.active)
      }
    } finally {
      if (model.runtime.occlusionSnapshotFallbackTimer !== null) {
        window.clearTimeout(model.runtime.occlusionSnapshotFallbackTimer)
        model.runtime.occlusionSnapshotFallbackTimer = null
      }
      model.runtime.occlusionSnapshotInFlight = false
      if (
        model.observed &&
        model.embeddedBrowserOccluded &&
        generation !== model.state.browserOcclusion.generation
      ) {
        model.set('occlusionCaptureRetry', current => current + 1)
      }
    }
  }
  const handleOcclusionSnapshotLoad = (generation: number): void => {
    if (!model.embeddedBrowserOccluded || generation !== model.state.browserOcclusion.generation) {
      return
    }
    model.runtime.occlusionSnapshotReady = true
    void model.actions.syncEmbeddedBrowserBounds(model.options.active).catch(error => {
      console.error('Failed to hide embedded browser behind occlusion snapshot:', error)
    })
  }
  return {
    syncEmbeddedBrowserBounds,
    cancelViewportResize,
    hideEmbeddedBrowser,
    clearScheduledBoundsSync,
    scheduleEmbeddedBrowserBoundsSync,
    schedulePostOpenBoundsSync,
    syncOcclusionState,
    handleOcclusionSnapshotLoad,
  }
}
