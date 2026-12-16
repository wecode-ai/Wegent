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
      if (!devices?.getUserMedia) return
      // Snapshot native primitives at document_start before page scripts can tamper with prototypes.
      const NativeCustomEvent = CustomEvent
      const NativeDOMException = DOMException
      const dispatch = window.dispatchEvent.bind(window)
      const nativeStop = MediaStreamTrack.prototype.stop
      const nativeClone = MediaStreamTrack.prototype.clone
      const nativeAddListener = EventTarget.prototype.addEventListener
      const tracks = new Set<MediaStreamTrack>()
      let cameraRevokeSeq = 0
      let microphoneRevokeSeq = 0
      let lastCamera = false
      let lastMicrophone = false
      const notify = () => {
        let camera = false,
          microphone = false
        for (const track of tracks) {
          if (track.readyState === 'ended') tracks.delete(track)
          else if (track.kind === 'video') camera = true
          else if (track.kind === 'audio') microphone = true
        }
        if (camera === lastCamera && microphone === lastMicrophone) return
        lastCamera = camera
        lastMicrophone = microphone
        dispatch(new NativeCustomEvent(stateChannel, { detail: { camera, microphone } }))
      }
      const monitor = (track: MediaStreamTrack) => {
        if (tracks.has(track)) return
        tracks.add(track)
        track.stop = () => {
          nativeStop.call(track)
          notify()
        }
        track.clone = () => {
          const cloned = nativeClone.call(track)
          monitor(cloned)
          notify()
          return cloned
        }
        nativeAddListener.call(track, 'ended', notify, { once: true })
      }
      const acquire = devices.getUserMedia.bind(devices)
      devices.getUserMedia = async constraints => {
        const camSeq = cameraRevokeSeq
        const micSeq = microphoneRevokeSeq
        const stream = await acquire(constraints)
        const streamTracks = stream.getTracks()
        let revokedAny = false
        let keptAny = false
        for (const track of streamTracks) {
          const revoked =
            (track.kind === 'video' && cameraRevokeSeq !== camSeq) ||
            (track.kind === 'audio' && microphoneRevokeSeq !== micSeq)
          if (revoked) {
            revokedAny = true
            nativeStop.call(track)
          } else {
            keptAny = true
            monitor(track)
          }
        }
        notify()
        if (revokedAny && !keptAny) {
          throw new NativeDOMException('Permission denied', 'NotAllowedError')
        }
        return stream
      }
      window.addEventListener(revokeChannel, event => {
        const kind = (event as CustomEvent).detail
        if (kind === 'camera') cameraRevokeSeq++
        else if (kind === 'microphone') microphoneRevokeSeq++
        for (const track of tracks) {
          if (kind === (track.kind === 'video' ? 'camera' : 'microphone')) {
            nativeStop.call(track)
          }
        }
        notify()
      })
    },
  })
}
