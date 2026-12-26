import { trackBusinessEvent } from '@/telemetry/businessEvents'

function report(step: 'peer_issue_opened' | 'peer_comment_succeeded') {
  queueMicrotask(() => trackBusinessEvent('collaboration_funnel', { source: 'cloud', step }))
}

const observer = {
  onIssueViewed: () => report('peer_issue_opened'),
  onCommentPersisted: () => report('peer_comment_succeeded'),
}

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

export function peerIssueActivity(viewer: number, creator: number) {
  return isPeerAccount(viewer, creator) ? observer : undefined
}
