import { AlertCircle } from 'lucide-react'
import { createContext } from 'react'
import { Button } from '../markdown/Button'

export const IssueDescriptionLoadContext = createContext<{
  issueId: string
  bodyMissing: boolean
  retry: (() => void) | null
} | null>(null)

export function IssueDescriptionLoadNotice({
  className,
  translate,
  retry,
  desktop = false,
}: {
  className: string
  translate(key: string): string
  retry: (() => void) | null
  desktop?: boolean
}) {
  return (
    <div
      className={
        desktop
          ? className +
            (retry ? ' desktop-issue-description-error' : ' desktop-issue-description-loading')
          : className
      }
      data-testid="issue-description-load"
    >
      {retry ? (
        <>
          {desktop ? <AlertCircle size={16} aria-hidden="true" /> : null}
          <span role="alert">{translate('todo.issue_description_load_failed')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="issue-description-retry"
            onClick={retry}
          >
            {translate('common.retry')}
          </Button>
        </>
      ) : desktop ? (
        <div role="status" className="w-full space-y-2.5">
          <span className="sr-only">{translate('todo.issue_description_loading')}</span>
          <div className="desktop-issue-skeleton h-4 w-11/12" />
          <div className="desktop-issue-skeleton h-4 w-9/12" />
          <div className="desktop-issue-skeleton h-4 w-6/12" />
        </div>
      ) : (
        <span role="status">{translate('todo.issue_description_loading')}</span>
      )}
    </div>
  )
}
