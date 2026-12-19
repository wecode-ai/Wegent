import { useContext, useMemo } from 'react'
import {
  PredictionWindowContext,
  type PredictionWindow,
} from '@/features/reply-predictions/predictionWindowContext'
import { replyPredictionService } from './replyPredictionService'
import { createReplyPredictionFeed, reportReplyPredictionFeedError } from './replyPredictionFeed'

const feeds = new WeakMap<PredictionWindow, ReturnType<typeof createReplyPredictionFeed>>()

export function useWindowFeed() {
  const owner = useContext(PredictionWindowContext)
  return useMemo(() => {
    if (!owner?.api) return null
    let feed = feeds.get(owner)
    if (!feed) {
      try {
        feed = createReplyPredictionFeed(replyPredictionService(owner.api), owner.store)
        feeds.set(owner, feed)
      } catch (error) {
        reportReplyPredictionFeedError(error)
        return null
      }
    }
    return feed
  }, [owner])
}
