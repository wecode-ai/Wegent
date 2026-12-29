import { lazy, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { AppState } from 'react-native'
import { useIsFocused } from '@react-navigation/native'
import { createCollaboration } from '@/services/collaboration'
import { showErrorAlert } from '@/services/errorAlerts'
import { createPendingQueue, type PendingRuntime } from '@/services/pendingQueue'
import type { CollaborationProps } from '../collaboration/context'
import { useWorkspace } from '../workspaceContext'
import { PendingContext } from './context'

const CollaborationWorkspace = lazy(() => import('../collaboration/CollaborationWorkspace'))

type Props = CollaborationProps & {
  runtime: PendingRuntime
  backendScope: string
  show: boolean
  opened: number
  setPendingCount: (count: string) => void
}

// First drawer open loads only the queue. Project catalogues belong to their screens.
export default function Workspaces({
  backendScope,
  opened,
  show,
  setPendingCount,
  runtime,
  phone,
  userId,
  userLabel,
  openTask,
  onLogin,
}: Props) {
  const { api, devices, cloudModels } = runtime
  const summary = useMemo(() => ({ api, devices, cloudModels }), [api, devices, cloudModels])
  const service = useMemo(
    () =>
      createCollaboration(
        userId ? api.collaborationTransport() : null,
        phone,
        userId,
        userLabel,
        api
      ),
    [api, phone, userId, userLabel]
  )
  const queue = useMemo(
    () =>
      createPendingQueue({
        service,
        phone,
        backendScope,
        report: (error, title) => showErrorAlert(error, { title }),
      }),
    [service, phone, backendScope]
  )
  const focused = useIsFocused()
  const active = useWorkspace()?.active === 'pending' && focused
  const previous = useRef<{ queue: typeof queue; opened: number } | undefined>(undefined)
  useLayoutEffect(() => queue.connect(runtime), [queue])
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') void queue.save()
    })
    return () => subscription.remove()
  }, [queue])
  useLayoutEffect(() => {
    queue.configure(
      runtime,
      active,
      previous.current?.queue !== queue || previous.current.opened !== opened
    )
    previous.current = { queue, opened }
  }, [queue, runtime, active, opened])
  const count = useSyncExternalStore(queue.subscribe, () => {
    const { pending, loading, errors } = queue.getSnapshot()
    return pending.length ? String(pending.length) + (loading || errors.length ? '+' : '') : ''
  })
  useEffect(() => setPendingCount(count), [count, setPendingCount])
  if (!show) return null
  return (
    <PendingContext.Provider value={queue}>
      <CollaborationWorkspace
        {...{ service, phone, userId, userLabel, openTask, onLogin }}
        runtime={summary}
      />
    </PendingContext.Provider>
  )
}
