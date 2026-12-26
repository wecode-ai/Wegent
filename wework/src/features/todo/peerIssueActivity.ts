import { useContext, useMemo } from 'react'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { trackBusinessEvent } from '@/telemetry/businessEvents'

export function isPeerAccount(actor: number | undefined, target: number | undefined | null) {
  return (
    actor != null &&
    Number.isSafeInteger(actor) &&
    actor > 0 &&
    target != null &&
    Number.isSafeInteger(target) &&
    target > 0 &&
    target !== actor
  )
}

export function createPeerIssueActivity(account?: AbortSignal) {
  function report(step: 'peer_issue_opened' | 'peer_comment_succeeded') {
    // A write may outlive its panel, but must never be attributed to a new account.
    queueMicrotask(() => {
      if (!account?.aborted) trackBusinessEvent('collaboration_funnel', { source: 'cloud', step })
    })
  }
  const observer = {
    onIssueViewed: () => report('peer_issue_opened'),
    onCommentPersisted: () => report('peer_comment_succeeded'),
  }
  return (viewer: number, creator: number) =>
    isPeerAccount(viewer, creator) ? observer : undefined
}

export function usePeerIssueActivity() {
  const account = useContext(CloudConnectionContext)?.accountSession?.signal
  return useMemo(() => createPeerIssueActivity(account), [account])
}
