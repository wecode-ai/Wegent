import { subscribeDesktopHostEvents, type DesktopHostEvent } from '@/api/dsh/desktopHost'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'

export interface DesktopDownloadNoticeItem {
  sequence: number
  savePath: string
  filename: string
}

const STALE_DOWNLOAD_EVENT_MAX_AGE_MS = 30_000

export interface DesktopDownloadNoticeSource {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => DesktopDownloadNoticeItem | null
  clear: () => void
}

export function createDesktopDownloadNoticeSource(
  options: {
    subscribeEvents?: typeof subscribeDesktopHostEvents
    currentWindowLabel?: () => string | null
    now?: () => number
  } = {}
): DesktopDownloadNoticeSource {
  const subscribeEvents = options.subscribeEvents ?? subscribeDesktopHostEvents
  const currentWindowLabel = options.currentWindowLabel ?? getDesktopWindowLabel
  const now = options.now ?? Date.now
  const listeners = new Set<() => void>()
  let snapshot: DesktopDownloadNoticeItem | null = null
  let lastSequence = 0
  let unsubscribeHost: (() => void) | null = null

  const emit = () => {
    listeners.forEach(listener => listener())
  }

  const handleEvent = (event: DesktopHostEvent) => {
    if (event.type !== 'desktopDownload.completed') return
    if (event.sequence <= lastSequence) return

    const savePath = typeof event.payload.savePath === 'string' ? event.payload.savePath.trim() : ''
    const filename = typeof event.payload.filename === 'string' ? event.payload.filename.trim() : ''
    const windowLabel =
      typeof event.payload.windowLabel === 'string' && event.payload.windowLabel.trim()
        ? event.payload.windowLabel.trim()
        : 'main'
    const completedAtMs =
      typeof event.payload.completedAtMs === 'number' ? event.payload.completedAtMs : null

    if (!savePath || !filename) return
    const targetWindowLabel = currentWindowLabel() ?? 'main'
    if (windowLabel !== targetWindowLabel) return
    if (completedAtMs !== null && now() - completedAtMs > STALE_DOWNLOAD_EVENT_MAX_AGE_MS) return

    lastSequence = event.sequence
    snapshot = { sequence: event.sequence, savePath, filename }
    emit()
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      if (!unsubscribeHost) {
        unsubscribeHost = subscribeEvents(handleEvent)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && unsubscribeHost) {
          unsubscribeHost()
          unsubscribeHost = null
        }
      }
    },
    getSnapshot() {
      return snapshot
    },
    clear() {
      if (snapshot === null) return
      snapshot = null
      emit()
    },
  }
}
