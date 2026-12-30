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

// Blank pane keys repeat across tabs. Each account and tab owns its own draft store.
const pending = new WeakMap<ScopedDraftStore, Map<string, PendingSmartAppDevelopmentPreview>>()

export function queueSmartAppDevelopmentPreview(
  store: ScopedDraftStore,
  paneKey: string,
  preview: PendingSmartAppDevelopmentPreview
): void {
  let previews = pending.get(store)
  if (!previews) {
    previews = new Map()
    pending.set(store, previews)
  }
  previews.set(paneKey, preview)
}

export function consumeSmartAppDevelopmentPreview(store: ScopedDraftStore, paneKey: string) {
  const previews = pending.get(store)
  if (!previews) return null
  const preview = previews.get(paneKey)
  if (!preview) return null
  previews.delete(paneKey)
  if (!previews.size) pending.delete(store)
  return preview
}
