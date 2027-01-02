import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { TaskReminderReceipts } from '@/domain/taskReminder'
import { notificationScope } from '@/domain/taskNotification'
import { taskSystemPreference } from '@/services/taskNotifications'

type State = { enabled?: boolean; busy?: boolean; error?: unknown; retryValue?: boolean }
type PreferenceResult =
  { status: 'enabled' | 'disabled' | 'failed'; deliveryEpoch: number } | undefined
type Owner = {
  scope: string
  transport?: ReturnType<RuntimeApi['collaborationTransport']>
  devices: Map<string, TaskReminderReceipts>
  deliveryEpoch: number
  state: State
  request?: AbortController
  reading?: Promise<PreferenceResult>
  queued?: Promise<PreferenceResult>
}

function invalidate(owner: Owner) {
  owner.queued = undefined
  owner.reading = undefined
  owner.request?.abort()
  owner.request = undefined
  owner.deliveryEpoch++
}

export function useTaskNotificationPreference(
  identity: string | undefined,
  authorize: () => Promise<boolean>,
  api?: RuntimeApi
) {
  const owner = useMemo<Owner | undefined>(() => {
    if (!identity) return
    return {
      scope: notificationScope(api ? 'backend' : 'phone', identity),
      transport: api?.collaborationTransport(),
      devices: new Map(),
      deliveryEpoch: 0,
      state: {},
    }
  }, [identity, api])
  const [snapshot, setSnapshot] = useState<{ state: State; owner: Owner }>()
  const [delivery, setDelivery] = useState<{ owner: Owner; error: unknown }>()
  const current = useRef(owner)
  useLayoutEffect(() => {
    current.current = owner
    setDelivery(undefined)
    return () => {
      current.current = undefined
      if (owner) {
        invalidate(owner)
        owner.devices.clear()
      }
    }
  }, [owner])

  async function update(enabled?: boolean): Promise<PreferenceResult> {
    if (!owner || current.current !== owner || owner.state.busy) return
    if (enabled !== undefined) invalidate(owner)
    const request = new AbortController()
    owner.request = request
    const previous = owner.state.enabled
    const publish = (next: State) => {
      const last = owner.state
      if (last.enabled === next.enabled && !last.busy && !next.busy && last.error === next.error)
        return
      // A desktop opt-out also cancels pending delivery, not the turn's question history.
      if (enabled === undefined && next.enabled === false) owner.deliveryEpoch++
      owner.state = next
      setSnapshot({ owner, state: next })
    }
    let timeout: ReturnType<typeof setTimeout> | undefined
    if (enabled !== undefined || !owner.transport) publish({ enabled: previous, busy: true })
    try {
      if (enabled && !(await authorize())) {
        if (!request.signal.aborted) publish({ enabled: previous })
        return
      }
      if (request.signal.aborted) return
      if (owner.transport) timeout = setTimeout(() => request.abort(), 7000)
      const value = await taskSystemPreference(
        owner.scope,
        owner.transport,
        request.signal,
        enabled
      )
      if (owner.request !== request) return
      publish({ enabled: value })
      return { status: value ? 'enabled' : 'disabled', deliveryEpoch: owner.deliveryEpoch }
    } catch (cause) {
      if (owner.request !== request) return
      const error = request.signal.aborted ? new Error('任务通知设置请求超时') : cause
      publish({ enabled: enabled === undefined ? undefined : previous, error, retryValue: enabled })
      return { status: 'failed', deliveryEpoch: owner.deliveryEpoch }
    } finally {
      clearTimeout(timeout)
      if (owner.request === request) owner.request = undefined
    }
  }

  // A GET already in flight can predate a desktop opt-out. Batch new candidates
  // behind it so they share one subsequent read, never its stale grant.
  function refresh() {
    if (
      !owner ||
      current.current !== owner ||
      owner.state.busy ||
      owner.state.retryValue !== undefined
    )
      return
    if (owner.queued) return owner.queued
    const queued: Promise<PreferenceResult> = Promise.resolve(owner.reading).then(() => {
      if (owner.queued !== queued) return
      owner.queued = undefined
      owner.reading = update()
      return owner.reading
    })
    owner.queued = queued
    return queued
  }
  useEffect(() => {
    void refresh()
  }, [owner])
  if (!owner) return
  const state: State = snapshot?.owner === owner ? snapshot.state : {}
  return {
    ...state,
    owner,
    refresh,
    save: (value: boolean) => void update(value),
    retry: () => void (state.retryValue === undefined ? refresh() : update(state.retryValue)),
    reportDeliveryFailure: (error: unknown) => {
      if (current.current === owner) setDelivery({ owner, error })
    },
    deliveryFailure:
      delivery?.owner === owner
        ? {
            error: delivery.error,
            dismiss: () => setDelivery(latest => (latest === delivery ? undefined : latest)),
          }
        : undefined,
  }
}
