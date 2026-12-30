import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { Button } from '../markdown/Button'
import type { IssueDetailModel } from './useSharedIssueDetailModel'

export const IssueDetailPromptContext = createContext<{
  projectId: string
  issueId: string
  title: ReactNode
  hint: string
  transition?: { from: string; to: string; label: string; testId: string; secondary?: boolean }
} | null>(null)

// An embedded Issue may open another detail. Keep its prompt on the original Issue.
export function IssueDetailPrompt({ model }: { model: IssueDetailModel }) {
  const prompt = useContext(IssueDetailPromptContext)
  const { item, editable, statusOptions, fieldSaves, status, setStatus } = model
  const action = prompt?.transition
  const target = action?.to
  const available = useMemo(
    () => target && statusOptions.some(option => option.id === target),
    [statusOptions, target]
  )
  if (
    !prompt ||
    item?.id !== prompt.issueId ||
    item.cloud_project_id !== prompt.projectId ||
    (action && item.status !== action.from)
  )
    return null
  return (
    <footer className="issue-detail-prompt shrink-0 border-t border-border py-3">
      <div className="issue-detail-prompt-body overflow-hidden px-5">
        <div className="desktop-issue-column mx-auto flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 basis-48 text-sm">
            <strong className="mr-2 font-medium">{prompt.title}</strong>
            <span className="text-text-secondary">{prompt.hint}</span>
          </p>
          {action && editable && available && (
            <Button
              type="button"
              size="sm"
              variant={action.secondary ? 'outline' : 'primary'}
              className="ml-auto"
              data-testid={action.testId}
              disabled={fieldSaves.pendingFields.has('status') || status !== action.from}
              onClick={() => setStatus(action.to)}
            >
              {action.label}
            </Button>
          )}
        </div>
      </div>
    </footer>
  )
}
