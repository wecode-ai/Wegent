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
}: {
  className: string
  translate(key: string): string
  retry: (() => void) | null
}) {
  return (
    <div className={className} data-testid="issue-description-load">
      {retry ? (
        <>
          <span role="alert">
            {translate('todo.issue_description_load_failed')}
          </span>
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
      ) : (
        <span role="status">{translate('todo.issue_description_loading')}</span>
      )}
    </div>
  )
}
