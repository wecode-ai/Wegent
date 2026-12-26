import {
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  useCallback,
  useImperativeHandle,
  type Ref,
} from 'react'
import type { ComposerSuggestionState } from '@/features/reply-predictions/ReplyPredictionProvider'
import { useTranslation } from '@/hooks/useTranslation'
import { WorkbenchContext, WorkbenchPaneContext } from '@/features/workbench/workbenchContexts'
import { RuntimeTaskLifecycleContext } from '@/features/workbench/runtimeTaskLifecycle/internalContext'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  replyPredictionKey,
  replyPredictionService,
  runtimeReplyPredictionSource,
} from './replyPredictionService'
import { useWindowFeed } from './windowFeed'
import { reportReplyPredictionFeedError } from './replyPredictionFeed'
import { createReplyPredictionViews } from './replyPredictionViews'

const noSubscription = () => () => {}
const emptySnapshot = () => null

function createPredictionTaskReader(
  store: RuntimeTaskLifecycleStore | null,
  address: RuntimeTaskAddress | null | undefined
) {
  let target: ReturnType<typeof runtimeReplyPredictionSource> = null
  return {
    subscribe(listener: () => void) {
      try {
        return address && store ? store.subscribeTask(address, listener) : noSubscription()
      } catch (error) {
        reportReplyPredictionFeedError(error)
        return noSubscription()
      }
    },
    getSnapshot() {
      try {
        target = runtimeReplyPredictionSource(address, store?.getTask(address), target)
        return target
      } catch (error) {
        reportReplyPredictionFeedError(error)
        return null
      }
    },
  }
}

export function ReplyPredictionObserver({
  address,
  blocked = false,
  publish,
}: {
  address?: RuntimeTaskAddress | null
  blocked?: boolean
  publish: Ref<ComposerSuggestionState>
}) {
  const { t } = useTranslation('common')
  const globalWorkbench = useContext(WorkbenchContext)
  const paneWorkbench = useContext(WorkbenchPaneContext)
  const workbench = paneWorkbench ?? globalWorkbench
  const store = useContext(RuntimeTaskLifecycleContext)
  const taskReader = useMemo(() => createPredictionTaskReader(store, address), [store, address])
  const target = useSyncExternalStore(taskReader.subscribe, taskReader.getSnapshot)
  const api = workbench?.services.replyPredictionApi
  const service = useMemo(() => {
    if (!api) return null
    try {
      return replyPredictionService(api)
    } catch (error) {
      reportReplyPredictionFeedError(error)
      return null
    }
  }, [api])
  const feed = useWindowFeed()
  const key = target ? replyPredictionKey(target) : ''
  const scope = String(target?.scope ?? '')
  const scopedFeed = feed?.service === service ? feed : null
  const subscribe = scopedFeed?.subscribe
  const subscribeToFeed = useCallback(
    (listener: () => void) => (subscribe && scope ? subscribe(listener, scope) : noSubscription()),
    [subscribe, scope]
  )
  const entry = useSyncExternalStore(subscribeToFeed, () =>
    scope ? scopedFeed?.getEntry(scope) : undefined
  )
  const feedOwnsRequest = Boolean(entry && (entry.key !== key || entry.busy || entry.requested))
  const [views] = useState(createReplyPredictionViews)
  const view = views.resolve(feedOwnsRequest ? null : service, target)
  const ownResult = useSyncExternalStore(
    view?.subscribe ?? noSubscription,
    view?.getSnapshot ?? emptySnapshot
  )
  const result = feedOwnsRequest ? (entry?.key === key ? entry : null) : ownResult
  const busy = Boolean(target?.busy || (feedOwnsRequest && entry?.busy))
  const prediction = !blocked && !busy && result?.prediction?.isCurrent() ? result.prediction : null
  const pending = Boolean(!blocked && !busy && result?.pending)
  const scopeToAccept = feedOwnsRequest ? target?.scope : undefined
  const acceptLabel = t('workbench.reply_prediction_accept')
  const pendingLabel = pending ? t('workbench.reply_prediction_generating') : null
  useImperativeHandle(
    publish,
    () => ({
      prediction: prediction
        ? {
            text: prediction.text,
            acceptLabel,
            onAccept: () => {
              if (scopeToAccept) feed?.accept(scopeToAccept, key)
              else view?.accept()
            },
          }
        : null,
      pending: pendingLabel,
    }),
    [prediction, acceptLabel, scopeToAccept, feed, key, view, pendingLabel]
  )
  return null
}
