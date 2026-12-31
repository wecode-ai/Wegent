import { CornerDownRight, MessageCircle, Undo2 } from 'lucide-react'
import { createContext, type ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import type { IssueActivityThreadModel } from './issueThreads'
import type { useIssueDiscussionNavigation } from './useIssueDiscussionNavigation'

export interface IssueDiscussionRow {
  id: string
  quote?: IssueActivityThreadModel<unknown>['quote']
  navigation: ReturnType<typeof useIssueDiscussionNavigation>
  actions: ReactNode
}

export const IssueDiscussionRowContext = createContext<IssueDiscussionRow | undefined>(undefined)

export function IssueDiscussionActions({
  row: { id, navigation, actions },
  translate: t,
}: {
  row: IssueDiscussionRow
  translate: CollaborationTranslate
}) {
  const returning = navigation.returnAt === id
  return (
    <div className="issue-discussion-actions">
      {actions}
      {returning || navigation.canOpen(id) ? (
        <Button
          ref={navigation.actionRef(id)}
          type="button"
          variant="unstyled"
          className="issue-discussion-link"
          data-testid={
            returning ? `issue-discussion-return-${id}` : `issue-discussion-view-thread-${id}`
          }
          onClick={returning ? navigation.returnToSource : () => navigation.open(id)}
        >
          {returning ? (
            <Undo2 aria-hidden="true" className="size-4" />
          ) : (
            <MessageCircle aria-hidden="true" className="size-3.5" />
          )}
          {returning
            ? t(
                navigation.returnToList
                  ? 'activity.issue_discussion_back'
                  : 'activity.issue_discussion_return'
              )
            : t('activity.issue_discussion_open')}
        </Button>
      ) : null}
    </div>
  )
}

export function IssueDiscussionQuote({
  row: { id, navigation, quote },
  translate: t,
}: {
  row: IssueDiscussionRow
  translate: CollaborationTranslate
}) {
  if (!quote) return null
  return (
    <blockquote className="issue-discussion-quote">
      <Button
        ref={navigation.quoteRef(id)}
        type="button"
        variant="unstyled"
        data-testid={`issue-discussion-quote-${id}`}
        onClick={() => navigation.quote(id, quote.targetId)}
      >
        <span className="sr-only">{t('activity.issue_discussion_quote')} </span>
        <CornerDownRight className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="max-w-[45%] shrink-0 truncate">{quote.author}</span>
        <span className="truncate">{quote.text}</span>
      </Button>
    </blockquote>
  )
}
