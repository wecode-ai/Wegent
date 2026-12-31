import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { subscribeDshExecutorEvents } from '@/api/dsh/executorTransport'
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
      listener()
      const { data, status } = resource.getSnapshot()
      if (status === 'loading') return
      if (pending) {
        pending = false
        refresh()
        return
      }
      if (!data) return
      const reset = Math.min(...data.windows.map(window => window.resetsAt ?? Infinity))
      if (!Number.isFinite(reset)) return
      timer = setTimeout(
        () => {
          const windows = data.windows.filter(
            window => (window.resetsAt ?? Infinity) * 1000 > Date.now()
          )
          resource.update(() =>
            windows.length ? { ...data, windows } : service.getEmptyUsageDisplay()
          )
        },
        Math.max(0, reset * 1000 - Date.now())
      )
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
    if (inspect || resource.getSnapshot().settled) refresh()
    return () => {
      stop()
      release?.()
      clearTimeout(timer)
    }
  }
  return { ...resource, observe }
}
