const { ipcRenderer, contextBridge } = require('electron') as typeof import('electron')

// Only an activity bit crosses the bridge, never field values.
// Track both the main frame and subframes so AI tab cleanup never drops iframe form edits.
{
  let hasEdited = false
  const edited = (event: Event) => {
    if (!event.isTrusted) return
    // A closed shadow root retargets annotation editor input to its host.
    if (
      event.target instanceof HTMLDivElement &&
      event.target.id === '__wework_browser_annotation_root__' &&
      !event.target.isContentEditable
    )
      return
    hasEdited = true
    ipcRenderer.send('wework:browser-form-edited')
    document.removeEventListener('input', edited, true)
    document.removeEventListener('change', edited, true)
  }
  const attach = () => {
    document.addEventListener('input', edited, true)
    document.addEventListener('change', edited, true)
  }
  attach()
  if (window.top === window) {
    let navReported = false
    const reportNavigation = () => {
      if (navReported) return
      const navEntry =
        typeof performance?.getEntriesByType === 'function'
          ? (performance.getEntriesByType('navigation')[0] as
              | PerformanceNavigationTiming
              | undefined)
          : undefined
      if (!navEntry) return
      navReported = true
      ipcRenderer.send('wework:browser-navigation-committed', {
        backForward: navEntry.type === 'back_forward',
      })
    }
    reportNavigation()
    if (!navReported) {
      document.addEventListener('DOMContentLoaded', reportNavigation, { once: true })
      window.addEventListener('pageshow', reportNavigation, { once: true })
    }
  }
  // BFCache restores the document without re-running preload, while main-process did-navigate cleared dirty.
  // Re-emit the dirty bit immediately if this page already had unsaved edits before entering BFCache.
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return
    if (hasEdited) ipcRenderer.send('wework:browser-form-edited')
    else attach()
  })
}

const isSameOriginAsTop = () => {
  if (window.top === window) return true
  try {
    // Use window.origin rather than location.origin so same-origin about:blank/srcdoc iframes are still monitored.
    return window.origin !== 'null' && window.top?.origin === window.origin
  } catch {
    return false
  }
}

const randomChannel = (prefix: string) => {
  const token =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `${prefix}-${token}`
}

