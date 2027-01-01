import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { TaskReminderReceipts } from '@/domain/taskReminder'
import { notificationScope, taskSystemPreference } from '@/services/taskNotifications'

type State = { enabled?: boolean; busy?: boolean; error?: unknown; retryValue?: boolean }

export function useTaskNotificationPreference(
  identity: string | undefined,
  authorize: () => Promise<boolean>,
  api?: RuntimeApi
) {
  const owner = useMemo(() => {
    if (!identity) return
    return {
      scope: notificationScope(api ? 'backend' : 'phone', identity),
      transport: api?.collaborationTransport(),
      devices: new Map<string, TaskReminderReceipts>(),
    }
  }, [identity, api])
  const [snapshot, setSnapshot] = useState<State & { owner?: typeof owner }>({})
  const [delivery, setDelivery] = useState<{ owner: typeof owner; error: unknown }>()
  const state: State = snapshot.owner === owner ? snapshot : {}
  useLayoutEffect(() => {
    if (!state.enabled) owner?.devices.clear()
  }, [owner, state.enabled])
  const pending = useRef<AbortController | null>(null)
  const current = useRef(owner)
  useLayoutEffect(() => {
    current.current = owner
    setDelivery(undefined)
    return () => {
      current.current = undefined
      pending.current?.abort()
      pending.current = null
    }
  }, [owner])

  async function update(enabled?: boolean) {
    if (!owner || current.current !== owner || pending.current) return
    const controller = new AbortController()
    const { signal } = controller
    pending.current = controller
    setSnapshot({ owner, enabled: state.enabled, busy: true })
    try {
      if (enabled && !(await authorize())) {
        if (!signal.aborted) setSnapshot({ owner, enabled: state.enabled })
        return
      }
      if (signal.aborted) return
      const value = await taskSystemPreference(owner.scope, owner.transport, signal, enabled)
      if (!signal.aborted) setSnapshot({ owner, enabled: value })
    } catch (error) {
      if (!signal.aborted)
        setSnapshot({ owner, enabled: state.enabled, error, retryValue: enabled })
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }
  useEffect(() => {
    void update()
  }, [owner])
  if (!owner) return
  return {
    ...state,
    owner,
    save: (value: boolean) => void update(value),
    retry: () => void update(state.retryValue),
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
