import type { ReactNode } from 'react'
import type { CollaborationIssue } from '../types'
import { useDetailViewObservation } from './useDetailViewObservation'

export function InvitedIssuePanel({
  issue,
  requestedIssueId,
  onViewed,
  children,
  ...props
}: {
  issue: CollaborationIssue
  requestedIssueId?: string | null
  onViewed?: () => void
  children: ReactNode
  className: string
  'data-testid': string
}) {
  const panelRef = useDetailViewObservation(
    issue.invited_only === true && issue.can_view_detail === true && issue.id === requestedIssueId
      ? onViewed
      : undefined
  )
  return (
    <section ref={panelRef} {...props}>
      {children}
    </section>
  )
}
