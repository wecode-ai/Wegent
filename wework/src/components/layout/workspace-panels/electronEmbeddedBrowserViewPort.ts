import {
  claimElectronEmbeddedBrowserView,
  positionElectronEmbeddedBrowserView,
  relabelElectronEmbeddedBrowserView,
  releaseElectronEmbeddedBrowserView,
  setElectronEmbeddedBrowserViewClipping,
  subscribeElectronEmbeddedBrowserView,
  syncElectronEmbeddedBrowserView,
  type HostedElectronWebview,
  type WebviewInputMode,
} from './electronEmbeddedBrowserHost'
import {
  findPanelSlideTransition,
  findRightWorkspacePanelMotion,
  getPanelSlideTransition,
  mirrorPanelSlide,
  readRightWorkspacePanelGeometry,
  RIGHT_PANEL_TRANSITION_FALLBACK_MS,
} from './rightWorkspacePanelGeometry'

interface ViewMetadata {
  active: boolean
  contentHidden?: boolean
  inputMode: WebviewInputMode
  panelOpen?: boolean
  panelSlideOpen?: boolean
  label: string
  transferFromLabel?: string
}

function parsePixelValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string') return null
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : null
}

// Keep the native webview's clipping viewport locked to the right-panel CSS transition clock.
function followNativePanelMotion(
  host: HostedElectronWebview,
  owner: symbol,
  track: HTMLElement,
  placeholder: HTMLElement,
  onSettle: (shouldMeasure: boolean) => void
) {
  const shell = track.parentElement
  const widthTransition = shell ? findPanelSlideTransition(shell) : undefined
  if (
    shell &&
    widthTransition &&
    (widthTransition.transitionProperty === '--right-panel-w' ||
      widthTransition.transitionProperty === 'width')
  ) {
    const startViewport = shell.getBoundingClientRect()
    const targetWidth = Math.max(0, track.getBoundingClientRect().width + shell.clientLeft)
    const rightEdge = startViewport.right
    const opening = !track.closest('[aria-hidden="true"]')
    const endWidth = opening ? targetWidth : 0
    const endLeft = rightEdge - endWidth
    const sourceKeyframes =
      typeof KeyframeEffect !== 'undefined' && widthTransition.effect instanceof KeyframeEffect
        ? widthTransition.effect.getKeyframes()
        : null
    const sourceStartWidth = parsePixelValue(
      sourceKeyframes?.[0]?.[widthTransition.transitionProperty]
    )
    const startWidth =
      sourceStartWidth !== null ? Math.max(0, sourceStartWidth) : startViewport.width
    const startLeft = sourceStartWidth !== null ? rightEdge - startWidth : startViewport.left
    const slide = mirrorPanelSlide(
      host.viewport,
      widthTransition,
      [
        { left: `${startLeft}px`, width: `${startWidth}px` },
        { left: `${endLeft}px`, width: `${endWidth}px` },
      ],
      'forwards',
      sourceStartWidth !== null
    )
    if (slide) {
      setElectronEmbeddedBrowserViewClipping(host, owner, true)
      let active = true
      let fallbackTimer: number | null = null
      const clearFallbackTimer = () => {
        if (fallbackTimer !== null && typeof window !== 'undefined') {
          window.clearTimeout(fallbackTimer)
        }
        fallbackTimer = null
      }
      const finish = () => {
        if (!active) return
        active = false
        clearFallbackTimer()
        slide.cancel()
        onSettle(placeholder.isConnected)
      }
      if (typeof window !== 'undefined') {
        fallbackTimer = window.setTimeout(finish, RIGHT_PANEL_TRANSITION_FALLBACK_MS)
      }
      void widthTransition.finished.then(finish, finish)
      return () => {
        active = false
        clearFallbackTimer()
        slide.cancel()
      }
    }
  }
  const transition = getPanelSlideTransition(track)
  if (!transition) return null
  const slide = mirrorPanelSlide(host.motion, transition)
  if (!slide) return null
  setElectronEmbeddedBrowserViewClipping(host, owner, true)
  let active = true
  let fallbackTimer: number | null = null
  const clearFallbackTimer = () => {
    if (fallbackTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(fallbackTimer)
    }
    fallbackTimer = null
  }
  const finish = () => {
    if (!active) return
    active = false
    clearFallbackTimer()
    slide.cancel()
    onSettle(placeholder.isConnected)
  }
  if (typeof window !== 'undefined') {
    fallbackTimer = window.setTimeout(finish, RIGHT_PANEL_TRANSITION_FALLBACK_MS)
  }
  void transition.finished.then(finish, finish)
  return () => {
    active = false
    clearFallbackTimer()
    slide.cancel()
  }
}

