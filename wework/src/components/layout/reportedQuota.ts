import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { subscribeDshExecutorEvents } from '@/api/dsh/executorTransport'
import { localQuotaAvailability, shouldReadLocalQuota } from '@/api/local/localQuotaAvailability'
import type { RuntimeProviderId, RuntimeProviderUsageService } from '@/providers'

// A turn-reported limit needs no discovery request. The only data source is the
// local account snapshot, never a conversation event shared with other devices.
export function createReportedQuota(
  runtime: RuntimeProviderId,
  scope: string,
  service: RuntimeProviderUsageService
) {
  const resource = createAsyncResource(scope, () => service.getUsageDisplay({ readOnly: true }), {
    refreshOnSubscribe: true,
  })
  let snapshot = resource.getSnapshot()
  const observe = (listener: () => void, inspect: boolean) => {
    let release: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let pending = false
    const refresh = () => {
      if (!release) release = resource.subscribe(update)
      else if (resource.getSnapshot().status === 'loading') pending = true
      else void resource.reload()
    }
    function update() {
      clearTimeout(timer)
      snapshot = resource.getSnapshot()
      const { data, status } = snapshot
      if (pending && status !== 'loading') {
        pending = false
        refresh()
        return
      }
      // Expiry changes the visible snapshot only. Updating the resource would cancel a refresh.
      if (data?.windows.length) {
        const now = Date.now()
        const windows = data.windows.filter(window => (window.resetsAt ?? Infinity) * 1000 > now)
        if (windows.length !== data.windows.length) {
          snapshot = {
            ...snapshot,
            data: windows.length ? { ...data, windows } : service.getEmptyUsageDisplay(),
          }
        }
        const reset = Math.min(...windows.map(window => window.resetsAt ?? Infinity))
        if (Number.isFinite(reset)) timer = setTimeout(update, reset * 1000 - now)
      }
      listener()
    }
    const stop = subscribeDshExecutorEvents(({ event, payload }) => {
      if (event === 'executor.runtime_replaced') {
        pending = false
        resource.update(() => service.getEmptyUsageDisplay())
        return
      }
      if (payload?.runtime !== runtime) return
      if (
        event === 'response.completed' ||
        event === 'response.failed' ||
        event === 'response.incomplete'
      )
        refresh()
    })
    // A retained report can predate this renderer. After the first read, only
    // turn events and explicit refreshes need to reload it.
    const restore = () => {
      if (release) return
      const catalog = localQuotaAvailability.getSnapshot()
      if (shouldReadLocalQuota(catalog[runtime], catalog.discoverMissing)) refresh()
    }
    const stopCatalog = localQuotaAvailability.subscribe(restore)
    if (inspect || resource.getSnapshot().settled) refresh()
    else restore()
    return () => {
      stopCatalog()
      stop()
      release?.()
      clearTimeout(timer)
    }
  }
  return { ...resource, observe, getSnapshot: () => snapshot }
}
