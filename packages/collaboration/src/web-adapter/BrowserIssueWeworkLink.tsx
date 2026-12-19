import { useCallback, useRef } from 'react'
import { useDocumentEvent, useWindowEvent } from '../dom-events'
import type { CollaborationProject } from '../types'
import { WEWORK_DOWNLOAD_URL, weworkIssueScheme } from '../weworkLinks'

export function BrowserIssueWeworkLink({
  project,
  issueId,
  label,
}: {
  project: CollaborationProject
  issueId: string
  label: string
}) {
  const timeout = useRef<number | undefined>(undefined)
  const cancel = useCallback(() => window.clearTimeout(timeout.current), [])
  useWindowEvent('blur', cancel)
  useWindowEvent('pagehide', cancel)
  useDocumentEvent('visibilitychange', cancel)
  return (
    <a
      href={weworkIssueScheme(project.id, issueId, project.project_store)}
      data-testid="issue-open-in-wework"
      className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs text-primary hover:underline md:min-h-7"
      ref={useCallback(() => cancel, [cancel])}
      onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        cancel()
        // Custom protocols have no failure callback. Give the browser time to hand off focus.
        timeout.current = window.setTimeout(() => {
          if (document.visibilityState === 'visible' && document.hasFocus()) {
            window.location.assign(WEWORK_DOWNLOAD_URL)
          }
        }, 3000)
      }}
    >
      {label}
    </a>
  )
}
