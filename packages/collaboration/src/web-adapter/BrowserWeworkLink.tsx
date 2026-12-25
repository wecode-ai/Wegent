import { Monitor } from 'lucide-react'
import { useCallback, useRef } from 'react'
import { useDocumentEvent, useWindowEvent } from '../dom-events'
import type { CollaborationProject } from '../types'
import { WEWORK_DOWNLOAD_URL, weworkIssueScheme, weworkProjectScheme } from '../weworkLinks'

export function BrowserWeworkLink({
  project,
  issueId,
  label,
}: {
  project: Pick<CollaborationProject, 'id' | 'project_store'>
  issueId?: string
  label: string
}) {
  const timeout = useRef<number | undefined>(undefined)
  const cancel = useCallback(() => window.clearTimeout(timeout.current), [])
  useWindowEvent('blur', cancel)
  useWindowEvent('pagehide', cancel)
  useDocumentEvent('visibilitychange', cancel)
  return (
    <a
      href={
        issueId
          ? weworkIssueScheme(project.id, issueId, project.project_store)
          : weworkProjectScheme(project.id, project.project_store)
      }
      data-testid={issueId ? 'issue-open-in-wework' : 'project-open-in-wework'}
      aria-label={label}
      title={label}
      className={
        issueId
          ? 'inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs text-primary hover:underline md:min-h-7'
          : 'inline-flex size-11 items-center justify-center rounded-md text-text-muted hover:bg-muted md:size-7'
      }
      ref={useCallback(() => cancel, [cancel])}
      onClick={(event) => {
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
      {issueId ? label : <Monitor aria-hidden className="size-4" />}
    </a>
  )
}
