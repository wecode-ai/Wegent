import type { ScopedDraftStore } from '@/features/workbench/scopedDraftStore'

export interface PendingSmartAppDevelopmentPreview {
  installationId: string
  displayName: string
}

export function isPendingSmartAppDevelopmentPreview(
  value: unknown
): value is PendingSmartAppDevelopmentPreview {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<PendingSmartAppDevelopmentPreview>
  return (
    typeof candidate.installationId === 'string' &&
    candidate.installationId.trim().length > 0 &&
    typeof candidate.displayName === 'string' &&
    candidate.displayName.trim().length > 0
  )
}

// Each tab has one current blank composer. Leave later requests queued until its
// pane has accepted the preview, even when React batches several navigation events.
interface PreviewLaunch {
  paneKey: string
  preview: PendingSmartAppDevelopmentPreview
  opened: boolean
  resume: () => void
}

const pending = new WeakMap<ScopedDraftStore, PreviewLaunch>()

export function hasPendingSmartAppDevelopmentPreview(store: ScopedDraftStore, paneKey: string) {
  return pending.get(store)?.paneKey === paneKey
}

export function queueSmartAppDevelopmentPreview(
  store: ScopedDraftStore,
  paneKey: string,
  preview: PendingSmartAppDevelopmentPreview,
  resume: () => void
): void {
  pending.set(store, { paneKey, preview, opened: false, resume })
}

export function openPendingSmartAppDevelopmentPreview(
  store: ScopedDraftStore,
  paneKey: string,
  open: (preview: PendingSmartAppDevelopmentPreview) => void | Promise<void>
) {
  const launch = pending.get(store)
  if (!launch || launch.paneKey !== paneKey || launch.opened) return
  launch.opened = true
  async function start(request: PreviewLaunch) {
    try {
      await open(request.preview)
    } finally {
      if (pending.get(store) === request) {
        pending.delete(store)
        request.resume()
      }
    }
  }
  void start(launch).catch(error => console.error('Failed to open development preview:', error))
}
