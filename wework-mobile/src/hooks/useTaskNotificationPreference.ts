import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RuntimeApi } from '@/services/runtimeApi'
import { notificationScope, taskSystemPreference } from '@/services/taskNotifications'

type State = { enabled?: boolean; busy?: boolean; error?: unknown }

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
      questions: new Map<string, Map<string, { answered: boolean }>>(),
    }
  }, [identity, api])
  const [snapshot, setSnapshot] = useState<State & { owner?: typeof owner }>({})
  const state: State = snapshot.owner === owner ? snapshot : {}
  const pending = useRef<AbortController | null>(null)
  const current = useRef(owner)
  useLayoutEffect(() => {
    current.current = owner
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
      if (!signal.aborted) setSnapshot({ owner, enabled: state.enabled, error })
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
    retry: () => void update(),
  }
}
