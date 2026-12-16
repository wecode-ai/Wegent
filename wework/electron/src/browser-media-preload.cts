const { ipcRenderer, contextBridge } = require('electron') as typeof import('electron')

// Only an activity bit crosses the bridge, never field values.
// Track both the main frame and subframes so AI tab cleanup never drops iframe form edits.
{
  const edited = (event: Event) => {
    if (!event.isTrusted) return
    // A closed shadow root retargets annotation editor input to its host.
    if (
      event.target instanceof HTMLDivElement &&
      event.target.id === '__wework_browser_annotation_root__' &&
      !event.target.isContentEditable
    )
      return
    ipcRenderer.send('wework:browser-form-edited')
    document.removeEventListener('input', edited, true)
    document.removeEventListener('change', edited, true)
  }
  document.addEventListener('input', edited, true)
  document.addEventListener('change', edited, true)
}

// The page supplies activity hints only. Device grants are decided by the session.
if (navigator.mediaDevices) {
  window.addEventListener('wework-media-state', event => {
    const detail = (event as CustomEvent).detail
    ipcRenderer.send('wework:browser-media-state', {
      camera: detail?.camera === true,
      microphone: detail?.microphone === true,
    })
  })
  window.addEventListener('pagehide', () => {
    ipcRenderer.send('wework:browser-media-state', { camera: false, microphone: false })
  })
  ipcRenderer.on('wework:browser-revoke-device', (_event, kind: string) => {
    window.dispatchEvent(new CustomEvent('wework-revoke-device', { detail: kind }))
  })
  contextBridge.executeInMainWorld({
    func: () => {
      const devices = navigator.mediaDevices
      if (!devices?.getUserMedia) return
      const tracks = new Set<MediaStreamTrack>()
      const notify = () => {
        let camera = false,
          microphone = false
        for (const track of tracks) {
          if (track.readyState === 'ended') tracks.delete(track)
          else if (track.kind === 'video') camera = true
          else if (track.kind === 'audio') microphone = true
        }
        window.dispatchEvent(
          new CustomEvent('wework-media-state', { detail: { camera, microphone } })
        )
      }
      const monitor = (track: MediaStreamTrack) => {
        if (tracks.has(track)) return
        tracks.add(track)
        const stop = track.stop.bind(track)
        track.stop = () => {
          stop()
          notify()
        }
        const clone = track.clone.bind(track)
        track.clone = () => {
          const cloned = clone()
          monitor(cloned)
          notify()
          return cloned
        }
        track.addEventListener('ended', notify, { once: true })
      }
      const acquire = devices.getUserMedia.bind(devices)
      devices.getUserMedia = async constraints => {
        const stream = await acquire(constraints)
        for (const track of stream.getTracks()) monitor(track)
        notify()
        return stream
      }
      window.addEventListener('wework-revoke-device', event => {
        const kind = (event as CustomEvent).detail
        for (const track of tracks) {
          if (kind === (track.kind === 'video' ? 'camera' : 'microphone')) track.stop()
        }
      })
    },
  })
}
