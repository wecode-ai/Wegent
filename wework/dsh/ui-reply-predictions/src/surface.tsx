import { useSyncExternalStore, type ComponentProps } from 'react'
import { ReplyPredictionObserver } from './ReplyPredictionObserver'
import { useWindowFeed } from './windowFeed'

const noSubscription = () => () => {}
const noSnapshot = () => null

function WindowSubscription() {
  const feed = useWindowFeed()
  useSyncExternalStore(feed?.subscribe ?? noSubscription, noSnapshot, noSnapshot)
  return null
}

export default function PredictionSurface(
  props:
    | { scope: 'window' }
    | ({ scope: 'composer' } & ComponentProps<typeof ReplyPredictionObserver>)
) {
  return props.scope === 'window' ? <WindowSubscription /> : <ReplyPredictionObserver {...props} />
}