// The port owns one actual native webview claim across callback metadata changes.
export function createElectronEmbeddedBrowserViewPort() {
  const owner = Symbol('electron-embedded-browser-view')
  const listeners = new Set<() => void>()
  let host: HostedElectronWebview | null = null
  let placeholder: HTMLDivElement | null = null
  let panelTrack: HTMLElement | null = null
  let observer: ResizeObserver | null = null
  let stopHost: (() => void) | null = null
  let lease: symbol | null = null
  let ownership: symbol | null = null
  let cursorHost: HTMLDivElement | null = null
  let measurementFrame: number | null = null
  let active = false
  let panelOpen = false
  let panelSlideOpen = false
  let cancelSlide: ReturnType<typeof followNativePanelMotion> = null
  // Metadata refs may rebind in one commit; ownership lasts until the native host is released.
  // A cached task detaches its layout placeholder while its native view stays mounted.
  const ownsHost = () => host?.owner === owner && !host.destroyed && host.container.isConnected
  function publish() {
    const next = ownsHost() && host ? host.cursorHost : null
    if (cursorHost === next) return
    cursorHost = next
    ownership = next ? Symbol('native-view-ownership') : null
    for (const listener of listeners) listener()
  }
  function position({ bounds, viewport }: ReturnType<typeof readRightWorkspacePanelGeometry>) {
    if (!host) return
    const nativeBounds = (rect: DOMRect) => ({
      height: Math.max(0, rect.height),
      left: rect.left,
      top: rect.top,
      width: Math.max(0, rect.width),
    })
    positionElectronEmbeddedBrowserView(
      host,
      owner,
      nativeBounds(bounds),
      viewport ? nativeBounds(viewport) : null
    )
  }
  function measure() {
    if (!host || !placeholder || lease === null || !active || cancelSlide) return
    position(readRightWorkspacePanelGeometry(placeholder))
  }
  function scheduleMeasurement() {
    if (measurementFrame !== null) return
    measurementFrame = window.requestAnimationFrame(() => {
      measurementFrame = null
      measure()
    })
  }
  return {
    getOwnership: () => (ownsHost() ? ownership : null),
    measure,
    measureOnScroll({ target }: Event) {
      if (!active || !placeholder) return
      // Scrolling a sibling list or a popover cannot move this viewport.
      if (target === window || (target instanceof Node && target.contains(placeholder))) measure()
    },
    getSnapshot: () => cursorHost,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    bind(element: HTMLDivElement, metadata: ViewMetadata) {
      const binding = Symbol('native-view-binding')
      lease = binding
      const track = findRightWorkspacePanelMotion(element)
      let needsInitialBounds = placeholder !== element || panelTrack !== track
      if (!host || host.destroyed) {
        needsInitialBounds = true
        host = claimElectronEmbeddedBrowserView(metadata.label, owner, metadata.transferFromLabel)
        stopHost?.()
        stopHost = subscribeElectronEmbeddedBrowserView(host, publish)
      }
      if (placeholder !== element || panelTrack !== track) {
        observer?.disconnect()
        placeholder = element
        panelTrack = track
        observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
        observer?.observe(element)
        if (track?.parentElement) observer?.observe(track.parentElement)
      }
      relabelElectronEmbeddedBrowserView(host, owner, metadata.label)
      const nextPanelOpen = !track || metadata.panelOpen !== false
      const nextPanelSlideOpen = !track || (metadata.panelSlideOpen ?? nextPanelOpen)
      const motionChanged =
        needsInitialBounds ||
        metadata.active !== active ||
        panelOpen !== nextPanelOpen ||
        panelSlideOpen !== nextPanelSlideOpen
      if (motionChanged) {
        cancelSlide?.()
        cancelSlide = null
        if (metadata.active) position(readRightWorkspacePanelGeometry(element))
        if (ownsHost() && (active || metadata.active)) {
          host.motion.style.transform = 'none'
          host.motion.inert = !nextPanelOpen
          if (metadata.active && track) {
            cancelSlide = followNativePanelMotion(host, owner, track, element, shouldMeasure => {
              cancelSlide = null
              if (host) {
                setElectronEmbeddedBrowserViewClipping(
                  host,
                  owner,
                  active && (!panelOpen || !panelSlideOpen)
                )
              }
              if (shouldMeasure) measure()
            })
          }
        }
        const shouldClip =
          metadata.active && (Boolean(cancelSlide) || !nextPanelOpen || !nextPanelSlideOpen)
        setElectronEmbeddedBrowserViewClipping(host, owner, shouldClip)
      } else if (metadata.active) {
        scheduleMeasurement()
      }
      if (
        needsInitialBounds ||
        active !== metadata.active ||
        panelOpen !== nextPanelOpen ||
        metadata.active
      ) {
        syncElectronEmbeddedBrowserView(
          host,
          owner,
          metadata.active,
          nextPanelOpen ? metadata.inputMode : 'inert',
          metadata.contentHidden
        )
      }
      active = metadata.active
      panelOpen = nextPanelOpen
      panelSlideOpen = nextPanelSlideOpen
      publish()
      return () => {
        if (lease !== binding) return
        lease = null
        // A same-commit callback replacement takes over the same native frame.
        queueMicrotask(() => {
          if (lease !== null) return
          if (measurementFrame !== null) window.cancelAnimationFrame(measurementFrame)
          measurementFrame = null
          observer?.disconnect()
          observer = null
          placeholder = null
          panelTrack = null
          stopHost?.()
          stopHost = null
          cancelSlide?.()
          cancelSlide = null
          active = false
          panelOpen = false
          panelSlideOpen = false
          const previous = host
          host = null
          if (previous) releaseElectronEmbeddedBrowserView(previous, owner)
          publish()
        })
      }
    },
  }
}