// The page supplies activity hints only. Device grants are decided by the session,
// which already blocks cross-origin subframes from acquiring camera/microphone.
if (navigator.mediaDevices && isSameOriginAsTop()) {
  const stateEvent = randomChannel('wework-media-state')
  const revokeEvent = randomChannel('wework-revoke-device')
  let reportedCamera = false
  let reportedMicrophone = false
  const report = (camera: boolean, microphone: boolean) => {
    if (camera === reportedCamera && microphone === reportedMicrophone) return
    reportedCamera = camera
    reportedMicrophone = microphone
    ipcRenderer.send('wework:browser-media-state', { camera, microphone })
  }
  window.addEventListener(stateEvent, event => {
    const detail = (event as CustomEvent).detail
    report(detail?.camera === true, detail?.microphone === true)
  })
  window.addEventListener('pagehide', () => {
    if (reportedCamera || reportedMicrophone) report(false, false)
  })
  ipcRenderer.on('wework:browser-revoke-device', (_event, kind: string) => {
    window.dispatchEvent(new CustomEvent(revokeEvent, { detail: kind }))
  })
  contextBridge.executeInMainWorld({
    args: [stateEvent, revokeEvent],
    func: (stateChannel: string, revokeChannel: string) => {
      const devices = navigator.mediaDevices
      const mediaDevicesProto =
        typeof MediaDevices === 'function' ? MediaDevices.prototype : undefined
      const navigatorProto = typeof Navigator === 'function' ? Navigator.prototype : undefined
      const mediaStreamProto = typeof MediaStream === 'function' ? MediaStream.prototype : undefined
      const trackProto =
        typeof MediaStreamTrack === 'function' ? MediaStreamTrack.prototype : undefined
      const nativeGetUserMedia = mediaDevicesProto?.getUserMedia ?? devices?.getUserMedia
      if (typeof nativeGetUserMedia !== 'function') return

      // Snapshot native primitives at document_start before page scripts can tamper with prototypes.
      const nativeApply = Reflect.apply
      const NativeCustomEvent = CustomEvent
      const NativeDOMException = DOMException
      const NativeSet = Set
      const nativeSetAdd = Set.prototype.add
      const nativeSetHas = Set.prototype.has
      const nativeSetDelete = Set.prototype.delete
      const nativeSetForEach = Set.prototype.forEach
      const nativeHasOwn = Object.prototype.hasOwnProperty
      const nativePromiseThen = Promise.prototype.then
      const nativeDetailGetter =
        typeof CustomEvent === 'function'
          ? Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail')?.get
          : undefined
      const dispatch = window.dispatchEvent.bind(window)
      const nativeStop = trackProto?.stop
      const nativeTrackClone = trackProto?.clone
      const nativeStreamClone = mediaStreamProto?.clone
      const nativeStreamGetTracks = mediaStreamProto?.getTracks
      const nativeTrackKindGetter = trackProto
        ? Object.getOwnPropertyDescriptor(trackProto, 'kind')?.get
        : undefined
      const nativeTrackGetSettings = trackProto?.getSettings
      const nativeCanvasTrackGetter =
        typeof CanvasCaptureMediaStreamTrack === 'function'
          ? Object.getOwnPropertyDescriptor(CanvasCaptureMediaStreamTrack.prototype, 'canvas')?.get
          : undefined
      const nativeTrackStateGetter = trackProto
        ? Object.getOwnPropertyDescriptor(trackProto, 'readyState')?.get
        : undefined
      const nativeAddListener =
        typeof EventTarget === 'function' ? EventTarget.prototype.addEventListener : undefined

      const trackKind = (track: MediaStreamTrack): string =>
        nativeTrackKindGetter ? nativeApply(nativeTrackKindGetter, track, []) : track.kind
      const trackState = (track: MediaStreamTrack): string =>
        nativeTrackStateGetter ? nativeApply(nativeTrackStateGetter, track, []) : track.readyState
      const streamTracksOf = (stream: MediaStream): MediaStreamTrack[] =>
        typeof nativeStreamGetTracks === 'function'
          ? nativeApply(nativeStreamGetTracks, stream, [])
          : stream.getTracks()
      const stopTrack = (track: MediaStreamTrack): void => {
        if (typeof nativeStop === 'function') nativeApply(nativeStop, track, [])
        else track.stop()
      }

      // Cross-realm wrappers cannot share closure state. Camera and microphone tracks expose both
      // a deviceId and a groupId, while canvas, WebAudio, display and remote tracks expose only a
      // deviceId. Canvas tracks are also identified by their native canvas getter.
      const hasNonEmptyString = (record: Record<string, unknown>, key: string): boolean =>
        nativeApply(nativeHasOwn, record, [key]) &&
        typeof record[key] === 'string' &&
        (record[key] as string).length > 0
      const isDeviceTrack = (track: MediaStreamTrack): boolean => {
        if (nativeCanvasTrackGetter) {
          try {
            nativeApply(nativeCanvasTrackGetter, track, [])
            return false
          } catch {
            // Not a CanvasCaptureMediaStreamTrack.
          }
        }
        if (typeof nativeTrackGetSettings !== 'function') return false
        try {
          const settings = nativeApply(nativeTrackGetSettings, track, []) as Record<
            string,
            unknown
          > | null
          if (!settings || typeof settings !== 'object') return false
          return (
            !hasNonEmptyString(settings, 'displaySurface') &&
            hasNonEmptyString(settings, 'deviceId') &&
            hasNonEmptyString(settings, 'groupId')
          )
        } catch {
          return false
        }
      }

      const tracks = new NativeSet<MediaStreamTrack>()
      let cameraRevokeSeq = 0
      let microphoneRevokeSeq = 0
      let lastCamera = false
      let lastMicrophone = false

      const notify = () => {
        let camera = false,
          microphone = false
        nativeApply(nativeSetForEach, tracks, [
          (track: MediaStreamTrack) => {
            if (trackState(track) === 'ended') nativeApply(nativeSetDelete, tracks, [track])
            else if (trackKind(track) === 'video') camera = true
            else if (trackKind(track) === 'audio') microphone = true
          },
        ])
        if (camera === lastCamera && microphone === lastMicrophone) return
        lastCamera = camera
        lastMicrophone = microphone
        dispatch(new NativeCustomEvent(stateChannel, { detail: { camera, microphone } }))
      }

      const monitor = (track: MediaStreamTrack) => {
        if (nativeApply(nativeSetHas, tracks, [track])) return
        nativeApply(nativeSetAdd, tracks, [track])
        if (typeof nativeAddListener === 'function') {
          nativeApply(nativeAddListener, track, ['ended', notify, { once: true }])
        }
      }

      const registerStream = (
        stream: MediaStream,
        camSeq: number,
        micSeq: number
      ): { revokedAny: boolean; keptAny: boolean } => {
        const streamTracks = streamTracksOf(stream)
        let revokedAny = false
        let keptAny = false
        for (let i = 0; i < streamTracks.length; i++) {
          const track = streamTracks[i]!
          const kind = trackKind(track)
          const revoked =
            (kind === 'video' && cameraRevokeSeq !== camSeq) ||
            (kind === 'audio' && microphoneRevokeSeq !== micSeq)
          if (revoked) {
            revokedAny = true
            stopTrack(track)
          } else {
            keptAny = true
            monitor(track)
          }
        }
        notify()
        return { revokedAny, keptAny }
      }

      if (trackProto && typeof nativeStop === 'function') {
        trackProto.stop = function (this: MediaStreamTrack) {
          nativeApply(nativeStop, this, [])
          if (nativeApply(nativeSetDelete, tracks, [this])) notify()
        }
      }

      if (trackProto && typeof nativeTrackClone === 'function') {
        trackProto.clone = function (this: MediaStreamTrack) {
          const cloned = nativeApply(nativeTrackClone, this, [])
          if (nativeApply(nativeSetHas, tracks, [this]) || isDeviceTrack(this)) {
            monitor(cloned)
            notify()
          }
          return cloned
        }
      }

      if (mediaStreamProto) {
        // Lock `then` on MediaStream.prototype so page scripts cannot turn streams into thenables
        // to hijack Promise resolution before registerStream() observes the acquired tracks.
        try {
          Object.defineProperty(mediaStreamProto, 'then', {
            value: undefined,
            writable: false,
            configurable: false,
          })
        } catch {
          // Ignore if already locked by the runtime.
        }
      }

      if (mediaStreamProto && typeof nativeStreamClone === 'function') {
        mediaStreamProto.clone = function (this: MediaStream) {
          const sourceTracks = streamTracksOf(this)
          const sourceKinds: Array<'video' | 'audio' | null> = []
          for (let i = 0; i < sourceTracks.length; i++) {
            const sourceTrack = sourceTracks[i]!
            if (!nativeApply(nativeSetHas, tracks, [sourceTrack]) && !isDeviceTrack(sourceTrack)) {
              sourceKinds[i] = null
              continue
            }
            const kind = trackKind(sourceTrack)
            sourceKinds[i] = kind === 'video' || kind === 'audio' ? kind : null
          }
          const cloned = nativeApply(nativeStreamClone, this, [])
          const clonedTracks = streamTracksOf(cloned)
          let monitored = false
          if (clonedTracks.length === sourceKinds.length) {
            for (let i = 0; i < clonedTracks.length; i++) {
              const sourceKind = sourceKinds[i]
              if (!sourceKind || trackKind(clonedTracks[i]!) !== sourceKind) continue
              monitor(clonedTracks[i]!)
              monitored = true
            }
          }
          if (monitored) notify()
          return cloned
        }
      }

      const wrappedGetUserMedia = function (
        this: MediaDevices,
        constraints?: MediaStreamConstraints
      ): Promise<MediaStream> {
        const camSeq = cameraRevokeSeq
        const micSeq = microphoneRevokeSeq
        const target = this ?? devices
        // Use captured Promise.prototype.then via Reflect.apply instead of async/await or .call().
        const pending = nativeApply(nativeGetUserMedia, target, [constraints])
        return nativeApply(nativePromiseThen, pending, [
          (stream: MediaStream) => {
            const { revokedAny, keptAny } = registerStream(stream, camSeq, micSeq)
            if (revokedAny && !keptAny) {
              throw new NativeDOMException('Permission denied', 'NotAllowedError')
            }
            return stream
          },
        ]) as Promise<MediaStream>
      }

      if (mediaDevicesProto && typeof mediaDevicesProto.getUserMedia === 'function') {
        mediaDevicesProto.getUserMedia = wrappedGetUserMedia
      } else if (devices) {
        devices.getUserMedia = wrappedGetUserMedia
      }

      type LegacyGetUserMedia = (
        constraints: MediaStreamConstraints,
        onSuccess: (stream: MediaStream) => void,
        onError?: (error: unknown) => void
      ) => void
      const hookLegacyGetUserMedia = (
        host: Record<string, unknown>,
        key: 'getUserMedia' | 'webkitGetUserMedia'
      ) => {
        const nativeLegacy = host[key]
        if (typeof nativeLegacy !== 'function') return
        host[key] = function (
          this: unknown,
          constraints: MediaStreamConstraints,
          onSuccess: (stream: MediaStream) => void,
          onError?: (error: unknown) => void
        ) {
          const camSeq = cameraRevokeSeq
          const micSeq = microphoneRevokeSeq
          return nativeApply(nativeLegacy as LegacyGetUserMedia, this, [
            constraints,
            (stream: MediaStream) => {
              const { revokedAny, keptAny } = registerStream(stream, camSeq, micSeq)
              if (revokedAny && !keptAny) {
                onError?.(new NativeDOMException('Permission denied', 'NotAllowedError'))
                return
              }
              onSuccess(stream)
            },
            onError,
          ])
        }
      }
      if (navigatorProto) {
        hookLegacyGetUserMedia(navigatorProto as unknown as Record<string, unknown>, 'getUserMedia')
        hookLegacyGetUserMedia(
          navigatorProto as unknown as Record<string, unknown>,
          'webkitGetUserMedia'
        )
      } else {
        hookLegacyGetUserMedia(navigator as unknown as Record<string, unknown>, 'getUserMedia')
        hookLegacyGetUserMedia(
          navigator as unknown as Record<string, unknown>,
          'webkitGetUserMedia'
        )
      }

      const onRevoke = (event: Event) => {
        const kind = nativeDetailGetter
          ? nativeApply(nativeDetailGetter, event, [])
          : (event as CustomEvent).detail
        if (kind === 'camera') cameraRevokeSeq++
        else if (kind === 'microphone') microphoneRevokeSeq++
        const revokeIfMatching = (track: MediaStreamTrack) => {
          if (kind === (trackKind(track) === 'video' ? 'camera' : 'microphone')) {
            stopTrack(track)
          }
        }
        nativeApply(nativeSetForEach, tracks, [revokeIfMatching])
        notify()
      }
      if (typeof nativeAddListener === 'function') {
        nativeApply(nativeAddListener, window, [revokeChannel, onRevoke])
      } else {
        window.addEventListener(revokeChannel, onRevoke)
      }
    },
  })
}
